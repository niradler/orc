import type { Database } from "bun:sqlite";
import { isProcessAlive } from "@orcai/core/daemon-runtime";
import { ulid } from "@orcai/core/ids";

/**
 * Durable state for MCP Tasks (both the SDK 2025-11-25 task-augmented flavor
 * and the io.modelcontextprotocol/tasks extension). Task IDs survive
 * disconnects and restarts; results stay available for the TTL after the task
 * reaches a terminal status.
 */
export type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";
export type McpTaskFlavor = "v1" | "v2";

export type McpTaskRow = {
  task_id: string;
  flavor: McpTaskFlavor;
  status: McpTaskStatus;
  status_message: string | null;
  ttl_ms: number | null;
  poll_interval_ms: number | null;
  owner: string;
  tool_name: string;
  result: string | null;
  error: string | null;
  input_requests: string | null;
  input_responses: string | null;
  created_at: number;
  updated_at: number;
  terminal_at: number | null;
  executor_pid: number | null;
};

export const MCP_TASK_DEFAULT_TTL_MS = 3_600_000;
export const MCP_TASK_MIN_TTL_MS = 60_000;
export const MCP_TASK_MAX_TTL_MS = 86_400_000;
const RESTARTED = "ORC restarted before this task finished";
const TERMINAL: ReadonlySet<McpTaskStatus> = new Set(["completed", "failed", "cancelled"]);

