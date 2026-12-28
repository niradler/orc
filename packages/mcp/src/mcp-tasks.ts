import type { Database } from "bun:sqlite";
import {
  CLIENT_CAPABILITIES_META_KEY_V2 as CLIENT_CAPABILITIES_META_KEY,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  hasTaskClientCapabilityV2,
  TASKS_EXTENSION_ID_V2 as TASKS_EXTENSION_ID,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  type CallToolRequest,
  ProtocolError,
  ProtocolErrorCode,
  type Server,
} from "@modelcontextprotocol/server";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import { getSqlite } from "@orcai/db/client";
import { type McpTaskFlavor, type McpTaskRow, McpTaskStore } from "@orcai/db/mcp-tasks";
import { z } from "zod";
import type { ElicitFn } from "./code-mode.js";
import { assertNonSecretElicitSchema, validateElicitResponse } from "./elicit.js";
import type { ToolResult } from "./meta-tools.js";

/**
 * MCP Tasks: durable handles for long-running tool calls. Two wire flavors share
 * one SQLite-backed store:
 *  - v1: the SDK 2025-11-25 task-augmented request (`params.task` → `{task}`,
 *    polled with tasks/get, payload fetched with tasks/result).
 *  - v2: the io.modelcontextprotocol/tasks extension (client opts in via
 *    `_meta` clientCapabilities; server returns `resultType:"task"`, polled with
 *    tasks/get which carries the final result inline, plus tasks/update).
 * The flavor is recorded at creation; tasks/get and tasks/cancel answer in the
 * shape of the task being addressed.
 */
export { TASKS_EXTENSION_ID };

// Cancellation must reach a running execution even when the cancel arrives on a
// different (stateless HTTP) server instance, so controllers live per process.
const logger = createLogger("mcp:tasks");
const running = new Map<string, AbortController>();
const inputWaiters = new Map<string, { key: string; resolve: (response: unknown) => void }>();
const orphansFailedFor = new WeakSet<Database>();

