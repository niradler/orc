import { permissionModeRank } from "@orcai/core/agent-run";
import type { ChatMessage, ChatThread } from "@orcai/core/chat";
import { sessionMessageBackend } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { gateway_sessions } from "@orcai/db/schema";
import { eq } from "drizzle-orm";
import { LIVE_CHAT_ID } from "./common.js";
import { isShellStartedSql, nativeStarterJoinSql } from "./native-starter.js";
import type { TranscriptBlock, TranscriptPage, TranscriptTurn } from "./transcript.js";

export type GatewaySessionRow = typeof gateway_sessions.$inferSelect;

// Provider-reported launches are for display only. A runtime ID is local to a
// backend and host. Never use this relationship to authorize session control.
function nativeLaunches(ids: string[], direction: "starters" | "children" | "working") {
  if (!ids.length) return [];
  const by =
    direction === "working"
      ? "starter.runtime_session_id"
      : direction === "starters"
        ? "child.id"
        : "starter.id";
  // Match gateway_sessions_live_native_idx, including its normalized host and partial predicate.
  return getSqlite()
    .query<
      {
        child: string;
        starter: string;
        title: string | null;
        project_id: string | null;
        child_project_id: string | null;
        backend: string;
        host: string;
        parent_session_id: string;
        runtime_session_id: string | null;
        shell: number;
      },
      [string, string]
    >(`
      SELECT child.id AS child, starter.id AS starter, child.backend,
        COALESCE(starter.display_title, starter.title) AS title, starter.project_id,
        child.project_id AS child_project_id,
        IFNULL(child.execution_host,'') AS host,
        starter.runtime_session_id AS parent_session_id, child.runtime_session_id,
        ${isShellStartedSql("child")} AS shell
      FROM gateway_sessions child JOIN gateway_sessions starter
        ON starter.chat_id='${LIVE_CHAT_ID}' AND starter.backend=child.backend
        AND IFNULL(starter.execution_host,'')=IFNULL(child.execution_host,'')
        AND ${nativeStarterJoinSql("child", "starter")}
      WHERE child.chat_id=? AND child.id<>starter.id
        AND child.hidden_at IS NULL AND starter.hidden_at IS NULL
        AND child.spawned_from_session_id IS NULL AND child.parent_session_id IS NULL
        AND ${by} IN (SELECT value FROM json_each(?))
        AND (child.project_id IS starter.project_id${direction === "working" ? ") AND child.status='running'" : ` OR ${isShellStartedSql("child")})`}`)
    .all(LIVE_CHAT_ID, JSON.stringify(ids));
}

export function runningNativeLaunches(nativeIds: string[]) {
  return nativeLaunches(nativeIds, "working");
}

/** Only a run started from a shell can have its starter in another project. */
export function nativeStarters(
  rows: Pick<GatewaySessionRow, "id" | "native_starter_id">[],
  allows: (projectId: string | null) => boolean,
) {
  const ids = rows.filter((r) => r.native_starter_id).map((r) => r.id);
  return new Map(
    nativeLaunches(ids, "starters")
      .filter((link) => allows(link.project_id))
      .map(({ child, starter, title, project_id, shell }) => [
        child,
        { id: starter, title, project_id, shell: shell === 1 },
      ]),
  );
}

/** Without `allows`, only relatives in the session's own project are returned. */
export function nativeLaunchFamily(
  row: GatewaySessionRow | null,
  allows = (projectId: string | null) => projectId === (row?.project_id ?? null),
) {
  return {
    starter: row ? nativeStarters([row], allows).get(row.id)?.id : undefined,
    children: row?.runtime_session_id
      ? nativeLaunches([row.id], "children")
          .filter((link) => allows(link.child_project_id))
          .map((link) => link.child)
      : [],
  };
}

export type ResolvedSession = {
  thread: ChatThread | null;
  gateway: GatewaySessionRow | null;
  canonicalId: string;
  chatId: string | null;
  liveId: string | null;
  nativeId: string | null;
  backend: string;
};

