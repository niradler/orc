import { createRoute, z } from "@hono/zod-openapi";
import { changes } from "@orcai/core/changes";
import { ChatQuestionSchema } from "@orcai/core/chat";
import { ChatUiActionReportSchema } from "@orcai/core/chat-ui";
import { ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import {
  SessionLineageSchema,
  SessionMessageCreateSchema,
  SessionMessageMoveSchema,
  SessionMessageResultSchema,
  SessionMessageSchema,
  type SessionMessageSender,
  SessionSpawnSchema,
  type SessionStatus,
  SessionStatusSchema,
  SessionSubagentsSchema,
  SessionWaitManySchema,
  SessionWaitSchema,
} from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { AgentProjectAccess, SessionMessageStore } from "@orcai/db/session-messages";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";
import {
  deliverSessionMessageNow,
  sendToSession,
  sessionLineage,
  sessionSubagents,
} from "../sessions/control.js";
import { nativeLaunchFamily, resolveSessionRef } from "../sessions/resolve.js";
import { chatControl } from "../sessions/turns.js";
import { reportUiAction } from "../sessions/ui-actions.js";
import { chatStatus, spawnChat, stopSession } from "./chat.js";

const app = createRouter();
app.use("/session-messages/*", bodyLimit({ maxSize: 20000 }));
app.use("/session-messages", bodyLimit({ maxSize: 20000 }));
app.use("/sessions/live/:id/ui-actions", bodyLimit({ maxSize: 512_000 }));

const params = z.object({ id: z.string().min(1).max(200) });
const message = {
  200: {
    description: "Session message",
    content: { "application/json": { schema: SessionMessageSchema } },
  },
  404: { description: "Session or message not found" },
  409: { description: "Message is no longer queued, or a safety limit was reached" },
};

function store(): SessionMessageStore {
  return new SessionMessageStore(getSqlite());
}

function caller(identifier: string | undefined): SessionMessageSender {
  return identifier
    ? store().resolveSender(identifier, "session")
    : { kind: "human", label: "human relay (ORC web)" };
}

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/messages",
    tags: ["Sessions"],
    summary: "Queued and recently delivered messages for a live or idle session",
    request: { params },
    responses: {
      200: {
        description: "Session message inbox",
        content: {
          "application/json": {
            schema: z.object({ messages: z.array(SessionMessageSchema) }),
          },
        },
      },
      404: { description: "Session not found" },
    },
  }),
  (c) => {
    const mails = store();
    const target = mails.target(c.req.valid("param").id);
    return c.json({ messages: mails.list(target.id) }, 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/{id}/messages",
    tags: ["Sessions"],
    summary: "Send a message to a live or idle session (steers by default, queues as fallback)",
    request: {
      params,
      body: {
        content: {
          "application/json": {
            schema: SessionMessageCreateSchema.omit({ session_id: true }),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Queued message and its target",
        content: { "application/json": { schema: SessionMessageResultSchema } },
      },
      404: { description: "Session not found" },
      403: { description: "Only an ancestor session can steer or interrupt" },
      409: { description: "A safety limit was reached" },
    },
  }),
  async (c) =>
    c.json(
      await sendToSession(
        { ...c.req.valid("json"), session_id: c.req.valid("param").id },
        caller(c.req.header("X-ORC-Session")),
      ),
      200,
    ),
);

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/{id}/ui-actions",
    tags: ["Sessions"],
    summary: "Report the result of a pressed chat button to the chat that offered it",
    request: {
      params,
      body: { content: { "application/json": { schema: ChatUiActionReportSchema } } },
    },
    responses: {
      200: {
        description: "Recorded event and its target; a repeated press_id returns the first one",
        content: { "application/json": { schema: SessionMessageResultSchema } },
      },
      403: { description: "Agent sessions cannot report button presses" },
      404: { description: "Chat not found" },
      409: { description: "The press_id was already used for a different result" },
    },
  }),
  async (c) => {
    if (c.req.header("X-ORC-Session"))
      throw new ForbiddenError("Only the web chat can report a button press");
    return c.json(await reportUiAction(c.req.valid("param").id, c.req.valid("json")), 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/session-messages",
    tags: ["Sessions"],
    summary:
      "Send a message from an agent session (steers by default, queues as fallback); pass X-ORC-Session for sender identity",
    request: {
      body: { content: { "application/json": { schema: SessionMessageCreateSchema } } },
    },
    responses: {
      200: {
        description: "Queued message and its target",
        content: { "application/json": { schema: SessionMessageResultSchema } },
      },
      404: { description: "Session not found" },
      403: { description: "Only an ancestor session can steer or interrupt" },
      409: { description: "A safety limit was reached" },
    },
  }),
  async (c) =>
    c.json(await sendToSession(c.req.valid("json"), caller(c.req.header("X-ORC-Session"))), 200),
);

