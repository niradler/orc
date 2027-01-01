import type { Database } from "bun:sqlite";
import { realpath } from "node:fs/promises";
import { posix, relative } from "node:path";
import { createRoute, z } from "@hono/zod-openapi";
import { permissionModeRank } from "@orcai/core/agent-run";
import { changes } from "@orcai/core/changes";
import { type ChatThread, NATIVE_CHAT_AGENTS } from "@orcai/core/chat";
import { ChatAnalyticsSchema } from "@orcai/core/chat-analytics";
import { ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { execHostFor, hostRuntime, resolveExecHost } from "@orcai/core/exec-host";
import {
  GithubPullUrlSchema,
  githubIssueReference,
  githubIssueWebUrl,
  githubPullReference,
} from "@orcai/core/github-sync";
import { ulid } from "@orcai/core/ids";
import {
  type SessionListItem,
  SessionListResponseSchema,
  SessionListScopeSchema,
  SessionUpdateSchema,
  sessionMessageBackend,
} from "@orcai/core/session-messages";
import { SessionCacheUsageSchema } from "@orcai/core/usage";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { NotificationStore } from "@orcai/db/notifications";
import {
  gateway_sessions,
  projects,
  session_handoffs,
  session_meta,
  sessions,
  tasks,
} from "@orcai/db/schema";
import { ScratchpadStore } from "@orcai/db/scratchpads";
import { AgentProjectAccess } from "@orcai/db/session-messages";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { previewSession } from "../desktop-preview/session.js";
import { checkoutFiles } from "../git/files.js";
import { gitStatus } from "../git/panel.js";
import {
  LinkedPullStatusSchema,
  linkedPullDeps,
  PullCommentInputSchema,
  PullReviewSchema,
  postPullComment,
  readLinkedPullStatus,
  readPullReview,
} from "../git/pull-review.js";
import { latestSendsFor, sendDto } from "../handoffs/send.js";
import { createRouter } from "../lib/router.js";
import { LIVE_CHAT_ID, liveRunFields, syncNow } from "../session-watcher.js";
import { listSessionAssociations, updateSessionAssociation } from "../sessions/associations.js";
import { emptySessionCacheUsage, loadSessionCacheUsage } from "../sessions/cache-usage.js";
import { chatAnalyticsFor } from "../sessions/chat-analytics.js";
import { childWorkCountsMany, spawnChain } from "../sessions/control.js";
import {
  chatThreadTranscript,
  nativeStarters,
  resolveSessionRef,
  sessionPermission,
} from "../sessions/resolve.js";
import { searchSessions } from "../sessions/search.js";
import { bodyLinkIndex, sessionIdsOfTask } from "../sessions/tasklinks.js";
import { readTranscriptBytes } from "../sessions/transcript.js";
import { loadTranscriptBytes, transcriptCacheKey } from "../sessions/transcript-source.js";
import { chatControl } from "../sessions/turns.js";
import { chatStatus } from "./chat.js";

const app = createRouter();

const SessionSchema = z
  .object({
    id: z.string(),
    agent: z.string(),
    agent_version: z.string().nullable(),
    project_id: z.string().nullable(),
    job_run_id: z.string().nullable(),
    summary: z.string().nullable(),
    tokens_used: z.number().nullable(),
    created_at: z.string().datetime(),
  })
  .openapi("Session");

const SessionDetailSchema = SessionSchema.extend({
  events: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      priority: z.number(),
      data: z.string(),
      created_at: z.string().datetime(),
    }),
  ),
  snapshot: z.string().nullable(),
}).openapi("SessionDetail");

const LiveSessionSchema = z
  .object({
    id: z.string(),
    agent: z.string(),
    session_id: z.string().nullable(),
    chat_thread_id: z.string().uuid().optional(),
    parent_id: z.string().nullable().default(null).openapi({
      description: "Live session id of the session that spawned this subagent",
    }),
    spawned_from_id: z.string().nullable().default(null).openapi({
      description:
        "Session that started this independent conversation through ORC or the coding agent. Display only.",
    }),
    starter: z
      .object({ id: z.string(), title: z.string().nullable(), project_id: z.string().nullable() })
      .nullable()
      .default(null)
      .openapi({
        description:
          "Session whose shell started this run, which can be in another project. Display only.",
      }),
    name: z.string().nullable(),
    summary: z.string().nullable(),
    tokens_used: z.number().nullable(),
    tokens_estimated: z.boolean(),
    transcript_pending: z.boolean().optional().openapi({
      description: "A native session was discovered before its transcript was indexed",
    }),
    model: z.string().nullable().default(null),
    permission_mode: z.string().nullable().default(null),
    cwd: z.string().nullable(),
    host: z.string().nullable(),
    pid: z.number().nullable(),
    status: z.enum(["idle", "running", "stopped", "error"]),
    waiting_for_human: z.boolean().default(false),
    waiting_for: z
      .object({
        reason: z.enum(["permission", "question", "dialog"]),
        tool: z.string().nullable(),
      })
      .nullable()
      .default(null)
      .openapi({ description: "Why the session waits for a human, and the tool that waits" }),
    background_work: z.boolean().default(false).openapi({
      description: "Idle between turns while the agent's background work still runs",
    }),
    working_children: z.number().int().default(0).openapi({
      description: "Child sessions and native subagents with a turn in flight",
    }),
    waiting_children: z.number().int().default(0).openapi({
      description: "Child sessions parked on a human question or approval",
    }),
    automatic: z.boolean().optional(),
    hidden: z.boolean().default(false),
    renamed: z.boolean().default(false),
    project_id: z.string().nullable(),
    task: z.object({ id: z.string(), title: z.string(), status: z.string() }).nullable(),
    handoff: z
      .object({
        id: z.string(),
        branch: z.string(),
        commit: z.string(),
        status: z.enum(["ready", "resumed"]),
      })
      .nullable(),
    send: z
      .object({
        id: z.string(),
        status: z.enum(["preparing", "ready", "error"]),
        host_label: z.string(),
        host_url: z.string(),
        remote_session_id: z.string().nullable(),
        error: z.string().nullable(),
      })
      .nullable()
      .openapi({ description: "The latest move of this session to another ORC installation" }),
    last_activity_at: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
  })
  .openapi("LiveSession");

const liveListRoute = createRoute({
  method: "get",
  path: "/sessions/live",
  tags: ["Sessions"],
  summary: "List coding-agent sessions seen by the file watcher",
  request: {
    query: z.object({
      agent: z.string().optional(),
      task_id: z.string().optional(),
      project_id: z.string().min(1).max(200).optional().openapi({
        description:
          "Project id, or unassigned for sessions without a project; filtered before limit",
      }),
      active: z
        .enum(["true", "false"])
        .optional()
        .default("true")
        .transform((v) => v === "true"),
      include_hidden: z
        .enum(["true", "false"])
        .optional()
        .default("false")
        .transform((v) => v === "true")
        .openapi({ description: "Include sessions a human hid from the list" }),
      include_children: z
        .enum(["true", "false"])
        .optional()
        .default("false")
        .transform((v) => v === "true")
        .openapi({
          description:
            "Also return the subagent sessions of the listed sessions; limit counts top-level sessions only",
        }),
      limit: z.coerce.number().int().min(1).max(5000).optional().default(100),
      ids: z
        .string()
        .optional()
        .transform((v) => (v ? [...new Set(v.split(",").filter(Boolean))] : undefined))
        .pipe(z.array(z.string().min(1).max(200)).max(200).optional())
        .openapi({
          description:
            "Comma-separated session ids: return only those that match the other filters; not with task_id or include_children",
        }),
    }),
  },
  responses: {
    200: {
      description: "Live sessions",
      content: {
        "application/json": {
          schema: z.object({ sessions: z.array(LiveSessionSchema) }),
        },
      },
    },
    400: { description: "ids combined with task_id or include_children" },
  },
});

