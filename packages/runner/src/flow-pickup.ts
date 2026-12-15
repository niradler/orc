import { loadConfig } from "@orcai/core/config";
import { ulid } from "@orcai/core/ids";
import { PICKUP_COMMAND } from "@orcai/core/job-actions";
import { createLogger } from "@orcai/core/logger";
import { getDb, getSqlite } from "@orcai/db/client";
import { job_runs, jobs } from "@orcai/db/schema";
import { withSqliteTx } from "@orcai/db/tx";
import { and, eq } from "drizzle-orm";
import { dispatchFlowTarget } from "./factory-jobs.js";
import {
  cleanupStaleFlowSessions,
  drainPendingNodes,
  getActiveFlowRunForTask,
  getActiveWorkerCount,
  startFlowForTask,
} from "./flow-runner.js";
import { OrcTaskProvider } from "./orc-task-provider.js";

const logger = createLogger("runner:flow-pickup");
const provider = new OrcTaskProvider();

export const SYSTEM_JOB_NAME = "orc-flow-pickup";
const PICKUP_DESCRIPTION = "Pick up eligible tasks and dispatch their configured flows";
const LEGACY_COMMAND = "__internal:task-loop-cycle__";

// Absence of a project trigger retains the task's existing graph. A disabled
// project trigger is an explicit pause, never a request to run another graph.
function pickSavedFlow(taskId: string, projectId: string | null, lines: string[]): boolean | null {
  if (!projectId) return null;
  return withSqliteTx(() => {
    const db = getSqlite();
    const job = getDb()
      .select()
      .from(jobs)
      .where(and(eq(jobs.project_id, projectId), eq(jobs.trigger_type, "task")))
      .get();
    if (!job) return null;
    if (!job.enabled || job.action?.type !== "flow") return false;
    const task = db
      .query<
        {
          status: string;
          updated_at: number;
          flow_name: string | null;
          flow_override: string | null;
        },
        [string, string]
      >(
        "SELECT status,updated_at,flow_name,flow_override FROM tasks WHERE id=? AND project_id=? AND status IN ('todo','changes_requested') AND auto_start=1 AND claimed_by IS NULL",
      )
      .get(taskId, projectId);
    if (!task) return false;
    if (task.flow_name || task.flow_override) return null;
    const key = `pickup:${job.id}:${taskId}:${task.status}:${task.updated_at}`;
    if (
      db
        .query("SELECT 1 FROM factory_runs WHERE flow_id=? AND origin=?")
        .get(job.action.flow_id, `start:${key}`)
    )
      return false;
    const prior = db
      .query<{ n: number }, [string, string]>(`SELECT COUNT(*) AS n FROM factory_runs
      WHERE task_id=? AND parent_id IS NULL AND status IN ('completed','halted')
      AND ended_at>COALESCE((SELECT MAX(created_at) FROM comments WHERE resource_type='task' AND resource_id=? AND author='human'),0)`)
      .get(taskId, taskId);
    if ((prior?.n ?? 0) >= loadConfig().agent_loop.max_flow_runs_per_task) {
      lines.push(`[${taskId}] Automatic task flow run budget exhausted`);
      return false;
    }
    const runId = ulid();
    db.query(
      "INSERT INTO job_runs(id,job_id,task_id,status,trigger_by) VALUES(?,?,?,'pending',?)",
    ).run(runId, job.id, taskId, `task:${taskId}`);
    dispatchFlowTarget(job, runId, { key, taskId });
    lines.push(`Started ${job.action.flow_id} for [${taskId}] via Job ${job.id}`);
    return true;
  });
}

/**
 * Kept as a named export for callers and tests that predate flows. Session
 * reaping now also has to tell the owning flow its node died, which is why the
 * implementation lives with the flow runner.
 */
export async function cleanupStaleSessions(): Promise<number> {
  return cleanupStaleFlowSessions();
}