app.openapi(
  createRoute({
    method: "post",
    path: "/session-messages/{id}/cancel",
    tags: ["Sessions"],
    summary: "Cancel a queued session message",
    request: { params },
    responses: message,
  }),
  (c) => {
    const cancelled = store().cancel(c.req.valid("param").id);
    changes.publish("session-messages", "sessions");
    return c.json(cancelled, 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/session-messages/{id}/move",
    tags: ["Sessions"],
    summary: "Reorder a queued session message",
    request: {
      params,
      body: { content: { "application/json": { schema: SessionMessageMoveSchema } } },
    },
    responses: message,
  }),
  (c) => {
    const moved = store().move(c.req.valid("param").id, c.req.valid("json").direction);
    changes.publish("session-messages", "sessions");
    return c.json(moved, 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/session-messages/{id}/deliver",
    tags: ["Sessions"],
    summary: "Steer a queued session message into the active turn now",
    request: { params },
    responses: message,
  }),
  async (c) => c.json(await deliverSessionMessageNow(c.req.valid("param").id), 200),
);

function callerSession(identifier: string | undefined): string {
  if (!identifier)
    throw new ValidationError("Pass X-ORC-Session with the calling session id to start sessions");
  const sender = store().resolveSender(identifier, "session");
  return new ChatStore(getSqlite()).get(identifier)
    ? identifier
    : (sender.session_id ?? identifier);
}

const status = {
  200: {
    description: "Session status",
    content: { "application/json": { schema: SessionStatusSchema } },
  },
  404: { description: "Session not found" },
};

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/spawn",
    tags: ["Sessions"],
    summary: "Start a headless child chat session for the calling session (X-ORC-Session)",
    request: { body: { content: { "application/json": { schema: SessionSpawnSchema } } } },
    responses: {
      ...status,
      400: { description: "Missing caller identity or invalid workspace" },
      409: { description: "Spawn limit reached or all chat workers are busy" },
    },
  }),
  async (c) => {
    const thread = await spawnChat(
      callerSession(c.req.header("X-ORC-Session")),
      c.req.valid("json"),
    );
    changes.publish("sessions");
    return c.json(chatStatus(thread.id), 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/status",
    tags: ["Sessions"],
    summary: "Status, last reply, queue and lineage of a chat-run session",
    request: { params },
    responses: status,
  }),
  (c) => {
    const id = c.req.valid("param").id;
    const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
    const current = visibleStatus(id, access);
    return c.json(current, 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/question",
    tags: ["Sessions"],
    summary:
      "The question a chat-run session is waiting on; answer it with POST /chat/runs/{run_id}/answer",
    request: { params },
    responses: {
      200: {
        description: "Pending question",
        content: {
          "application/json": {
            schema: z.object({
              session_id: z.string(),
              run_id: z.string(),
              question: ChatQuestionSchema,
            }),
          },
        },
      },
      404: { description: "Session not found or not waiting on a question" },
    },
  }),
  (c) => {
    const id = c.req.valid("param").id;
    const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
    const current = visibleStatus(id, access);
    const pending = chatControl().question?.(current.session_id);
    if (!pending) throw new NotFoundError("Pending question", current.session_id);
    return c.json(
      { session_id: current.session_id, run_id: pending.runId, question: pending.question },
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/children",
    tags: ["Sessions"],
    summary: "Sessions started by this session",
    request: { params },
    responses: {
      200: {
        description: "Child sessions",
        content: {
          "application/json": { schema: z.object({ sessions: z.array(SessionStatusSchema) }) },
        },
      },
    },
  }),
  (c) => {
    const id = c.req.valid("param").id;
    const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
    const resolved = visibleSession(id, access);
    const ids = new Set<string>([id]);
    if (resolved) {
      for (const candidate of [resolved.chatId, resolved.liveId, resolved.nativeId]) {
        if (candidate) ids.add(candidate);
      }
    }
    const children = new ChatStore(getSqlite()).children([...ids]).map((child) => child.id);
    const native = nativeLaunchFamily(resolved?.gateway ?? null, (project) =>
      access.allows(project),
    );
    return c.json(
      {
        sessions: [...new Set([...children, ...native.children])]
          .map((child) => chatStatus(child, undefined, (project) => access.allows(project)))
          .filter((child) => access.allows(child.project_id)),
      },
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/lineage",
    tags: ["Sessions"],
    summary: "The session that started this one and the sessions it started",
    request: { params },
    responses: {
      200: {
        description: "Parent and children",
        content: { "application/json": { schema: SessionLineageSchema } },
      },
    },
  }),
  (c) => {
    const id = c.req.valid("param").id;
    const access = new AgentProjectAccess(getSqlite(), c.req.header("X-ORC-Session"));
    return c.json(
      sessionLineage(id, visibleSession(id, access), (project) => access.allows(project)),
      200,
    );
  },
);