const TaskPreference = z.strictObject({ ttlMs: z.number().int().nonnegative().optional() });
const TaskIdParams = z.object({ taskId: z.string().min(1) });
const ListTasksParams = z.object({ cursor: z.string().optional() }).optional();
const UpdateTaskParams = TaskIdParams.extend({
  inputResponses: z.record(z.string(), z.unknown()).default({}),
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function v1Task(row: McpTaskRow) {
  return {
    taskId: row.task_id,
    status: row.status,
    ttl: row.ttl_ms,
    createdAt: iso(row.created_at),
    lastUpdatedAt: iso(row.updated_at),
    ...(row.poll_interval_ms !== null ? { pollInterval: row.poll_interval_ms } : {}),
    ...(row.status_message !== null ? { statusMessage: row.status_message } : {}),
  };
}

function statusMessage(row: McpTaskRow) {
  if (row.status_message) return row.status_message;
  if (row.status === "input_required") return "Waiting for your answer";
  if (row.status === "working")
    return row.tool_name === "session_wait"
      ? "Waiting for the session"
      : `Running ${row.tool_name}`;
  return undefined;
}

function v2Task(row: McpTaskRow) {
  const base = { ...v2Create(row), resultType: "complete" as const };
  if (row.status === "input_required")
    return { ...base, inputRequests: JSON.parse(row.input_requests ?? "{}") };
  if (row.status === "completed")
    return { ...base, result: { resultType: "complete", ...JSON.parse(row.result ?? "{}") } };
  if (row.status === "failed")
    return { ...base, error: JSON.parse(row.error ?? '{"code":-32603,"message":"Unknown error"}') };
  return base;
}

function v2Create(row: McpTaskRow) {
  const message = statusMessage(row);
  return {
    ...(message ? { statusMessage: message } : {}),
    resultType: "task" as const,
    taskId: row.task_id,
    status: row.status,
    createdAt: iso(row.created_at),
    lastUpdatedAt: iso(row.updated_at),
    ttlMs: row.ttl_ms,
    ...(row.poll_interval_ms !== null ? { pollIntervalMs: row.poll_interval_ms } : {}),
  };
}

export interface McpTasksOptions {
  /** Identity the task is bound to (project-scope key or "global"). */
  owner: string;
  /** Tools the server will run as a task for a v2-opted-in client (server-directed). */
  eligibleTools: ReadonlySet<string>;
  store?: McpTaskStore | undefined;
}

export type TaskRunContext = {
  taskId: string;
  flavor: McpTaskFlavor;
  v2Elicit?: ElicitFn | undefined;
};

function deliverAnswer(taskId: string, responses: Record<string, unknown>) {
  const waiter = inputWaiters.get(taskId);
  if (!waiter || !Object.hasOwn(responses, waiter.key)) return;
  inputWaiters.delete(taskId);
  waiter.resolve(responses[waiter.key]);
}

// HTTP and stdio share SQLite but not promises or AbortControllers. Keep the
// immediate in-process path and observe changes made by other processes.
function observeTask(store: McpTaskStore, taskId: string, controller: AbortController) {
  const timer = setInterval(() => {
    try {
      const state = store.control(taskId);
      if (!state || state.status === "cancelled" || state.status === "failed") {
        clearInterval(timer);
        controller.abort();
      } else if (state.input_responses && inputWaiters.has(taskId)) {
        deliverAnswer(taskId, JSON.parse(state.input_responses));
      }
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "SQLITE_BUSY") return;
      logger.warn("Lost access to task state, aborting execution", { taskId });
      clearInterval(timer);
      controller.abort();
    }
  }, 250);
  timer.unref();
  return timer;
}

function createV2TaskElicit(
  taskId: string,
  store: McpTaskStore,
  taskSignal: AbortSignal,
): ElicitFn {
  return async ({ message, requestedSchema, signal: callSignal }) => {
    assertNonSecretElicitSchema(requestedSchema);
    const signal = callSignal ? AbortSignal.any([taskSignal, callSignal]) : taskSignal;
    if (signal.aborted) return { action: "cancel" };
    const key = ulid();
    store.setInputRequests(taskId, {
      [key]: {
        method: "elicitation/create",
        params: { mode: "form", message, requestedSchema },
      },
    });
    const raw = await new Promise<unknown>((resolve) => {
      const onAbort = () => {
        if (inputWaiters.get(taskId)?.key === key) inputWaiters.delete(taskId);
        resolve({ action: "cancel" });
      };
      inputWaiters.set(taskId, {
        key,
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return validateElicitResponse(raw, requestedSchema);
  };
}

/**
 * Decide whether a tools/call should become a task and, if so, durably create it
 * and start the work in the background. Returns the CreateTaskResult to send
 * immediately, or null to run the call synchronously.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function supportsFormElicitation(elicitation: unknown): boolean {
  if (!isPlainObject(elicitation)) return false;
  return Object.keys(elicitation).length === 0 || isPlainObject(elicitation.form);
}

export function maybeAugmentCallTool(
  request: CallToolRequest,
  run: (signal: AbortSignal, context: TaskRunContext) => Promise<ToolResult>,
  options: McpTasksOptions,
): { task: ReturnType<typeof v1Task> } | ReturnType<typeof v2Create> | null {
  const params = request.params;
  const clientCaps = params._meta?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: unknown }
    | undefined;
  const v2OptIn = hasTaskClientCapabilityV2(params);
  // Pi task_start explicitly requests a handle, including for normally synchronous tools.
  const preference = v2OptIn
    ? TaskPreference.safeParse(params._meta?.["orc.dev/task"]).data
    : undefined;

  const invoked =
    params.name === "tool_invoke" &&
    typeof params.arguments?.name === "string" &&
    !params.arguments.connection
      ? params.arguments.name
      : params.name;
  let flavor: "v1" | "v2";
  let requestedTtl: number | null | undefined;
  if (params.task && !params._meta?.["io.modelcontextprotocol/protocolVersion"]) {
    flavor = "v1";
    requestedTtl = params.task.ttl;
  } else if (v2OptIn && (preference || options.eligibleTools.has(invoked))) {
    flavor = "v2";
    requestedTtl = preference?.ttlMs;
  } else {
    return null;
  }

  // Durable before the handle is sent, so a crash never loses an accepted task.
  const store = options.store ?? new McpTaskStore(getSqlite());
  const row = store.create({
    flavor,
    owner: options.owner,
    toolName: invoked,
    executorPid: process.pid,
    ttlMs: requestedTtl,
  });
  const controller = new AbortController();
  running.set(row.task_id, controller);
  const observer = observeTask(store, row.task_id, controller);
  const v2Elicit =
    flavor === "v2" && supportsFormElicitation(clientCaps?.elicitation)
      ? createV2TaskElicit(row.task_id, store, controller.signal)
      : undefined;
  void (async () => {
    try {
      const result = await run(controller.signal, {
        taskId: row.task_id,
        flavor,
        v2Elicit,
      });
      try {
        if (store.get(row.task_id, options.owner)?.status === "cancelled") return;
        store.complete(row.task_id, result);
      } catch {}
    } catch (err) {
      try {
        store.fail(row.task_id, {
          code: err instanceof ProtocolError ? err.code : ProtocolErrorCode.InternalError,
          message: err instanceof Error ? err.message : "Unknown error",
        });
      } catch {}
    } finally {
      clearInterval(observer);
      inputWaiters.delete(row.task_id);
      running.delete(row.task_id);
    }
  })();

  if (flavor === "v1") return { task: v1Task(row) };
  const result = v2Create(row);
  CreateTaskResultV2Schema.parse(result);
  return result;
}

export function registerMcpTasks(server: Server, options: McpTasksOptions): void {
  const store = options.store ?? new McpTaskStore(getSqlite());
  if (!orphansFailedFor.has(store.sqlite)) {
    orphansFailedFor.add(store.sqlite);
    store.failOrphans();
  }

  function requireTask(taskId: string): McpTaskRow {
    const row = store.get(taskId, options.owner);
    if (!row) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Task not found: ${taskId}`);
    return row;
  }

  server.setRequestHandler("tasks/get", { params: TaskIdParams }, async (params) => {
    const row = requireTask(params.taskId);
    return row.flavor === "v1" ? v1Task(row) : GetTaskResultV2Schema.parse(v2Task(row));
  });

  server.setRequestHandler("tasks/result", { params: TaskIdParams }, async (params) => {
    const row = requireTask(params.taskId);
    if (row.status === "completed") return JSON.parse(row.result ?? "{}");
    if (row.status === "failed") {
      const error = JSON.parse(row.error ?? '{"code":-32603,"message":"Unknown error"}');
      throw new ProtocolError(
        error.code ?? ProtocolErrorCode.InternalError,
        error.message ?? "Task failed",
      );
    }
    if (row.status === "cancelled") {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Task was cancelled: ${row.task_id}`,
      );
    }
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task result not available yet: ${row.task_id}`,
    );
  });

  server.setRequestHandler("tasks/list", { params: ListTasksParams }, async (params) => {
    let listed: ReturnType<McpTaskStore["list"]>;
    try {
      listed = store.list(options.owner, params?.cursor);
    } catch (err) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        err instanceof Error ? err.message : "Invalid cursor",
      );
    }
    return {
      tasks: listed.tasks.map(v1Task),
      ...(listed.nextCursor !== undefined ? { nextCursor: listed.nextCursor } : {}),
    };
  });

  server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async (params) => {
    const row = requireTask(params.taskId);
    const terminal = ["completed", "failed", "cancelled"].includes(row.status);
    if (row.flavor === "v1" && terminal)
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Cannot cancel task in terminal status: ${row.status}`,
      );
    if (!terminal) {
      const cancelled = store.cancel(row.task_id);
      if (cancelled) {
        running.get(row.task_id)?.abort();
      } else if (row.flavor === "v1") {
        const latest = requireTask(row.task_id);
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Cannot cancel task in terminal status: ${latest.status}`,
        );
      }
    }
    const updated = requireTask(row.task_id);
    return row.flavor === "v1" ? v1Task(updated) : { resultType: "complete" as const };
  });

  server.setRequestHandler(
    "tasks/update",
    { params: UpdateTaskParams },
    async (params, { mcpReq }) => {
      const row = requireTask(params.taskId);
      if (row.flavor !== "v2")
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `tasks/update applies to extension tasks: ${row.task_id}`,
        );
      if (row.status === "input_required") {
        const applied = store.applyInputResponses(
          row.task_id,
          mcpReq.inputResponses ?? params.inputResponses,
        );
        if (applied) deliverAnswer(row.task_id, applied);
      }
      return { resultType: "complete" as const };
    },
  );
}