// Scheduled and manual pickup share this selector. Execution and recovery
// continue in the flow supervisor independently of automatic pickup.
async function runCycle(): Promise<string> {
  const config = loadConfig();
  const lines: string[] = [];

  lines.push(`Active workers: ${getActiveWorkerCount()}/${config.agent_loop.max_workers}`);

  // Start flows even at capacity: nodes queue as `pending` and drain as slots
  // free up, so a busy install still records what is waiting and why.
  let started = 0;

  for (const task of await provider.pickWorkTasks()) {
    if (getActiveFlowRunForTask(task.id)) continue;
    // Per-task guard: one task with an unusable flow must not abort the cycle
    // for every other task.
    try {
      const picked = pickSavedFlow(task.id, task.project_id ?? null, lines);
      if (picked !== null) {
        if (picked) started++;
        continue;
      }
      const result = await startFlowForTask(task.id);
      if (result.ok) {
        lines.push(`Started ${result.flowName} for: [${task.id}] ${task.title}`);
        started++;
      } else {
        lines.push(`Could not start flow for [${task.id}]: ${result.error}`);
      }
    } catch (err) {
      logger.error(`Starting a flow for task ${task.id} threw: ${String(err)}`);
      lines.push(`Error starting flow for [${task.id}]: ${String(err)}`);
    }
  }

  // A task a human moved straight to `review` has no run of its own; give it
  // the review-only graph rather than leaving it sitting there.
  for (const task of await provider.pickReviewTasks()) {
    if (getActiveFlowRunForTask(task.id)) continue;
    try {
      const result = await startFlowForTask(task.id, {
        flowName: config.agent_loop.review_flow,
      });
      if (result.ok) {
        lines.push(`Started ${result.flowName} for review: [${task.id}] ${task.title}`);
        started++;
      } else {
        lines.push(`Could not start review flow for [${task.id}]: ${result.error}`);
      }
    } catch (err) {
      logger.error(`Starting a review flow for task ${task.id} threw: ${String(err)}`);
      lines.push(`Error starting review flow for [${task.id}]: ${String(err)}`);
    }
  }

  const spawned = await drainPendingNodes();
  for (const node of spawned) lines.push(`Spawned node ${node}`);

  if (started === 0 && spawned.length === 0) lines.push("No eligible tasks");
  return lines.join("\n");
}

export async function ensureSystemJob(): Promise<string> {
  const cron = `*/${loadConfig().agent_loop.poll_interval_minutes} * * * *`;
  return withSqliteTx(() => {
    const db = getSqlite();
    const previous = db
      .query<{ id: string; cron_expr: string | null; managed: string | null }, [string, string]>(`
      SELECT j.id,j.cron_expr,p.managed FROM jobs j LEFT JOIN factory_pickup_settings p ON p.job_id=j.id
      WHERE j.command IN (?,?) AND j.project_id IS NULL ORDER BY j.rowid LIMIT 1`)
      .get(PICKUP_COMMAND, LEGACY_COMMAND);
    const id = previous?.id ?? ulid();
    const name = db.query("SELECT 1 FROM jobs WHERE name=? AND id<>?").get(SYSTEM_JOB_NAME, id)
      ? `${SYSTEM_JOB_NAME}-${id}`
      : SYSTEM_JOB_NAME;
    if (previous) {
      // Never overwrite a user-edited schedule with the configured default.
      const scheduled =
        previous.managed === previous.cron_expr ? cron : (previous.cron_expr ?? cron);
      db.query("UPDATE jobs SET name=?,command=?,description=?,cron_expr=? WHERE id=?").run(
        name,
        PICKUP_COMMAND,
        PICKUP_DESCRIPTION,
        scheduled,
        id,
      );
    } else {
      db.query(
        "INSERT INTO jobs(id,name,description,command,trigger_type,cron_expr,timeout_secs,enabled) VALUES(?,?,?,?,'cron',?,120,1)",
      ).run(id, name, PICKUP_DESCRIPTION, PICKUP_COMMAND, cron);
    }
    db.query(
      "INSERT INTO factory_pickup_settings(job_id,managed) VALUES(?,?) ON CONFLICT(job_id) DO UPDATE SET managed=excluded.managed",
    ).run(id, cron);
    return id;
  });
}