function visibleStatus(id: string, access: AgentProjectAccess) {
  return chatStatus(id, visibleSession(id, access), (project) => access.allows(project));
}

function visibleSession(id: string, access: AgentProjectAccess) {
  const ref = resolveSessionRef(id);
  if (ref?.gateway) access.require(ref.gateway.project_id);
  if (ref?.thread) access.require(ref.thread.projectId ?? null);
  return ref;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/live/{id}/subagents",
    tags: ["Sessions"],
    summary: "The subagents a session ran, each with the tool call that started it",
    request: { params },
    responses: {
      200: {
        description: "Subagents in start order",
        content: { "application/json": { schema: SessionSubagentsSchema } },
      },
    },
  }),
  async (c) => c.json(await sessionSubagents(c.req.valid("param").id), 200),
);

function settled(current: SessionStatus, initial: SessionStatus, until: "idle" | "message") {
  if (current.status !== "running" && current.status !== "queued") return true;
  return until === "message" && current.last_message !== initial.last_message;
}

function waitFor(
  ids: string[],
  until: "idle" | "message",
  mode: "all" | "any",
  timeoutSecs: number,
  signal: AbortSignal,
  callerId: string | undefined,
): Promise<{ sessions: SessionStatus[]; timedOut: boolean }> {
  const access = new AgentProjectAccess(getSqlite(), callerId);
  const read = (id: string) => visibleStatus(id, access);
  const initial = ids.map(read);
  const done = (current: SessionStatus[]) => {
    const flags = current.map((status, index) =>
      settled(status, initial[index] as SessionStatus, until),
    );
    return mode === "all" ? flags.every(Boolean) : flags.some(Boolean);
  };
  if (done(initial)) return Promise.resolve({ sessions: initial, timedOut: false });
  return new Promise((resolve) => {
    let finish = (_timedOut: boolean) => {};
    const unsubscribe = changes.subscribe(({ resources }) => {
      if (
        resources.includes("sessions") ||
        resources.includes("session-messages") ||
        resources.includes("human-requests")
      )
        finish(false);
    });
    const timer = setTimeout(() => finish(true), timeoutSecs * 1000);
    const abort = () => finish(true);
    signal.addEventListener("abort", abort);
    finish = (timedOut) => {
      const current = ids.map(read);
      if (!timedOut && !done(current)) return;
      unsubscribe();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve({ sessions: current, timedOut });
    };
  });
}

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/{id}/wait",
    tags: ["Sessions"],
    summary: "Block until a chat-run session stops running, waits for a human, or replies",
    request: {
      params,
      body: { content: { "application/json": { schema: SessionWaitSchema } } },
    },
    responses: {
      200: {
        description: "Status when the wait ended",
        content: {
          "application/json": {
            schema: SessionStatusSchema.extend({ timed_out: z.boolean() }),
          },
        },
      },
      404: { description: "Session not found" },
    },
  }),
  async (c) => {
    const { until, timeout_s } = c.req.valid("json");
    const result = await waitFor(
      [c.req.valid("param").id],
      until,
      "all",
      timeout_s,
      c.req.raw.signal,
      c.req.header("X-ORC-Session"),
    );
    return c.json({ ...(result.sessions[0] as SessionStatus), timed_out: result.timedOut }, 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/wait",
    tags: ["Sessions"],
    summary: "Block until all (or any) of several chat-run sessions stop running, wait, or reply",
    request: { body: { content: { "application/json": { schema: SessionWaitManySchema } } } },
    responses: {
      200: {
        description: "Statuses when the wait ended",
        content: {
          "application/json": {
            schema: z.object({ sessions: z.array(SessionStatusSchema), timed_out: z.boolean() }),
          },
        },
      },
      404: { description: "Session not found" },
    },
  }),
  async (c) => {
    const { session_ids, until, mode, timeout_s } = c.req.valid("json");
    const result = await waitFor(
      session_ids,
      until,
      mode,
      timeout_s,
      c.req.raw.signal,
      c.req.header("X-ORC-Session"),
    );
    return c.json({ sessions: result.sessions, timed_out: result.timedOut }, 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/live/{id}/stop",
    tags: ["Sessions"],
    summary:
      "Stop a chat-run session's current turn, and by default the sessions it started; sessions stay resumable",
    request: {
      params,
      query: z.object({ cascade: z.enum(["true", "false"]).default("true") }),
    },
    responses: {
      ...status,
      403: { description: "Only an ancestor session can stop it" },
    },
  }),
  (c) => {
    const id = c.req.valid("param").id;
    const sender = caller(c.req.header("X-ORC-Session"));
    return c.json(stopSession(id, c.req.valid("query").cascade === "true", sender), 200);
  },
);

export { app as sessionMessagesRouter };