const liveSearchRoute = createRoute({
  method: "get",
  path: "/sessions/live/search",
  tags: ["Sessions"],
  summary: "Search sessions by title, summary, directory and transcript content (ripgrep)",
  request: {
    query: z.object({
      q: z.string().min(2),
      agent: z.string().optional(),
      project_id: z.string().min(1).max(200).optional(),
      include_hidden: z
        .enum(["true", "false"])
        .optional()
        .default("false")
        .transform((v) => v === "true")
        .openapi({ description: "Include sessions a human hid from the list" }),
      limit: z.coerce.number().int().min(1).max(500).optional().default(100),
    }),
  },
  responses: {
    200: {
      description: "Ranked hits",
      content: {
        "application/json": {
          schema: z.object({
            rg: z.boolean(),
            ms: z.number(),
            hits: z.array(
              LiveSessionSchema.extend({
                score: z.number(),
                matched: z.array(z.string()),
                snippets: z.array(z.string()),
              }),
            ),
          }),
        },
      },
    },
  },
});

const TranscriptBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  z.object({
    type: z.literal("tool_use"),
    name: z.string(),
    input: z.string(),
    id: z.string().optional(),
    result: z.string().optional(),
    isError: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    text: z.string(),
    forId: z.string().optional(),
    isError: z.boolean().optional(),
  }),
]);

const liveTranscriptRoute = createRoute({
  method: "get",
  path: "/sessions/live/{id}/transcript",
  tags: ["Sessions"],
  summary: "Read a session's conversation history, paged, with in-session match indexes",
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      offset: z.coerce.number().int().min(0).optional().default(0),
      limit: z.coerce.number().int().min(1).max(500).optional().default(100),
      q: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "A page of turns",
      content: {
        "application/json": {
          schema: z.object({
            total: z.number(),
            offset: z.number(),
            matches: z.array(z.number()),
            turns: z.array(
              z.object({
                index: z.number(),
                role: z.enum(["user", "assistant", "tool", "system", "compaction"]),
                time: z.string().nullable(),
                outcome: z.enum(["interrupted", "failed", "completed"]).optional(),
                blocks: z.array(TranscriptBlockSchema),
              }),
            ),
          }),
        },
      },
    },
    404: { description: "Session not found, or it has no readable transcript" },
  },
});

const liveSyncRoute = createRoute({
  method: "post",
  path: "/sessions/live/sync",
  tags: ["Sessions"],
  summary: "Re-import sessions from every coding agent now",
  responses: {
    200: {
      description: "Per-agent import result",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(
              z.object({
                backend: z.string(),
                seen: z.number(),
                ms: z.number(),
                error: z.string().optional(),
              }),
            ),
          }),
        },
      },
    },
  },
});

const liveListUnifiedRoute = createRoute({
  method: "get",
  path: "/sessions/live/list",
  tags: ["Sessions"],
  summary: "List unified ORC chat and discovered native sessions with filters and pagination",
  request: {
    query: z.object({
      scope: SessionListScopeSchema.optional().default("all"),
      parent: z.string().min(1).max(200).optional(),
      project_id: z.string().min(1).max(200).optional(),
      project_ids: z.string().optional(),
      agent: z.string().min(1).max(64).optional(),
      host: z.string().min(1).max(255).optional(),
      status: z.string().min(1).max(32).optional(),
      q: z.string().trim().min(1).max(200).optional(),
      include_hidden: z
        .enum(["true", "false"])
        .optional()
        .transform((v) => v === "true"),
      include_subagents: z
        .enum(["true", "false"])
        .optional()
        .transform((v) => v === "true"),
      sync: z
        .enum(["true", "false"])
        .optional()
        .transform((v) => v === "true"),
      limit: z.coerce.number().int().min(1).max(100).optional().default(25),
      offset: z.coerce.number().int().min(0).optional().default(0),
    }),
  },
  responses: {
    200: {
      description: "Unified paginated session list",
      content: { "application/json": { schema: SessionListResponseSchema } },
    },
  },
});

const liveGetRoute = createRoute({
  method: "get",
  path: "/sessions/live/{id}",
  tags: ["Sessions"],
  summary: "Read one discovered session",
  request: { params: z.object({ id: z.string().min(1).max(200) }) },
  responses: {
    200: {
      description: "Session",
      content: { "application/json": { schema: LiveSessionSchema } },
    },
    404: { description: "Session not found" },
  },
});

const liveUpdateRoute = createRoute({
  method: "patch",
  path: "/sessions/live/{id}",
  tags: ["Sessions"],
  summary: "Update a chat or discovered session",
  description: "Update session settings or attach and detach a typed association.",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: SessionUpdateSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Updated session",
      content: { "application/json": { schema: LiveSessionSchema } },
    },
    404: { description: "Session or task not found" },
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/sessions",
  tags: ["Sessions"],
  summary: "List recent sessions",
  request: {
    query: z.object({
      agent: z.string().optional(),
      job_run_id: z.string().optional(),
      project_id: z.string().optional(),
      order: z.enum(["asc", "desc"]).optional().default("desc"),
      limit: z.coerce.number().int().min(1).max(100).optional().default(20),
      offset: z.coerce.number().int().min(0).optional().default(0),
    }),
  },
  responses: {
    200: {
      description: "Sessions list",
      content: {
        "application/json": {
          schema: z.object({
            sessions: z.array(SessionSchema),
            total: z.number().int(),
          }),
        },
      },
    },
  },
});

const CreateSessionSchema = z
  .object({
    agent: z.string().trim().min(1).max(100),
    agent_version: z.string().max(100).optional(),
    project: z.string().max(200).optional(),
    project_id: z.string().max(200).optional(),
    summary: z.string().max(10_000).optional(),
    tokens_used: z.number().int().nonnegative().optional(),
  })
  .openapi("CreateSession");

const createSessionRoute = createRoute({
  method: "post",
  path: "/sessions",
  tags: ["Sessions"],
  summary: "Record a session log entry",
  request: {
    body: {
      content: { "application/json": { schema: CreateSessionSchema } },
    },
  },
  responses: {
    201: {
      description: "Created session log entry",
      content: { "application/json": { schema: SessionSchema } },
    },
    404: { description: "Project not found" },
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/sessions/{id}",
  tags: ["Sessions"],
  summary: "Get session detail with events",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Session detail",
      content: { "application/json": { schema: SessionDetailSchema } },
    },
    404: { description: "Not found" },
  },
});

function toDto(s: typeof sessions.$inferSelect) {
  return {
    id: s.id,
    agent: s.agent,
    agent_version: s.agent_version ?? null,
    project_id: s.project_id ?? null,
    job_run_id: s.job_run_id ?? null,
    summary: s.summary ?? null,
    tokens_used: s.tokens_used ?? null,
    created_at: s.created_at.toISOString(),
  };
}

type GatewayRow = typeof gateway_sessions.$inferSelect;

const nativeKey = (backend: string, host: string | null, runtimeId: string | null) =>
  JSON.stringify([backend, host, runtimeId]);

function shellStarter(link?: {
  id: string;
  title: string | null;
  project_id: string | null;
  shell: boolean;
}) {
  return link?.shell ? { id: link.id, title: link.title, project_id: link.project_id } : null;
}