export function installMcpTasks(sqlite: Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS mcp_tasks (
    task_id TEXT PRIMARY KEY,
    flavor TEXT NOT NULL,
    status TEXT NOT NULL,
    status_message TEXT,
    ttl_ms INTEGER,
    poll_interval_ms INTEGER,
    owner TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    result TEXT,
    error TEXT,
    input_requests TEXT,
    input_responses TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    terminal_at INTEGER,
    executor_pid INTEGER
  );
  CREATE INDEX IF NOT EXISTS mcp_tasks_owner_idx ON mcp_tasks(owner, created_at);
  CREATE INDEX IF NOT EXISTS mcp_tasks_terminal_idx ON mcp_tasks(terminal_at)
    WHERE terminal_at IS NOT NULL;`);
  sqlite
    .transaction(() => {
      if (
        !sqlite
          .query("SELECT 1 FROM pragma_table_info('mcp_tasks') WHERE name='executor_pid'")
          .get()
      ) {
        sqlite.exec("ALTER TABLE mcp_tasks ADD COLUMN executor_pid INTEGER");
      }
    })
    .immediate();
}

export function clampTaskTtl(requested: number | null | undefined): number {
  if (requested === null) return MCP_TASK_MAX_TTL_MS;
  if (requested === undefined) return MCP_TASK_DEFAULT_TTL_MS;
  if (!Number.isFinite(requested)) return MCP_TASK_DEFAULT_TTL_MS;
  return Math.min(MCP_TASK_MAX_TTL_MS, Math.max(MCP_TASK_MIN_TTL_MS, Math.floor(requested)));
}

export class McpTaskStore {
  constructor(readonly sqlite: Database) {}

  create(input: {
    flavor: McpTaskFlavor;
    owner: string;
    toolName: string;
    ttlMs?: number | null | undefined;
    pollIntervalMs?: number | undefined;
    executorPid?: number;
  }): McpTaskRow {
    this.prune();
    const now = Date.now();
    const row: McpTaskRow = {
      task_id: ulid(),
      flavor: input.flavor,
      status: "working",
      status_message: null,
      ttl_ms: clampTaskTtl(input.ttlMs),
      poll_interval_ms: input.pollIntervalMs ?? 1000,
      owner: input.owner,
      tool_name: input.toolName,
      result: null,
      error: null,
      input_requests: null,
      input_responses: null,
      created_at: now,
      updated_at: now,
      terminal_at: null,
      executor_pid: input.executorPid ?? null,
    };
    this.sqlite
      .query(
        `INSERT INTO mcp_tasks(task_id,flavor,status,status_message,ttl_ms,poll_interval_ms,owner,tool_name,result,error,input_requests,input_responses,created_at,updated_at,terminal_at,executor_pid)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.task_id,
        row.flavor,
        row.status,
        row.status_message,
        row.ttl_ms,
        row.poll_interval_ms,
        row.owner,
        row.tool_name,
        row.result,
        row.error,
        row.input_requests,
        row.input_responses,
        row.created_at,
        row.updated_at,
        row.terminal_at,
        row.executor_pid,
      );
    return row;
  }

  /** Expired terminal tasks are removed before lookup so IDs stop resolving. */
  get(taskId: string, owner: string): McpTaskRow | null {
    this.prune();
    const query = this.sqlite.query<McpTaskRow, [string, string]>(
      "SELECT * FROM mcp_tasks WHERE task_id=? AND owner=?",
    );
    const row = query.get(taskId, owner);
    // A sibling stdio server can exit after this connection initialized.
    if (
      row &&
      row.terminal_at === null &&
      row.executor_pid !== null &&
      row.executor_pid !== process.pid &&
      !isProcessAlive(row.executor_pid)
    ) {
      this.fail(taskId, { code: -32603, message: RESTARTED });
      return query.get(taskId, owner) ?? null;
    }
    return row ?? null;
  }

  /** Narrow read for the executor. Avoid pruning history or loading result payloads on each tick. */
  control(taskId: string) {
    return this.sqlite
      .query<Pick<McpTaskRow, "status" | "input_responses">, [string]>(
        "SELECT status,input_responses FROM mcp_tasks WHERE task_id=?",
      )
      .get(taskId);
  }

  private transition(
    taskId: string,
    status: McpTaskStatus,
    fields: {
      status_message?: string | null;
      result?: string | null;
      error?: string | null;
      input_requests?: string | null;
    } = {},
  ): number {
    const now = Date.now();
    const terminal = TERMINAL.has(status);
    return this.sqlite
      .query(
        `UPDATE mcp_tasks SET status=?, status_message=COALESCE(?,status_message),
         result=COALESCE(?,result), error=COALESCE(?,error), input_requests=COALESCE(?,input_requests),
         updated_at=?, terminal_at=CASE WHEN ? THEN ? ELSE terminal_at END
         WHERE task_id=? AND terminal_at IS NULL`,
      )
      .run(
        status,
        fields.status_message ?? null,
        fields.result ?? null,
        fields.error ?? null,
        fields.input_requests ?? null,
        now,
        terminal ? 1 : 0,
        now,
        taskId,
      ).changes;
  }

  complete(taskId: string, result: unknown): void {
    this.transition(taskId, "completed", { result: JSON.stringify(result) });
  }

  fail(taskId: string, error: { code: number; message: string; data?: unknown }): void {
    this.transition(taskId, "failed", {
      error: JSON.stringify(error),
      status_message: error.message,
    });
  }

  cancel(taskId: string): boolean {
    return this.transition(taskId, "cancelled", { status_message: "Cancelled by client" }) > 0;
  }

  setInputRequests(taskId: string, requests: Record<string, unknown> | null): void {
    const now = Date.now();
    this.sqlite
      .query(
        "UPDATE mcp_tasks SET status='input_required', input_requests=?, input_responses=NULL, updated_at=? WHERE task_id=? AND terminal_at IS NULL",
      )
      .run(requests === null ? null : JSON.stringify(requests), now, taskId);
  }

  applyInputResponses(
    taskId: string,
    responses: Record<string, unknown>,
  ): Record<string, unknown> | null {
    return this.sqlite
      .transaction(() => {
        const row = this.sqlite
          .query<Pick<McpTaskRow, "input_requests" | "input_responses">, [string]>(
            "SELECT input_requests,input_responses FROM mcp_tasks WHERE task_id=? AND status='input_required' AND terminal_at IS NULL",
          )
          .get(taskId);
        if (!row) return null;
        const requests = JSON.parse(row.input_requests ?? "{}") as Record<string, unknown>;
        const merged = JSON.parse(row.input_responses ?? "{}") as Record<string, unknown>;
        for (const [key, answer] of Object.entries(responses)) {
          if (Object.hasOwn(requests, key) && !Object.hasOwn(merged, key)) merged[key] = answer;
        }
        if (Object.keys(merged).length === 0) return null;
        this.sqlite
          .query("UPDATE mcp_tasks SET input_responses=?, updated_at=? WHERE task_id=?")
          .run(JSON.stringify(merged), Date.now(), taskId);
        if (Object.keys(requests).every((key) => Object.hasOwn(merged, key)))
          this.resumeWorking(taskId);
        return merged;
      })
      .immediate();
  }

  resumeWorking(taskId: string): void {
    const now = Date.now();
    this.sqlite
      .query(
        "UPDATE mcp_tasks SET status='working', input_requests=NULL, updated_at=? WHERE task_id=? AND terminal_at IS NULL",
      )
      .run(now, taskId);
  }

  list(owner: string, cursor?: string): { tasks: McpTaskRow[]; nextCursor?: string | undefined } {
    this.prune();
    if (cursor !== undefined && !/^\d+$/.test(cursor)) {
      throw new Error(`Invalid cursor: ${cursor}`);
    }
    const offset = cursor !== undefined ? Number(cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`Invalid cursor: ${cursor}`);
    const pageSize = 50;
    const tasks = this.sqlite
      .query<McpTaskRow, [string, number, number]>(
        "SELECT * FROM mcp_tasks WHERE owner=? ORDER BY created_at, task_id LIMIT ? OFFSET ?",
      )
      .all(owner, pageSize + 1, offset);
    const hasMore = tasks.length > pageSize;
    return {
      tasks: tasks.slice(0, pageSize),
      nextCursor: hasMore ? String(offset + pageSize) : undefined,
    };
  }

  prune(): number {
    const now = Date.now();
    return this.sqlite
      .query(
        "DELETE FROM mcp_tasks WHERE terminal_at IS NOT NULL AND ttl_ms IS NOT NULL AND terminal_at + ttl_ms < ?",
      )
      .run(now).changes;
  }

  /** Terminal tasks last touched before `cutoffMs` (epoch ms), regardless of their own TTL. */
  pruneTerminalOlderThan(cutoffMs: number): number {
    if (!Number.isFinite(cutoffMs)) return 0;
    return this.sqlite
      .query("DELETE FROM mcp_tasks WHERE terminal_at IS NOT NULL AND terminal_at < ?")
      .run(cutoffMs).changes;
  }

  /**
   * Keeps the newest `maxRows` terminal tasks. TTL expiry alone is unbounded:
   * clients can request a 24h TTL, and a busy install creates rows faster than
   * they age out. Returns how many rows this cap removed.
   */
  pruneTerminal(maxRows: number): number {
    if (!Number.isInteger(maxRows) || maxRows < 1) return 0;
    return this.sqlite
      .query(
        `DELETE FROM mcp_tasks
         WHERE terminal_at IS NOT NULL AND task_id NOT IN (
           SELECT task_id FROM mcp_tasks
           WHERE terminal_at IS NOT NULL
           ORDER BY terminal_at DESC, task_id DESC
           LIMIT ?
         )`,
      )
      .run(maxRows).changes;
  }

  /** The API and multiple stdio servers share one database. A new connection is not a restart. */
  failOrphans(): number {
    const pending = this.sqlite
      .query<{ task_id: string; executor_pid: number | null }, []>(
        "SELECT task_id, executor_pid FROM mcp_tasks WHERE terminal_at IS NULL",
      )
      .all();
    const message = RESTARTED;
    let failed = 0;
    for (const row of pending) {
      if (row.executor_pid !== null && isProcessAlive(row.executor_pid)) continue;
      failed += this.transition(row.task_id, "failed", {
        error: JSON.stringify({ code: -32603, message }),
        status_message: message,
      });
    }
    return failed;
  }
}
