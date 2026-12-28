import { shortId, ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import { TASK_STATUS_TRANSITIONS, type TaskStatus } from "@orcai/core/types";
import { getDb, getSqlite } from "@orcai/db/client";
import { comments, tasks } from "@orcai/db/schema";
import { withTaskAudit } from "@orcai/db/task-audit";
import { and, eq } from "drizzle-orm";
import { notifyReview } from "./notifications.js";

const logger = createLogger("task-service:transitions");

export type TransitionOpts = {
  taskId: string;
  status: TaskStatus;
  expectedStatus?: TaskStatus | undefined;
  comment?: string | undefined;
  author?: string | undefined;
  claimedBy?: string | undefined;
  /**
   * "flow" marks a transition the flow engine is making itself. Anything else is
   * treated as coming from outside the graph, and the running flow is told about
   * it so a human (or a stray agent) can override a run in progress.
   */
  source?: "flow" | "external" | undefined;
  /**
   * Send the human review notification. The flow engine sets this only for a
   * `human` gate node; agent reviewer nodes also move a task to `review` and
   * must not page anyone.
   */
  notifyHuman?: boolean | undefined;
};

export type TransitionResult = {
  ok: boolean;
  error?: string | undefined;
  task?: typeof tasks.$inferSelect | undefined;
};

function hasRunningFlow(taskId: string): boolean {
  const row = getSqlite()
    .query("SELECT 1 AS present FROM flow_runs WHERE task_id = ? AND status = 'running' LIMIT 1")
    .get(taskId) as { present: number } | null;
  return row !== null;
}

export async function addTaskComment(
  taskId: string,
  content: string,
  author = "agent",
): Promise<string> {
  return writeTaskComment(taskId, content, author);
}

export function writeTaskComment(taskId: string, content: string, author = "agent"): string {
  const db = getDb();
  const id = ulid();
  db.insert(comments)
    .values({
      id,
      resource_type: "task",
      resource_id: taskId,
      content,
      author,
      created_at: new Date(),
    })
    .run();
  return id;
}

// A flow checkpoint must commit its task writes and ledger together. Queue
// external effects until the caller has successfully committed the transaction.
export function writeFlowTaskStatus(
  opts: TransitionOpts & { source: "flow" },
  afterCommit: Array<() => void>,
): TransitionResult {
  return persistTaskTransition(opts, afterCommit);
}

function persistTaskTransition(
  opts: TransitionOpts,
  afterCommit: Array<() => void>,
  routeStatus?: () => boolean,
): TransitionResult {
  const db = getDb();
  const task = db.select().from(tasks).where(eq(tasks.id, opts.taskId)).get();
  if (!task) return { ok: false, error: `Task not found: ${opts.taskId}` };
  if (opts.expectedStatus !== undefined && task.status !== opts.expectedStatus)
    return {
      ok: false,
      error: "Task status changed while reconciling; retry with the latest task",
    };

  const currentStatus = task.status as TaskStatus;
  const allowed = TASK_STATUS_TRANSITIONS[currentStatus];
  if (!allowed?.includes(opts.status)) {
    return {
      ok: false,
      error: `Cannot transition from ${currentStatus} to ${opts.status}`,
    };
  }

  // A human can use "done" to answer a gate before verification. Only the
  // graph's resulting status may release dependencies or retire worktrees.
  if (routeStatus?.()) {
    if (opts.comment) writeTaskComment(opts.taskId, opts.comment, opts.author ?? "human");
    return { ok: true };
  }

  if (opts.status === "doing") {
    const sqlite = getSqlite();
    const blockers = sqlite
      .query(
        `SELECT t.id, t.title FROM task_links tl JOIN tasks t ON t.id = tl.from_task_id
         WHERE tl.to_task_id = ? AND tl.link_type = 'blocks' AND t.status NOT IN ('done', 'cancelled')
         UNION
         SELECT t.id, t.title FROM task_links tl JOIN tasks t ON t.id = tl.to_task_id
         WHERE tl.from_task_id = ? AND tl.link_type = 'blocked_by' AND t.status NOT IN ('done', 'cancelled')`,
      )
      .all(opts.taskId, opts.taskId) as { id: string; title: string }[];
    if (blockers.length > 0) {
      const names = blockers.map((b) => `[${shortId(b.id)}] ${b.title}`).join(", ");
      return { ok: false, error: `Cannot start: blocked by ${names}` };
    }
  }

  const now = new Date();
  const updates: Record<string, unknown> = {
    status: opts.status,
    updated_at: now,
  };

  if ((opts.status === "doing" || opts.status === "queued") && opts.claimedBy) {
    updates.claimed_by = opts.claimedBy;
  }
  if (opts.status === "todo" && (currentStatus === "doing" || currentStatus === "queued")) {
    updates.claimed_by = null;
  }
  if (opts.status === "paused" || opts.status === "blocked") {
    updates.claimed_by = null;
  }

  const changed = withTaskAudit(
    getSqlite(),
    [opts.taskId],
    () =>
      db
        .update(tasks)
        .set(updates)
        .where(
          and(
            eq(tasks.id, opts.taskId),
            opts.expectedStatus === undefined ? undefined : eq(tasks.status, opts.expectedStatus),
          ),
        )
        .returning({ id: tasks.id })
        .get(),
    { actor: opts.author },
  );
  if (!changed)
    return {
      ok: false,
      error: "Task status changed while reconciling; retry with the latest task",
    };

  if (opts.comment) {
    writeTaskComment(opts.taskId, opts.comment, opts.author ?? "agent");
  }

  const shouldNotifyReview = opts.source !== "flow" || opts.notifyHuman === true;
  if (opts.status === "review" && shouldNotifyReview && task.required_review) {
    afterCommit.push(() => {
      notifyReview(opts.taskId, task.title).catch((err) => {
        logger.warn("Review notification failed", { err });
      });
    });
  }

  if (["done", "cancelled"].includes(opts.status)) {
    const sqlite = getSqlite();
    const dependents = sqlite
      .query(
        `SELECT DISTINCT dependent_id AS id FROM (
         SELECT tl.to_task_id AS dependent_id FROM task_links tl WHERE tl.from_task_id = ? AND tl.link_type = 'blocks'
         UNION SELECT tl.from_task_id AS dependent_id FROM task_links tl WHERE tl.to_task_id = ? AND tl.link_type = 'blocked_by'
       )`,
      )
      .all(opts.taskId, opts.taskId) as { id: string }[];
    for (const dep of dependents) {
      const remaining = sqlite
        .query(
          `SELECT 1 FROM (
            SELECT tl.from_task_id AS blocker_id FROM task_links tl WHERE tl.to_task_id = ? AND tl.link_type = 'blocks'
            UNION
            SELECT tl.to_task_id AS blocker_id FROM task_links tl WHERE tl.from_task_id = ? AND tl.link_type = 'blocked_by'
          ) b JOIN tasks t ON t.id = b.blocker_id WHERE t.status NOT IN ('done','cancelled') LIMIT 1`,
        )
        .get(dep.id, dep.id);
      if (!remaining) {
        const depTask = sqlite.query("SELECT status FROM tasks WHERE id = ?").get(dep.id) as {
          status: string;
        } | null;
        if (depTask?.status === "blocked") {
          withTaskAudit(sqlite, [dep.id], () => {
            sqlite
              .query("UPDATE tasks SET status = 'todo', updated_at = unixepoch() WHERE id = ?")
              .run(dep.id);
          });
        }
      }
    }
    const parentLink = sqlite
      .query(
        "SELECT tl.to_task_id FROM task_links tl WHERE tl.from_task_id = ? AND tl.link_type = 'subtask_of' LIMIT 1",
      )
      .get(opts.taskId) as { to_task_id: string } | null;
    if (parentLink) {
      const stats = sqlite
        .query(
          `SELECT COUNT(*) as total, SUM(CASE WHEN t.status IN ('done','cancelled') THEN 1 ELSE 0 END) as done
         FROM task_links tl JOIN tasks t ON t.id = tl.from_task_id WHERE tl.to_task_id = ? AND tl.link_type = 'subtask_of'`,
        )
        .get(parentLink.to_task_id) as { total: number; done: number } | null;
      if (stats && stats.total > 0) {
        const progress = Math.round((stats.done / stats.total) * 100);
        sqlite
          .query("UPDATE tasks SET progress = ?, updated_at = unixepoch() WHERE id = ?")
          .run(progress, parentLink.to_task_id);
        if (stats.done === stats.total) {
          const parent = sqlite
            .query("SELECT status FROM tasks WHERE id = ?")
            .get(parentLink.to_task_id) as { status: string } | null;
          if (parent && !["done", "cancelled", "review"].includes(parent.status)) {
            withTaskAudit(sqlite, [parentLink.to_task_id], () => {
              sqlite
                .query(
                  "UPDATE tasks SET status = 'review', claimed_by = NULL, updated_at = unixepoch() WHERE id = ?",
                )
                .run(parentLink.to_task_id);
            });
            writeTaskComment(
              parentLink.to_task_id,
              "All subtasks complete - auto-promoted to review",
              "system",
            );
          }
        }
      }
    }
  }

  // Legacy review-round accounting, for tasks no flow owns. When a flow is
  // running, its own graph limits govern the loop — two independent counters
  // pausing the same task would fight each other.
  if (opts.status === "changes_requested" && !hasRunningFlow(opts.taskId)) {
    const sqlite = getSqlite();
    const maxRounds = task.max_review_rounds ?? 3;
    const session = sqlite
      .query(
        "SELECT id, review_rounds FROM gateway_sessions WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(opts.taskId) as { id: string; review_rounds: number } | null;
    if (session && maxRounds > 0) {
      const newRounds = session.review_rounds + 1;
      sqlite
        .query("UPDATE gateway_sessions SET review_rounds = ? WHERE id = ?")
        .run(newRounds, session.id);
      if (newRounds >= maxRounds) {
        withTaskAudit(sqlite, [opts.taskId], () => {
          db.update(tasks)
            .set({ status: "paused", claimed_by: null, updated_at: now })
            .where(eq(tasks.id, opts.taskId))
            .run();
        });
        writeTaskComment(
          opts.taskId,
          `Task exceeded max review rounds (${maxRounds}). Paused for manual attention.`,
          "system",
        );
      }
    }
  }

  afterCommit.push(() => scheduleFollowup(opts));
  return { ok: true };
}

export async function updateTaskStatus(opts: TransitionOpts): Promise<TransitionResult> {
  let result: TransitionResult;
  if (
    opts.source !== "flow" &&
    ["done", "cancelled", "changes_requested", "blocked", "paused"].includes(opts.status)
  ) {
    // A failed gate or cancellation must leave the human's task update unapplied.
    const { onTaskStatusChangedExternally } = await import("@orcai/runner/flow-runner");
    result = await onTaskStatusChangedExternally(
      opts.taskId,
      opts.status,
      opts.author,
      (effects, routeStatus) => persistTaskTransition(opts, effects, routeStatus),
    );
  } else {
    const afterCommit: Array<() => void> = [];
    result = persistTaskTransition(opts, afterCommit);
    if (result.ok) for (const effect of afterCommit) effect();
  }
  if (!result.ok) return result;
  const db = getDb();
  const updated = await db.query.tasks.findFirst({
    where: eq(tasks.id, opts.taskId),
  });
  return { ok: true, task: updated ?? undefined };
}

function scheduleFollowup(opts: TransitionOpts): void {
  if (["done", "cancelled"].includes(opts.status))
    import("@orcai/runner/flow-runner")
      .then((m) => m.retireFlowWorktrees(opts.taskId))
      .catch((err) => logger.warn("flow worktree cleanup failed", { err }));
  if (["done", "cancelled", "changes_requested"].includes(opts.status)) {
    import("@orcai/runner/flow-pickup")
      .then((m) => m.triggerTaskCheck())
      .catch((err) => logger.warn("triggerTaskCheck failed", { err }));
  }
}