async function toLiveDtos(rows: GatewayRow[], access: AgentProjectAccess) {
  const starters = nativeStarters(rows, (id) => access.allows(id));
  const parentIds = [
    ...new Set(
      rows.flatMap((row) =>
        [row.parent_session_id, row.spawned_from_session_id].filter((id): id is string => !!id),
      ),
    ),
  ];
  const parents = parentIds.length
    ? await getDb().query.gateway_sessions.findMany({
        where: and(
          eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
          inArray(gateway_sessions.runtime_session_id, parentIds),
        ),
        columns: {
          id: true,
          backend: true,
          execution_host: true,
          runtime_session_id: true,
          project_id: true,
        },
      })
    : [];
  const parentByNative = new Map(
    parents
      .filter((row) => access.allows(row.project_id))
      .map((row) => [
        nativeKey(row.backend, row.execution_host ?? null, row.runtime_session_id),
        row.id,
      ]),
  );
  const handoffs = rows.length
    ? await getDb().query.session_handoffs.findMany({
        where: inArray(
          session_handoffs.live_session_id,
          rows.map((row) => row.id),
        ),
      })
    : [];
  const handoffsBySession = new Map(handoffs.map((row) => [row.live_session_id, row]));
  const sendsBySession = await latestSendsFor(rows.map((row) => row.id));
  const taskIds = [...new Set(rows.map((r) => r.task_id).filter((id): id is string => !!id))];
  const linked =
    taskIds.length > 0
      ? await getDb().query.tasks.findMany({
          where: inArray(tasks.id, taskIds),
        })
      : [];
  const byId = new Map(linked.map((t) => [t.id, t]));
  const associations = getDb()
    .select({
      sessionId: session_meta.session_id,
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
    })
    .from(session_meta)
    .innerJoin(tasks, eq(tasks.id, session_meta.target_id))
    .where(
      and(
        eq(session_meta.kind, "task"),
        inArray(
          session_meta.session_id,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(desc(tasks.updated_at), desc(tasks.id))
    .all();
  const attached = new Map<string, (typeof associations)[number]>();
  for (const task of associations) {
    if (!attached.has(task.sessionId)) attached.set(task.sessionId, task);
  }
  const fromBody = await bodyLinkIndex();
  const childWork = childWorkCountsMany(
    rows.map((r) => ({
      id: r.id,
      nativeId: r.runtime_session_id,
      backend: r.backend,
      host: r.execution_host,
    })),
  );
  const chatThreads = rows.length
    ? getSqlite()
        .query<
          {
            id: string;
            title: string;
            backend: string | null;
            host: string | null;
            runtimeId: string | null;
            sourceId: string | null;
            backgroundCount: number | null;
            projectId: string | null;
          },
          [string, string]
        >(
          `SELECT id, title, json_extract(data, '$.projectId') AS projectId,
            coalesce(json_extract(data, '$.backend'), json_extract(data, '$.config.agent')) AS backend,
            json_extract(data, '$.host') AS host, json_extract(data, '$.runtimeId') AS runtimeId,
            json_extract(data, '$.sourceId') AS sourceId,
            json_array_length(data, '$.turn.backgroundTasks') AS backgroundCount
          FROM chat_threads WHERE json_valid(data) AND (
            json_extract(data, '$.sourceId') IN (SELECT value FROM json_each(?))
            OR json_extract(data, '$.runtimeId') IN (SELECT value FROM json_each(?)))
          ORDER BY updated_at DESC`,
        )
        .all(
          JSON.stringify(rows.map((r) => r.id)),
          JSON.stringify(rows.flatMap((r) => r.runtime_session_id ?? [])),
        )
    : [];
  const threadKey = (backend: string, host: string | null, runtimeId: string) =>
    `${sessionMessageBackend(backend)}\0${normalizeHost(host)}\0${runtimeId}`;
  const threadBySource = new Map<string, (typeof chatThreads)[number]>();
  const threadByNative = new Map<string, (typeof chatThreads)[number]>();
  for (const thread of chatThreads) {
    if (!access.allows(thread.projectId)) continue;
    if (thread.sourceId && !threadBySource.has(thread.sourceId))
      threadBySource.set(thread.sourceId, thread);
    const key =
      thread.runtimeId && thread.backend
        ? threadKey(thread.backend, thread.host, thread.runtimeId)
        : null;
    if (key && !threadByNative.has(key)) threadByNative.set(key, thread);
  }
  return rows.map((r) => {
    const thread =
      threadBySource.get(r.id) ??
      (r.runtime_session_id
        ? threadByNative.get(threadKey(r.backend, r.execution_host ?? null, r.runtime_session_id))
        : undefined);
    const handoff = handoffsBySession.get(r.id);
    const sendRow = sendsBySession.get(r.id);
    const send = sendRow ? sendDto(sendRow) : null;
    const t = r.task_id
      ? byId.get(r.task_id)
      : (attached.get(r.id) ?? fromBody.get((r.runtime_session_id ?? "").toLowerCase()));
    return {
      id: r.id,
      agent: r.backend,
      session_id: r.runtime_session_id ?? null,
      parent_id: r.parent_session_id
        ? (parentByNative.get(
            nativeKey(r.backend, r.execution_host ?? null, r.parent_session_id),
          ) ?? null)
        : null,
      spawned_from_id: r.spawned_from_session_id
        ? (parentByNative.get(
            nativeKey(r.backend, r.execution_host ?? null, r.spawned_from_session_id),
          ) ?? null)
        : (starters.get(r.id)?.id ?? null),
      starter: shellStarter(starters.get(r.id)),
      name: thread?.title || r.display_title || r.title || null,
      summary: r.summary ?? null,
      tokens_used: r.tokens_used ?? null,
      tokens_estimated: r.backend === "cursor" && r.tokens_used != null,
      ...(!r.transcript_path && NATIVE_CHAT_AGENTS.includes(r.backend)
        ? { transcript_pending: true }
        : {}),
      model: r.model ?? null,
      permission_mode: r.permission_mode ?? null,
      cwd: r.cwd ?? null,
      host: r.execution_host ?? null,
      pid: r.pid ?? null,
      status: thread && r.status === "stopped" ? "idle" : r.status,
      ...liveRunFields(r.backend, r.execution_host ?? null, r.runtime_session_id ?? null),
      ...(thread?.backgroundCount ? { background_work: true } : {}),
      working_children: childWork.get(r.id)?.working ?? 0,
      waiting_children: childWork.get(r.id)?.waiting ?? 0,
      automatic: r.automatic,
      hidden: r.hidden_at != null,
      renamed: r.display_title != null,
      project_id: r.project_id ?? null,
      handoff:
        handoff && (handoff.status === "ready" || handoff.status === "resumed")
          ? {
              id: handoff.id,
              branch: handoff.request.branch,
              commit: handoff.request.commit,
              status: handoff.status,
            }
          : null,
      send: send
        ? {
            id: send.id,
            status: send.status,
            host_label: send.host_label,
            host_url: send.host_url,
            remote_session_id: send.remote_session_id,
            error: send.error,
          }
        : null,
      task: t ? { id: t.id, title: t.title, status: t.status } : null,
      last_activity_at: r.last_activity_at?.toISOString() ?? null,
      created_at: r.created_at.toISOString(),
    };
  });
}

app.openapi(liveListRoute, async (c) => {
  const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
  const { agent, task_id, active, include_hidden, include_children, limit, project_id, ids } =
    c.req.valid("query");
  if (ids && (task_id || include_children))
    return c.json({ error: "ids cannot be combined with task_id or include_children" }, 400);
  const bodyIds = task_id ? await sessionIdsOfTask(task_id) : [];
  const linkedIds = task_id
    ? getDb()
        .select({ id: session_meta.session_id })
        .from(session_meta)
        .where(and(eq(session_meta.kind, "task"), eq(session_meta.target_id, task_id)))
        .all()
        .map(({ id }) => id)
    : [];
  const rows = await getDb().query.gateway_sessions.findMany({
    where: and(
      eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
      isNull(gateway_sessions.parent_session_id),
      include_hidden ? undefined : isNull(gateway_sessions.hidden_at),
      sql`NOT (coalesce(${gateway_sessions.tokens_used}, -1) = 0 AND ${gateway_sessions.summary} IS NULL)`,
      task_id
        ? undefined
        : or(
            isNotNull(gateway_sessions.transcript_path),
            ne(gateway_sessions.status, "stopped"),
            notInArray(gateway_sessions.backend, NATIVE_CHAT_AGENTS),
          ),
      project_id === "unassigned"
        ? isNull(gateway_sessions.project_id)
        : project_id
          ? eq(gateway_sessions.project_id, project_id)
          : undefined,
      agent ? eq(gateway_sessions.backend, agent) : undefined,
      ids ? inArray(gateway_sessions.id, ids) : undefined,
      task_id
        ? or(
            eq(gateway_sessions.task_id, task_id),
            bodyIds.length > 0
              ? and(
                  isNull(gateway_sessions.task_id),
                  inArray(gateway_sessions.runtime_session_id, bodyIds),
                )
              : undefined,
          )
        : undefined,
      active
        ? or(
            ne(gateway_sessions.status, "stopped"),
            sql`EXISTS (SELECT 1 FROM session_handoffs h WHERE h.live_session_id = ${gateway_sessions.id} AND h.status = 'ready')`,
            sql`EXISTS (SELECT 1 FROM session_sends s WHERE s.live_session_id = ${gateway_sessions.id} AND s.status = 'ready')`,
          )
        : undefined,
    ),
    orderBy: [desc(gateway_sessions.last_activity_at)],
    limit,
  });
  const listed = new Set(
    rows.map((row) => nativeKey(row.backend, row.execution_host ?? null, row.runtime_session_id)),
  );
  const children: typeof rows = [];
  let level = rows;
  while (include_children && level.length) {
    const parentIds = [...new Set(level.flatMap((row) => row.runtime_session_id ?? []))];
    level = parentIds.length
      ? (
          await getDb().query.gateway_sessions.findMany({
            where: and(
              eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
              include_hidden ? undefined : isNull(gateway_sessions.hidden_at),
              inArray(gateway_sessions.parent_session_id, parentIds),
            ),
            orderBy: [desc(gateway_sessions.last_activity_at)],
          })
        ).filter(
          (row) =>
            listed.has(nativeKey(row.backend, row.execution_host ?? null, row.parent_session_id)) &&
            !listed.has(nativeKey(row.backend, row.execution_host ?? null, row.runtime_session_id)),
        )
      : [];
    for (const row of level)
      listed.add(nativeKey(row.backend, row.execution_host ?? null, row.runtime_session_id));
    children.push(...level);
  }
  const results = await toLiveDtos(
    [...rows, ...children].filter((row) => access.allows(row.project_id)),
    access,
  );
  if (!task_id) return c.json({ sessions: results });
  const linkedGateways: (typeof rows)[number][] = [];
  const linkedChats: ReturnType<typeof threadToLiveDto>[] = [];
  const linkedAliases = new Set<string>();
  for (const id of linkedIds) {
    const ref = resolveSessionRef(id);
    if (!ref || linkedAliases.has(ref.canonicalId)) continue;
    linkedAliases.add(ref.canonicalId);
    if (ref.liveId) linkedAliases.add(ref.liveId);
    const { thread, gateway } = ref;
    if (!access.allows(thread?.projectId) || !access.allows(gateway?.project_id)) continue;
    const project = thread?.projectId ?? gateway?.project_id ?? "unassigned";
    if (project_id && project !== project_id) continue;
    if (agent && agent !== (thread?.config.agent ?? gateway?.backend)) continue;
    if (!include_hidden && (thread?.hidden || gateway?.hidden_at)) continue;
    if (thread) {
      const dto = threadToLiveDto(thread);
      if (!active || dto.status !== "stopped") linkedChats.push(dto);
    } else if (gateway && (!active || gateway.status !== "stopped")) {
      linkedGateways.push(gateway);
    }
  }
  return c.json({
    sessions: [
      ...results.filter((session) => !linkedAliases.has(session.id)),
      ...(await toLiveDtos(linkedGateways, access)),
      ...linkedChats,
    ]
      .sort((a, b) => (b.last_activity_at ?? "").localeCompare(a.last_activity_at ?? ""))
      .slice(0, limit),
  });
});

app.openapi(liveSearchRoute, async (c) => {
  const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
  const { q, agent, limit, project_id, include_hidden } = c.req.valid("query");
  const result = await searchSessions({
    q,
    agent,
    limit,
    projectId: project_id,
    includeHidden: include_hidden,
    runtime: hostRuntime(resolveExecHost()),
  });
  const hits = result.hits.filter((h) => access.allows(h.row.project_id));
  const dtos = await toLiveDtos(
    hits.map((h) => h.row),
    access,
  );
  return c.json(
    {
      rg: result.rg,
      ms: result.ms,
      hits: hits.map((h, i) => ({
        ...(dtos[i] as NonNullable<(typeof dtos)[number]>),
        score: h.score,
        matched: h.matched,
        snippets: h.snippets,
      })),
    },
    200,
  );
});

function normalizeHost(host: string | null | undefined): string {
  const value = host?.trim() ?? "";
  return !value || value === "local" ? "local" : value;
}

function threadToLiveDto(thread: ChatThread): z.infer<typeof LiveSessionSchema> {
  const st = chatStatus(thread.id);
  const createdMs = thread.spawnedBy?.at ?? thread.messages[0]?.timestamp ?? thread.updatedAt;
  const liveStatus: "idle" | "running" | "stopped" | "error" =
    st.status === "running" || st.status === "waiting" || st.status === "queued"
      ? "running"
      : st.status === "failed"
        ? "error"
        : st.status === "stopped"
          ? "stopped"
          : "idle";
  return {
    id: thread.id,
    agent: thread.config.agent,
    session_id: thread.runtimeId ?? null,
    chat_thread_id: thread.id,
    parent_id: null,
    spawned_from_id: st.parent_session_id ?? null,
    starter: null,
    name: thread.title,
    summary: st.last_message,
    tokens_used: null,
    tokens_estimated: false,
    model: thread.config.model || null,
    permission_mode: thread.config.permissionMode ?? null,
    cwd: thread.cwd,
    host: thread.host,
    pid: null,
    status: liveStatus,
    waiting_for_human: st.waiting_for !== null,
    waiting_for:
      st.waiting_for === "question"
        ? { reason: "question" as const, tool: null }
        : st.waiting_for === "approval"
          ? { reason: "permission" as const, tool: null }
          : null,
    background_work: false,
    working_children: st.working_children,
    waiting_children: st.waiting_children,
    hidden: !!thread.hidden,
    renamed: false,
    project_id: thread.projectId ?? null,
    handoff: null,
    send: null,
    task: null,
    last_activity_at: new Date(st.last_activity_at ?? st.updated_at).toISOString(),
    created_at: new Date(createdMs).toISOString(),
  };
}

app.openapi(liveListUnifiedRoute, async (c) => {
  const {
    scope,
    parent,
    project_id,
    project_ids,
    agent,
    host,
    status,
    q,
    include_hidden,
    include_subagents,
    sync,
    limit,
    offset,
  } = c.req.valid("query");
  if (sync) await syncNow();

  let parentKeys: Set<string> | null = null;
  const requestedParent =
    parent === "self" || (!parent && scope === "children")
      ? c.req.header("x-orc-session")?.trim() || null
      : (parent ?? null);
  if (requestedParent) {
    const resolvedParent = resolveSessionRef(requestedParent);
    parentKeys = new Set(
      [
        requestedParent,
        resolvedParent?.thread?.id,
        resolvedParent?.gateway?.id,
        resolvedParent?.thread?.runtimeId,
        resolvedParent?.gateway?.runtime_session_id,
      ].filter((value): value is string => !!value),
    );
  } else if (scope === "children") {
    return c.json(
      { sessions: [], total: 0, offset, limit, has_more: false, next_offset: null },
      200,
    );
  }

  const chatRows = scope === "native" ? [] : new ChatStore(getSqlite()).listSessions();
  const gatewayRows =
    scope === "chats"
      ? []
      : await getDb().query.gateway_sessions.findMany({
          where: eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
          orderBy: [desc(gateway_sessions.last_activity_at), desc(gateway_sessions.updated_at)],
          limit: 500,
        });

  const gatewayById = new Map(gatewayRows.map((row) => [row.id, row]));
  const gatewayByRuntime = new Map<string, (typeof gatewayRows)[number]>();
  for (const row of gatewayRows) {
    if (!row.runtime_session_id) continue;
    const key = `${sessionMessageBackend(row.backend)}\0${normalizeHost(row.execution_host)}\0${row.runtime_session_id}`;
    if (!gatewayByRuntime.has(key)) gatewayByRuntime.set(key, row);
  }

  const mergedGatewayIds = new Set<string>();
  const items: SessionListItem[] = [];
  const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
  const starters = nativeStarters(gatewayRows, (id) => access.allows(id));

  for (const chat of chatRows) {
    const linked =
      (chat.sourceId ? gatewayById.get(chat.sourceId) : undefined) ??
      (chat.runtimeId && (chat.backend || chat.agent)
        ? gatewayByRuntime.get(
            `${sessionMessageBackend(chat.backend ?? chat.agent ?? "")}\0${normalizeHost(chat.host)}\0${chat.runtimeId}`,
          )
        : undefined);
    if (linked) mergedGatewayIds.add(linked.id);
    if (!access.allows(linked?.project_id)) continue;
    const running = chatControl().running(chat.id);
    const waiting = running ? chatControl().waiting(chat.id) : null;
    const itemStatus = waiting ? "waiting" : running ? "running" : chat.queued ? "queued" : "idle";
    const updatedAt = Math.max(
      chat.updatedAt,
      linked?.last_activity_at?.getTime() ?? linked?.updated_at.getTime() ?? 0,
    );
    items.push({
      session_id: chat.id,
      source: "chat",
      title: chat.title || linked?.display_title || linked?.title || chat.id,
      agent: chat.agent ?? (chat.backend ? sessionMessageBackend(chat.backend) : null),
      model: chat.runtimeModel ?? (chat.model || null) ?? linked?.model ?? null,
      status: itemStatus,
      waiting_for: waiting,
      project_id: chat.projectId ?? linked?.project_id ?? null,
      cwd: chat.cwd ?? linked?.cwd ?? null,
      host: chat.host ?? linked?.execution_host ?? null,
      parent_session_id:
        chat.spawnedFrom ??
        linked?.spawned_from_session_id ??
        linked?.parent_session_id ??
        (linked && starters.get(linked.id)?.id) ??
        null,
      working_children: 0,
      waiting_children: 0,
      native_session_id: chat.runtimeId ?? linked?.runtime_session_id ?? null,
      live_session_id: linked?.id ?? null,
      hidden: Boolean(chat.hidden || linked?.hidden_at != null),
      last_message: linked?.summary ? linked.summary.slice(0, 300) : null,
      updated_at: updatedAt,
      last_activity_at: linked?.last_activity_at?.getTime() ?? chat.updatedAt,
    });
  }

  for (const row of gatewayRows) {
    if (mergedGatewayIds.has(row.id)) continue;
    if (row.parent_session_id && !include_subagents && !parentKeys) continue;
    const live = liveRunFields(
      row.backend,
      row.execution_host ?? null,
      row.runtime_session_id ?? null,
    );
    const waitingFor = live.waiting_for?.reason ?? null;
    const updatedAt = row.last_activity_at?.getTime() ?? row.updated_at.getTime();
    items.push({
      session_id: row.id,
      source: "native",
      title: row.display_title ?? row.title ?? row.id,
      agent: sessionMessageBackend(row.backend),
      model: row.model ?? null,
      status: waitingFor ? "waiting" : row.status,
      waiting_for: waitingFor,
      project_id: row.project_id ?? null,
      cwd: row.cwd ?? null,
      host: row.execution_host ?? null,
      parent_session_id:
        row.spawned_from_session_id ?? row.parent_session_id ?? starters.get(row.id)?.id ?? null,
      working_children: 0,
      waiting_children: 0,
      native_session_id: row.runtime_session_id ?? null,
      live_session_id: row.id,
      hidden: row.hidden_at != null,
      last_message: row.summary ? row.summary.slice(0, 300) : null,
      updated_at: updatedAt,
      last_activity_at: row.last_activity_at?.getTime() ?? null,
    });
  }

  const projectIdSet = project_ids
    ? new Set(
        project_ids
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
      )
    : null;
  const agentFilter = agent ? sessionMessageBackend(agent) : null;
  const hostFilter = host ? normalizeHost(host) : null;
  const needle = q?.toLowerCase() ?? null;

  const filtered = items
    .filter((item) => {
      if (!access.allows(item.project_id)) return false;
      if (!include_hidden && item.hidden) return false;
      if (parentKeys && (!item.parent_session_id || !parentKeys.has(item.parent_session_id))) {
        return false;
      }
      if (project_id === "unassigned") {
        if (item.project_id !== null) return false;
      } else if (project_id) {
        if (item.project_id !== project_id) return false;
      } else if (projectIdSet && projectIdSet.size > 0) {
        if (!item.project_id || !projectIdSet.has(item.project_id)) return false;
      }
      if (agentFilter) {
        const itemAgent = item.agent ? sessionMessageBackend(item.agent) : "";
        if (itemAgent !== agentFilter && item.agent !== agent) return false;
      }
      if (hostFilter && normalizeHost(item.host) !== hostFilter) return false;
      if (status) {
        if (status === "active") {
          if (!["running", "waiting", "queued"].includes(item.status)) return false;
        } else if (item.status !== status) {
          return false;
        }
      }
      if (needle) {
        const hay = [
          item.title,
          item.cwd,
          item.session_id,
          item.native_session_id,
          item.last_message,
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updated_at - a.updated_at || a.session_id.localeCompare(b.session_id));

  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  const childWork = childWorkCountsMany(
    page.map((item) => ({
      id: item.session_id,
      nativeId: item.native_session_id,
      backend: item.agent,
      host: item.host,
    })),
  );
  for (const item of page) {
    const counts = childWork.get(item.session_id);
    if (counts) {
      item.working_children = counts.working;
      item.waiting_children = counts.waiting;
    }
    if (item.source === "chat") {
      try {
        const st = chatStatus(item.session_id, undefined, (id) => access.allows(id));
        item.status = st.status;
        item.waiting_for = st.waiting_for;
        item.working_children = st.working_children;
        item.waiting_children = st.waiting_children;
        item.last_message = st.last_message ? st.last_message.slice(0, 300) : item.last_message;
        item.last_activity_at = st.last_activity_at ?? item.last_activity_at;
      } catch {
        // Keep summary fields if thread payload is unreadable.
      }
    }
  }
  const hasMore = offset + page.length < total;
  return c.json(
    {
      sessions: page,
      total,
      offset,
      limit,
      has_more: hasMore,
      next_offset: hasMore ? offset + page.length : null,
    },
    200,
  );
});

// Registered after static /sessions/live/* routes: Hono matches in
// registration order, so {id} would otherwise swallow "search" or "list".
app.openapi(liveGetRoute, async (c) => {
  const { id } = c.req.valid("param");
  const resolved = resolveSessionRef(id);
  if (!resolved) throw new NotFoundError("Session", id);
  const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
  access.require(resolved.gateway?.project_id);
  access.require(resolved.thread?.projectId);
  if (resolved.gateway) {
    const [session] = await toLiveDtos([resolved.gateway], access);
    if (session) return c.json(session, 200);
  }
  if (!resolved.thread) throw new NotFoundError("Session", id);
  return c.json(threadToLiveDto(resolved.thread), 200);
});

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/cache",
    tags: ["Sessions"],
    summary: "Read recorded prompt-cache usage for a native session",
    request: { params: z.object({ id: z.string().min(1).max(200) }) },
    responses: {
      200: {
        description:
          "Numeric cache usage; absent evidence is null and timing is only a cautious hint",
        content: { "application/json": { schema: SessionCacheUsageSchema } },
      },
      404: { description: "Session not found" },
      503: { description: "Cache data could not be read" },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const resolved = resolveSessionRef(id);
    if (!resolved) throw new NotFoundError("Session", id);
    const row = resolved.gateway;
    c.header("Cache-Control", "no-store");
    if (!row?.transcript_path || !["claude", "codex", "pi", "opencode"].includes(row.backend))
      return c.json(emptySessionCacheUsage(), 200);
    const runtime = hostRuntime(execHostFor(row.execution_host ?? null));
    return c.json(
      await loadSessionCacheUsage(
        runtime,
        row.backend,
        row.transcript_path,
        row.runtime_session_id ?? null,
      ),
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/analytics",
    tags: ["Sessions"],
    summary: "Read chat, turn, tool, context and cache analytics for a native session",
    request: { params: z.object({ id: z.string().min(1).max(200) }) },
    responses: {
      200: {
        description: "Analytics for the chat that owns this native session",
        content: { "application/json": { schema: ChatAnalyticsSchema } },
      },
      404: { description: "Session, or its chat, not found" },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const resolved = resolveSessionRef(id);
    if (!resolved) throw new NotFoundError("Session", id);
    const row = resolved.gateway;
    const thread =
      resolved.thread ??
      (row
        ? (new ChatStore(getSqlite()).bySource(row.id) ??
          (row.runtime_session_id
            ? (new ChatStore(getSqlite()).byRuntime(
                row.backend,
                row.execution_host ?? null,
                row.runtime_session_id,
              )[0] ?? null)
            : null))
        : null);
    if (!thread) throw new NotFoundError("Chat for session", id);
    c.header("Cache-Control", "no-store");
    return c.json(
      await chatAnalyticsFor(thread, {
        backend: row?.backend ?? thread.backend,
        model: row?.model ?? (thread.config.model || null),
        transcript_path: row?.transcript_path ?? null,
        runtime_session_id: row?.runtime_session_id ?? thread.runtimeId ?? null,
        tokens_used: row?.tokens_used ?? null,
      }),
      200,
    );
  },
);

const SessionArtifactLink = z.object({
  id: z.string(),
  title: z.string(),
  updated_at: z.number().optional(),
});

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/artifacts",
    tags: ["Sessions"],
    summary: "List scratchpads, tasks and GitHub links associated with this session",
    request: { params: z.object({ id: z.string().min(1).max(200) }) },
    responses: {
      200: {
        description: "Session artifacts and associations",
        content: {
          "application/json": {
            schema: z
              .object({
                chat_thread_id: z.string().nullable(),
                flow_runs: z
                  .array(
                    z.object({
                      id: z.string(),
                      task_id: z.string().nullable(),
                      name: z.string(),
                      started_at: z.number().optional(),
                      status: z.string(),
                    }),
                  )
                  .optional(),
                scratchpads: z.array(SessionArtifactLink),
                github_pulls: z.array(z.object({ url: z.string().url() })),
                github_issues: z.array(
                  z.object({
                    reference: z.string(),
                    url: z.string().url(),
                    task_id: z.string().nullable(),
                    title: z.string().nullable(),
                  }),
                ),
                tasks: z.array(
                  SessionArtifactLink.extend({
                    github_issue: z.string().url().nullable(),
                    source: z.enum(["orc", "github"]),
                    status: z.string(),
                    attached: z.boolean(),
                  }),
                ),
              })
              .openapi("SessionArtifacts"),
          },
        },
      },
      404: { description: "Session not found" },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const session = resolveSessionRef(id);
    if (!session) throw new NotFoundError("Session", id);
    const ids = [...new Set([session.chatId, session.liveId, session.nativeId])].filter(
      (value): value is string => value !== null,
    );
    const store = new ScratchpadStore(getSqlite());
    const scratchpads = ids
      .flatMap((session_id) => store.list({ session_id }))
      .filter((pad) => !pad.archived_at)
      .sort((a, b) => b.updated_at - a.updated_at)
      .map(({ id, title, updated_at }) => ({ id, title, updated_at: updated_at * 1000 }));
    const linkedTaskId =
      session.gateway?.task_id ??
      (session.nativeId
        ? (await bodyLinkIndex()).get(session.nativeId.toLowerCase())?.id
        : undefined);
    const createdHere = inArray(tasks.origin_session_id, ids);
    const associations = listSessionAssociations(session);
    const explicitLinks = associations.filter(({ kind }) => kind === "task").map(({ id }) => id);
    const issueReferences = new Set(
      associations.filter(({ kind }) => kind === "github_issue").map(({ id }) => id),
    );
    const attached = new Set(explicitLinks);
    const sessionTasks = getDb()
      .select({
        id: tasks.id,
        title: tasks.title,
        updated_at: tasks.updated_at,
        status: tasks.status,
        github_issue: tasks.github_issue,
        github_issue_id: tasks.github_issue_id,
      })
      .from(tasks)
      .where(
        or(
          createdHere,
          explicitLinks.length ? inArray(tasks.id, explicitLinks) : undefined,
          linkedTaskId ? eq(tasks.id, linkedTaskId) : undefined,
        ),
      )
      .orderBy(desc(tasks.updated_at), desc(tasks.id))
      .all();
    const flowRuns = getSqlite()
      .query<
        { id: string; task_id: string | null; name: string; status: string; started_at: number },
        [string, string]
      >(`
      WITH linked_tasks AS (SELECT value FROM json_each(?)),
           session_ids AS (SELECT value FROM json_each(?))
      SELECT id, task_id, name, status, started_at FROM (
        SELECT id, task_id, flow_name AS name, status, started_at FROM flow_runs
        WHERE task_id IN linked_tasks OR id IN (
          SELECT flow_run_id FROM flow_node_runs WHERE gateway_session_id IN session_ids
        )
        UNION ALL
        SELECT id, NULL, json_extract(definition, '$.name'), status, started_at FROM factory_runs
        WHERE task_id IN linked_tasks OR id IN (
          SELECT run_id FROM factory_links WHERE task_id IN linked_tasks
          UNION SELECT run_id FROM factory_steps WHERE session_id IN session_ids OR task_id IN linked_tasks
          UNION SELECT step.run_id FROM factory_agent_turns turn
            JOIN factory_steps step ON step.id = turn.step_id WHERE turn.session_id IN session_ids
        )
      ) ORDER BY started_at DESC, id DESC LIMIT 20
    `)
      .all(JSON.stringify(sessionTasks.map((task) => task.id)), JSON.stringify(ids));
    const tasksByIssue = new Map<string, { id: string; title: string }>();
    for (const task of sessionTasks) {
      const reference = task.github_issue && githubIssueReference(task.github_issue);
      if (reference && !tasksByIssue.has(reference)) tasksByIssue.set(reference, task);
    }
    if (issueReferences.size) {
      const projectId = session.thread?.projectId ?? session.gateway?.project_id;
      if (projectId) {
        const imported = getDb()
          .select({ id: tasks.id, title: tasks.title, url: tasks.github_issue })
          .from(tasks)
          .where(
            and(
              eq(tasks.project_id, projectId),
              inArray(
                sql<string>`lower(rtrim(trim(${tasks.github_issue}), '/'))`,
                [...issueReferences].map(githubIssueWebUrl),
              ),
            ),
          )
          .orderBy(desc(tasks.updated_at), desc(tasks.id))
          .all();
        for (const task of imported) {
          const reference = task.url && githubIssueReference(task.url);
          if (reference && issueReferences.has(reference) && !tasksByIssue.has(reference)) {
            tasksByIssue.set(reference, task);
          }
        }
      }
    }
    return c.json(
      {
        chat_thread_id: session.chatId,
        ...(flowRuns.length
          ? { flow_runs: flowRuns.map((run) => ({ ...run, started_at: run.started_at * 1000 })) }
          : {}),
        scratchpads,
        github_pulls: associations
          .filter(({ kind }) => kind === "github_pr")
          .map(({ id }) => ({ url: id })),
        github_issues: [...issueReferences].map((reference) => ({
          reference,
          url: githubIssueWebUrl(reference),
          task_id: tasksByIssue.get(reference)?.id ?? null,
          title: tasksByIssue.get(reference)?.title ?? null,
        })),
        tasks: sessionTasks.map(
          ({ id, title, status, github_issue, github_issue_id, updated_at }) => ({
            updated_at: updated_at.getTime(),
            source: github_issue_id ? ("github" as const) : ("orc" as const),
            id,
            title,
            status,
            attached: attached.has(id),
            github_issue:
              github_issue && githubIssueReference(github_issue) ? github_issue.trim() : null,
          }),
        ),
      },
      200,
    );
  },
);

function sessionLinkedPull(id: string, url: string) {
  const session = resolveSessionRef(id);
  if (!session) throw new NotFoundError("Session", id);
  const pull = githubPullReference(url);
  if (!pull) throw new ValidationError("Enter a GitHub pull request URL");
  if (
    !listSessionAssociations(session).some(
      (link) => link.kind === "github_pr" && link.id === pull.url,
    )
  ) {
    throw new NotFoundError("Linked pull request", pull.url);
  }
  const deps = linkedPullDeps(session.thread?.host ?? session.gateway?.execution_host ?? null);
  return { pull, deps };
}

const linkedPullRequest = {
  params: z.object({ id: z.string().min(1).max(200) }),
  query: z.object({ url: GithubPullUrlSchema }),
};
app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/pull-status",
    tags: ["GitHub"],
    summary: "Read GitHub status for a pull request linked to the session",
    request: linkedPullRequest,
    responses: {
      200: {
        description: "Current pull request status",
        content: { "application/json": { schema: LinkedPullStatusSchema } },
      },
    },
  }),
  async (c) => {
    const { pull, deps } = sessionLinkedPull(c.req.valid("param").id, c.req.valid("query").url);
    c.header("Cache-Control", "no-store");
    return c.json(await readLinkedPullStatus(pull, deps, c.req.raw.signal), 200);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/pull-review",
    tags: ["GitHub"],
    summary: "Read files and discussion for a pull request linked to the session",
    request: linkedPullRequest,
    responses: {
      200: {
        description: "Pull request review",
        content: { "application/json": { schema: PullReviewSchema } },
      },
    },
  }),
  async (c) => {
    const { pull, deps } = sessionLinkedPull(c.req.valid("param").id, c.req.valid("query").url);
    c.header("Cache-Control", "no-store");
    return c.json(await readPullReview(pull.repo, null, pull.number, deps), 200);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/{id}/pull-review/comments",
    tags: ["GitHub"],
    summary: "Post an explicit comment on a pull request linked to the session",
    request: {
      ...linkedPullRequest,
      body: { required: true, content: { "application/json": { schema: PullCommentInputSchema } } },
    },
    responses: {
      204: { description: "Comment posted" },
      409: { description: "Pull request changed or closed" },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const callerId = c.req.header("X-ORC-Session")?.trim();
    if (callerId) {
      const session = resolveSessionRef(id);
      if (!session) throw new NotFoundError("Session", id);
      if (!canChangeSessionAssociations(session, callerId))
        throw new ForbiddenError(
          "Only a session or its ancestor can comment on its linked pull requests",
        );
    }
    const { pull, deps } = sessionLinkedPull(id, c.req.valid("query").url);
    await postPullComment(pull.repo, null, pull.number, c.req.valid("json"), deps);
    return c.body(null, 204);
  },
);

function canChangeSessionAssociations(
  session: NonNullable<ReturnType<typeof resolveSessionRef>>,
  callerId: string,
): boolean {
  const { thread, gateway } = session;
  return thread
    ? thread.id === callerId ||
        thread.runtimeId === callerId ||
        gateway?.id === callerId ||
        spawnChain(thread.id).includes(callerId)
    : !!gateway && (gateway.id === callerId || gateway.runtime_session_id === callerId);
}

function addSessionIds(ids: Set<string>, id: string | null | undefined): void {
  if (!id || ids.has(id)) return;
  ids.add(id);
  const ref = resolveSessionRef(id);
  if (!ref) return;
  for (const value of [ref.canonicalId, ref.chatId, ref.liveId, ref.nativeId])
    if (value && !ids.has(value)) ids.add(value);
}

/** Chat and gateway ids of the sessions that started this session, nearest first. */
function sessionAncestorIds(
  session: NonNullable<ReturnType<typeof resolveSessionRef>>,
): Set<string> {
  const ids = new Set<string>();
  const { thread, gateway } = session;
  if (thread) for (const id of spawnChain(thread.id)) addSessionIds(ids, id);
  const seen = new Set<string>();
  // Only the ORC spawn marker grants ancestor authority; native process
  // parentage is informational and must not widen it.
  let parent = gateway?.spawned_from_session_id ?? null;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    addSessionIds(ids, parent);
    const ref = resolveSessionRef(parent);
    parent = ref?.gateway?.spawned_from_session_id ?? null;
  }
  return ids;
}

/** Only the session that started the target, or one of its ancestors, may change reporting. */
function canChangeSessionNotify(
  session: NonNullable<ReturnType<typeof resolveSessionRef>>,
  callerId: string,
): boolean {
  const ref = resolveSessionRef(callerId);
  const callerIds = new Set<string>([callerId]);
  if (ref)
    for (const value of [ref.canonicalId, ref.chatId, ref.liveId, ref.nativeId])
      if (value) callerIds.add(value);
  for (const id of sessionAncestorIds(session)) if (callerIds.has(id)) return true;
  return false;
}

app.openapi(liveTranscriptRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { offset, limit, q } = c.req.valid("query");
  const resolved = resolveSessionRef(id);
  if (!resolved) throw new NotFoundError("Session", id);
  const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
  access.require(resolved.thread?.projectId);
  const own = resolved.gateway;
  access.require(own?.project_id);
  const row =
    own && !own.transcript_path && own.runtime_session_id
      ? (getSqlite()
          .query<NonNullable<typeof own>, [string, string, string, string]>(
            `SELECT * FROM gateway_sessions
             WHERE runtime_session_id = ? AND backend IN (?, ?) AND IFNULL(execution_host, '') = ?
               AND transcript_path IS NOT NULL LIMIT 1`,
          )
          .get(
            own.runtime_session_id,
            own.backend,
            sessionMessageBackend(own.backend),
            own.execution_host ?? "",
          ) ?? own)
      : own;
  access.require(row?.project_id);
  if (row?.transcript_path) {
    const runtime = hostRuntime(execHostFor(row.execution_host ?? null));
    if (await runtime.isFile(row.transcript_path)) {
      const externalId = row.runtime_session_id ?? null;
      const bytes = await loadTranscriptBytes(
        runtime,
        row.backend,
        row.transcript_path,
        externalId,
      );
      const host = runtime.host.kind === "ssh" ? runtime.host.alias : "local";
      return c.json(
        await readTranscriptBytes(
          bytes,
          row.backend,
          transcriptCacheKey(host, row.backend, row.transcript_path, externalId),
          {
            offset,
            limit,
            q,
          },
        ),
        200,
      );
    }
  }
  if (resolved.thread) {
    return c.json(chatThreadTranscript(resolved.thread, { offset, limit, q }), 200);
  }
  throw new NotFoundError("Transcript for session", id);
});

app.openapi(liveSyncRoute, async (c) => c.json({ results: await syncNow() }, 200));

app.openapi(liveUpdateRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const nextTitle = body.title !== undefined ? body.title : body.display_title;
  const hasChatConfigPatch =
    body.model !== undefined ||
    body.effort !== undefined ||
    body.permission_mode !== undefined ||
    body.send_while_running !== undefined;
  const hasAnyPatch =
    body.association !== undefined ||
    body.project_id !== undefined ||
    nextTitle !== undefined ||
    body.hidden !== undefined ||
    body.notify !== undefined ||
    hasChatConfigPatch;
  if (!hasAnyPatch) {
    throw new ValidationError(
      "Send at least one of title, display_title, hidden, association, project_id, notify, model, effort, permission_mode or send_while_running",
    );
  }
  const resolved = resolveSessionRef(id);
  if (!resolved) throw new NotFoundError("Session", id);
  const row = resolved.gateway;
  const thread = resolved.thread;
  const callerId = c.req.header("X-ORC-Session")?.trim();
  const access = new AgentProjectAccess(getSqlite(), callerId);
  access.require(row?.project_id);
  access.require(thread?.projectId);
  access.require(body.project_id);
  if (thread?.assistant && body.project_id !== undefined && body.project_id !== thread.projectId)
    throw new ForbiddenError("A persistent agent cannot change its private project.");
  if (callerId && (body.hidden !== undefined || body.association !== undefined)) {
    if (!canChangeSessionAssociations(resolved, callerId)) {
      throw new ForbiddenError(
        body.hidden !== undefined
          ? "Only a session or its ancestor can hide or unhide it"
          : "Only a session or its ancestor can change its associations",
      );
    }
  }
  if (callerId && body.notify !== undefined && !canChangeSessionNotify(resolved, callerId)) {
    throw new ForbiddenError(
      "Only the session that started this session (or one of its ancestors) can change its report policy",
    );
  }
  if (body.association) {
    if (Object.keys(body).length !== 1)
      throw new ValidationError("Send association separately from session settings");
    updateSessionAssociation(resolved, body.association);
    changes.publish("sessions");
    if (thread) return c.json(threadToLiveDto(thread), 200);
    if (row) {
      const [dto] = await toLiveDtos([row], access);
      if (dto) return c.json(dto, 200);
    }
    throw new NotFoundError("Session", id);
  }
  if (callerId && body.permission_mode) {
    const actor = resolveSessionRef(callerId);
    const parentId = thread?.spawnedBy?.sessionId ?? row?.spawned_from_session_id;
    if (
      !actor ||
      actor.canonicalId === resolved.canonicalId ||
      !parentId ||
      resolveSessionRef(parentId)?.canonicalId !== actor.canonicalId
    )
      throw new ForbiddenError(
        "Only the session that directly started this child can change its permissions",
      );
    const caller = sessionPermission(actor.canonicalId);
    if (permissionModeRank(body.permission_mode) > caller.rank)
      throw new ForbiddenError(
        `This session runs in ${caller.mode} and cannot set ${body.permission_mode}; a person raises it in the session view`,
      );
  }
  if (hasChatConfigPatch && !thread) {
    throw new ValidationError(
      "model, effort, permission_mode and send_while_running can only be updated on ORC chat sessions",
    );
  }
  if (
    body.project_id &&
    !(await db.query.projects.findFirst({ where: eq(projects.id, body.project_id) }))
  ) {
    throw new NotFoundError("Project", body.project_id);
  }

  let updatedThread: ChatThread | null = thread;
  if (
    thread &&
    (nextTitle !== undefined ||
      body.hidden !== undefined ||
      body.project_id !== undefined ||
      body.notify !== undefined ||
      hasChatConfigPatch)
  ) {
    const updater = chatControl().updateThread;
    if (!updater) {
      throw new ValidationError("Chat session updates are unavailable");
    }
    updatedThread = updater(thread.id, body) ?? thread;
  }

  if (body.project_id !== undefined) {
    const notifications = new NotificationStore(getSqlite());
    if (row) notifications.assignProject(row.id, body.project_id, row.cwd);
    if (thread) notifications.assignProject(thread.id, body.project_id, thread.cwd);
    changes.publish("notifications");
  }

  if (row) {
    const patch: Partial<typeof gateway_sessions.$inferInsert> = {};
    if (body.project_id !== undefined) patch.project_id = body.project_id;
    if (nextTitle !== undefined) patch.display_title = nextTitle;
    if (body.hidden !== undefined)
      patch.hidden_at = body.hidden ? (row.hidden_at ?? new Date()) : null;
    if (body.notify !== undefined) patch.notify = body.notify;
    if (Object.keys(patch).length > 0) {
      await db
        .update(gateway_sessions)
        .set({ ...patch, updated_at: new Date() })
        .where(eq(gateway_sessions.id, row.id));
    }
    changes.publish("sessions");
    const [dto] = await toLiveDtos(
      [
        {
          ...row,
          ...(body.project_id !== undefined ? { project_id: body.project_id } : {}),
          ...(nextTitle !== undefined ? { display_title: nextTitle } : {}),
          ...(body.hidden !== undefined ? { hidden_at: patch.hidden_at ?? null } : {}),
          ...(body.notify !== undefined ? { notify: body.notify } : {}),
        },
      ],
      access,
    );
    if (dto) {
      if (updatedThread) {
        if (body.model !== undefined) dto.model = updatedThread.config.model || null;
        if (body.permission_mode !== undefined) {
          dto.permission_mode = updatedThread.config.permissionMode ?? null;
        }
      }
      return c.json(dto, 200);
    }
  }
  if (!updatedThread) throw new NotFoundError("Session", id);
  changes.publish("sessions");
  return c.json(threadToLiveDto(updatedThread), 200);
});