type GatewayLookupId = {
  id: string;
  chat_id: string;
  backend: string;
  execution_host: string | null;
  runtime_session_id: string | null;
  status: string;
  last_activity_at: number | null;
  updated_at: number;
};

function loadGatewayRow(id: string): GatewaySessionRow | null {
  return getDb().select().from(gateway_sessions).where(eq(gateway_sessions.id, id)).get() ?? null;
}

function backendMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return sessionMessageBackend(a) === sessionMessageBackend(b);
}

function pickBestGateway(
  rows: GatewayLookupId[],
  backend?: string,
  host?: string | null,
): GatewayLookupId | null {
  let candidates = rows;
  if (backend) {
    candidates = candidates.filter((row) => backendMatches(row.backend, backend));
  }
  if (host !== undefined) {
    candidates = candidates.filter((row) => (row.execution_host ?? null) === (host ?? null));
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const liveA = a.chat_id === LIVE_CHAT_ID ? 0 : 1;
    const liveB = b.chat_id === LIVE_CHAT_ID ? 0 : 1;
    if (liveA !== liveB) return liveA - liveB;
    const stopA = a.status === "stopped" ? 1 : 0;
    const stopB = b.status === "stopped" ? 1 : 0;
    if (stopA !== stopB) return stopA - stopB;
    return (b.last_activity_at ?? b.updated_at) - (a.last_activity_at ?? a.updated_at);
  });
  return candidates[0] ?? null;
}

function findGatewayForThread(thread: ChatThread): GatewaySessionRow | null {
  const sqlite = getSqlite();
  if (thread.sourceId) {
    const bySource = loadGatewayRow(thread.sourceId);
    if (bySource) return bySource;
  }
  if (thread.runtimeId) {
    const rows = sqlite
      .query<GatewayLookupId, [string]>(
        `SELECT id, chat_id, backend, execution_host, runtime_session_id, status, last_activity_at, updated_at
         FROM gateway_sessions
         WHERE runtime_session_id = ?
         LIMIT 20`,
      )
      .all(thread.runtimeId);
    const matched = pickBestGateway(rows, thread.backend, thread.host ?? null);
    if (matched) return loadGatewayRow(matched.id);
  }
  return null;
}

function findThreadForGateway(row: GatewaySessionRow): ChatThread | null {
  const chats = new ChatStore(getSqlite());
  const bySource = chats.bySource(row.id);
  if (bySource) return bySource;
  if (!row.runtime_session_id) return null;
  const sqlite = getSqlite();
  const candidates = sqlite
    .query<{ id: string; backend: string | null; host: string | null }, [string]>(
      `SELECT id, json_extract(data, '$.backend') AS backend, json_extract(data, '$.host') AS host
       FROM chat_threads
       WHERE json_valid(data) AND json_extract(data, '$.runtimeId') = ?
       ORDER BY updated_at DESC
       LIMIT 10`,
    )
    .all(row.runtime_session_id);
  const match = candidates.find(
    (entry) =>
      backendMatches(entry.backend, row.backend) &&
      (entry.host ?? null) === (row.execution_host ?? null),
  );
  return match ? chats.get(match.id) : null;
}

function findThreadByRuntimeId(runtimeId: string, backend?: string): ChatThread | null {
  const sqlite = getSqlite();
  const chats = new ChatStore(sqlite);
  const candidates = sqlite
    .query<{ id: string; backend: string | null }, [string]>(
      `SELECT id, json_extract(data, '$.backend') AS backend
       FROM chat_threads
       WHERE json_valid(data) AND json_extract(data, '$.runtimeId') = ?
       ORDER BY updated_at DESC
       LIMIT 10`,
    )
    .all(runtimeId);
  const matched = backend
    ? candidates.find((entry) => backendMatches(entry.backend, backend))
    : candidates[0];
  return matched ? chats.get(matched.id) : null;
}