let cycleRunning = false;
let rerunRequested = false;
/** Follow-up cycles per call, so triggers raised by the cycle itself cannot spin the loop. */
const MAX_FOLLOW_UP_CYCLES = 2;

export async function recordedCycle(manualRunId?: string): Promise<void> {
  if (cycleRunning) {
    if (manualRunId) throw new Error("Flow pickup is already running");
    // A task changed mid-cycle: run again afterwards instead of waiting for the next poll.
    rerunRequested = true;
    logger.debug("Cycle already running - another will follow it");
    return;
  }
  cycleRunning = true;
  try {
    for (let cycle = 0; cycle <= MAX_FOLLOW_UP_CYCLES; cycle++) {
      rerunRequested = false;
      await runRecordedCycle(cycle === 0 ? manualRunId : undefined);
      if (!rerunRequested) break;
    }
  } finally {
    cycleRunning = false;
  }
}

async function runRecordedCycle(manualRunId?: string): Promise<void> {
  const db = getDb();
  const job = await db.query.jobs.findFirst({
    where: eq(jobs.command, PICKUP_COMMAND),
  });
  if (!job?.enabled || !loadConfig().agent_loop.enabled) {
    if (manualRunId) throw new Error("Flow pickup is disabled");
    return;
  }

  const runId = manualRunId ?? ulid();
  const now = new Date();
  if (manualRunId) {
    if (
      !getSqlite()
        .query(
          "UPDATE job_runs SET started_at=unixepoch(),status='running' WHERE id=? AND job_id=? AND status='pending'",
        )
        .run(runId, job.id).changes
    )
      throw new Error("Invalid pickup job run");
  } else
    await db.insert(job_runs).values({
      id: runId,
      job_id: job.id,
      status: "running",
      trigger_by: "cron",
      started_at: now,
      created_at: now,
    });

  try {
    const summary = await runCycle();
    const endedAt = new Date();
    await db
      .update(job_runs)
      .set({
        status: "success",
        exit_code: 0,
        ended_at: endedAt,
        stdout: summary,
      })
      .where(eq(job_runs.id, runId));
    await db
      .update(jobs)
      .set({
        last_run_at: endedAt,
        run_count: (job.run_count ?? 0) + 1,
        updated_at: endedAt,
      })
      .where(eq(jobs.id, job.id));
  } catch (err) {
    const errMsg = String(err);
    logger.error(`Task pickup failed: ${errMsg}`);
    await db
      .update(job_runs)
      .set({ status: "failed", ended_at: new Date(), error_msg: errMsg })
      .where(eq(job_runs.id, runId));
  }
}

let pickupActive = false;
let triggerDebounceTimer: ReturnType<typeof setTimeout> | null = null;

export async function initializeTaskPickup(): Promise<void> {
  const enabled = loadConfig().agent_loop.enabled;
  if (
    enabled ||
    getSqlite()
      .query("SELECT 1 FROM jobs WHERE command IN (?,?)")
      .get(PICKUP_COMMAND, LEGACY_COMMAND)
  )
    await ensureSystemJob();
  pickupActive = enabled;
}

export function stopTaskPickup(): void {
  pickupActive = false;
  if (triggerDebounceTimer) clearTimeout(triggerDebounceTimer);
  triggerDebounceTimer = null;
}

export function triggerTaskCheck(): void {
  if (!pickupActive || triggerDebounceTimer) return;
  triggerDebounceTimer = setTimeout(() => {
    triggerDebounceTimer = null;
    recordedCycle().catch((err) => logger.error(`Triggered cycle error: ${String(err)}`));
  }, 500);
}