app.openapi(listRoute, async (c) => {
  const db = getDb();
  const { agent, job_run_id, project_id, limit, offset, order } = c.req.valid("query");

  const conditions = [];
  if (agent) conditions.push(eq(sessions.agent, agent));
  if (job_run_id) conditions.push(eq(sessions.job_run_id, job_run_id));
  if (project_id === "unassigned") conditions.push(isNull(sessions.project_id));
  else if (project_id) conditions.push(eq(sessions.project_id, project_id));
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db.query.sessions.findMany({
    limit,
    offset,
    orderBy:
      order === "asc"
        ? [asc(sessions.created_at), asc(sessions.id)]
        : [desc(sessions.created_at), desc(sessions.id)],
    where,
  });
  const [counted] = await db.select({ total: sql<number>`count(*)` }).from(sessions).where(where);

  return c.json({
    sessions: rows.map(toDto),
    total: Number(counted?.total ?? 0),
  });
});

app.openapi(createSessionRoute, async (c) => {
  const db = getDb();
  const body = c.req.valid("json");
  let projectId: string | null = null;
  const projectRef = body.project_id ?? body.project;
  if (projectRef) {
    const project = await db.query.projects.findFirst({
      where: or(eq(projects.id, projectRef), eq(projects.name, projectRef)),
      columns: { id: true },
    });
    if (!project) throw new NotFoundError("Project", projectRef);
    projectId = project.id;
  }
  const id = ulid();
  const createdAt = new Date();
  await db.insert(sessions).values({
    id,
    agent: body.agent,
    agent_version: body.agent_version,
    project_id: projectId,
    summary: body.summary,
    tokens_used: body.tokens_used,
    created_at: createdAt,
  });
  const created = await db.query.sessions.findFirst({ where: eq(sessions.id, id) });
  if (!created) throw new NotFoundError("Session", id);
  return c.json(toDto(created), 201);
});