export function resolveSessionRef(
  identifier: string,
  opts: { backend?: string } = {},
): ResolvedSession | null {
  const sqlite = getSqlite();
  const chats = new ChatStore(sqlite);

  const directThread = chats.get(identifier);
  if (directThread) {
    const gateway = findGatewayForThread(directThread);
    return {
      thread: directThread,
      gateway,
      canonicalId: directThread.id,
      chatId: directThread.id,
      liveId: gateway?.id ?? directThread.sourceId ?? null,
      nativeId: directThread.runtimeId ?? gateway?.runtime_session_id ?? null,
      backend: directThread.backend,
    };
  }

  const directGateway = loadGatewayRow(identifier);
  if (directGateway) {
    const thread = findThreadForGateway(directGateway);
    return {
      thread,
      gateway: directGateway,
      canonicalId: thread?.id ?? directGateway.id,
      chatId: thread?.id ?? null,
      liveId: directGateway.id,
      nativeId: directGateway.runtime_session_id ?? thread?.runtimeId ?? null,
      backend: thread?.backend ?? directGateway.backend,
    };
  }

  const nativeRows = sqlite
    .query<GatewayLookupId, [string]>(
      `SELECT id, chat_id, backend, execution_host, runtime_session_id, status, last_activity_at, updated_at
       FROM gateway_sessions
       WHERE runtime_session_id = ?
       LIMIT 20`,
    )
    .all(identifier);
  const picked = pickBestGateway(nativeRows, opts.backend);
  if (picked) {
    const gateway = loadGatewayRow(picked.id);
    if (gateway) {
      const thread = findThreadForGateway(gateway);
      return {
        thread,
        gateway,
        canonicalId: thread?.id ?? gateway.id,
        chatId: thread?.id ?? null,
        liveId: gateway.id,
        nativeId: gateway.runtime_session_id ?? identifier,
        backend: thread?.backend ?? gateway.backend,
      };
    }
  }

  const threadByNative = findThreadByRuntimeId(identifier, opts.backend);
  if (threadByNative) {
    const gateway = findGatewayForThread(threadByNative);
    return {
      thread: threadByNative,
      gateway,
      canonicalId: threadByNative.id,
      chatId: threadByNative.id,
      liveId: gateway?.id ?? threadByNative.sourceId ?? null,
      nativeId: threadByNative.runtimeId ?? identifier,
      backend: threadByNative.backend,
    };
  }

  return null;
}

function messageBlocks(message: ChatMessage): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const item of message.activity ?? []) {
    if (item.type === "thinking") {
      blocks.push({ type: "thinking", text: item.text });
    } else if (item.type === "tool") {
      blocks.push({
        type: "tool_use",
        name: item.name,
        input: item.input,
        id: item.id,
        ...(item.result !== undefined ? { result: item.result } : {}),
        ...(item.isError ? { isError: true } : {}),
      });
    } else if (item.type === "status") {
      blocks.push({ type: "text", text: item.text });
    }
  }
  if (message.content) blocks.push({ type: "text", text: message.content });
  if (!blocks.length && message.turn?.error)
    blocks.push({ type: "text", text: message.turn.error });
  return blocks;
}

export function chatThreadTranscript(
  thread: ChatThread,
  opts: { offset: number; limit: number; q?: string | undefined },
): TranscriptPage {
  const turns: TranscriptTurn[] = thread.messages.map((message, index) => ({
    index,
    role: message.role,
    time: Number.isFinite(message.timestamp) ? new Date(message.timestamp).toISOString() : null,
    blocks: messageBlocks(message),
  }));
  const query = opts.q?.trim().toLowerCase();
  const matches = query
    ? turns
        .filter((turn) =>
          turn.blocks.some((block) =>
            ("text" in block ? block.text : `${block.name} ${block.input} ${block.result ?? ""}`)
              .toLowerCase()
              .includes(query),
          ),
        )
        .map((turn) => turn.index)
    : [];
  const offset = Math.max(0, opts.offset);
  const limit = Math.max(1, opts.limit);
  return {
    total: turns.length,
    offset,
    matches,
    turns: turns.slice(offset, offset + limit),
  };
}

export function sessionPermission(sessionId: string): { rank: number; mode: string } {
  const ref = resolveSessionRef(sessionId);
  const mode = ref?.thread?.config.permissionMode ?? ref?.gateway?.permission_mode ?? "default";
  return { rank: permissionModeRank(mode), mode };
}