app.openapi(getRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");

  const session = await db.query.sessions.findFirst({
    where: eq(sessions.id, id),
  });
  if (!session) throw new NotFoundError("Session", id);

  const sqlite = (db as unknown as { $client: Database }).$client;

  type EventRow = {
    id: string;
    type: string;
    priority: number;
    data: string;
    created_at: number;
  };

  const events = sqlite
    .query<EventRow, string>(
      `SELECT id, type, priority, data, created_at
       FROM session_events WHERE session_id = ?
       ORDER BY created_at ASC`,
    )
    .all(id);

  const snap = sqlite
    .query<{ xml: string }, string>(
      "SELECT xml FROM session_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(id);

  return c.json({
    ...toDto(session),
    snapshot: snap?.xml ?? null,
    events: events.map((e) => ({
      id: e.id,
      type: e.type,
      priority: e.priority,
      data: e.data,
      created_at: new Date(e.created_at * 1000).toISOString(),
    })),
  });
});

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/{id}/files",
    tags: ["Sessions"],
    summary: "Browse files inside a session workspace",
    request: {
      params: z.object({ id: z.string().min(1).max(200) }),
      query: z.object({ path: z.string().max(4096).default("") }),
    },
    responses: {
      200: {
        description: "Workspace files",
        content: {
          "application/json": {
            schema: z.object({
              root: z.string(),
              path: z.string(),
              entries: z
                .array(
                  z.object({
                    name: z.string(),
                    path: z.string(),
                    directory: z.boolean(),
                    ignored: z.boolean().optional(),
                  }),
                )
                .nullable(),
              content: z.string().nullable(),
              binary: z.boolean(),
              truncated: z.boolean(),
            }),
          },
        },
      },
      404: { description: "Session not found" },
    },
  }),
  async (c) => {
    const session = await previewSession(c.req.valid("param").id);
    const cwd = session.host.kind === "local" ? await realpath(session.cwd) : session.cwd;
    const root = (await gitStatus(session.host, cwd)).root ?? cwd;
    const path =
      c.req.valid("query").path ||
      (session.host.kind === "ssh" ? posix.relative : relative)(root, cwd);
    return c.json(await checkoutFiles(session.host, session.cwd, path), 200);
  },
);

export { app as sessionsRouter };
