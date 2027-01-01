import { loadConfig } from "@orcai/core/config";
import { ulid } from "@orcai/core/ids";
import { PICKUP_COMMAND } from "@orcai/core/job-actions";
import { createLogger } from "@orcai/core/logger";
import { type LongTimeout, setLongTimeout } from "@orcai/core/timers";
import { checkpointWal, getDb, getSqlite } from "@orcai/db/client";
import { publishJobNotification } from "@orcai/db/notification-producers";
import {
  DEFAULT_DATABASE_SIZE_LIMIT_MB,
  DEFAULT_REQUEST_RETENTION_DAYS,
  databaseSizeBytes,
  pruneRetention,
} from "@orcai/db/retention";
import { comments, jobs } from "@orcai/db/schema";
import { Cron } from "croner";
import { and, eq } from "drizzle-orm";
import { failQueuedAgentRuns } from "./agent-slots.js";
import { executeJob, hasActiveRun } from "./executor.js";
import {
  initializeTaskPickup,
  recordedCycle,
  stopTaskPickup,
  triggerTaskCheck,
} from "./flow-pickup.js";
import { settleInterruptedRuns } from "./interrupted-runs.js";
import { claimRetry, dueRetries, hasOpenRetry, type WaitingRetry } from "./job-retry.js";
import { drainRuleActions, reconcileRuleActions } from "./rule-actions.js";
import { startWatcher, stopWatcher } from "./watcher.js";
import { settleWebhookDeliveries } from "./webhook-deliveries.js";

const logger = createLogger("runner:scheduler");

const activeCrons = new Map<string, Cron>();
const activeTimers = new Map<string, LongTimeout>();
let cleanupInterval: ReturnType<typeof setInterval> | null = null;
let checkpointInterval: ReturnType<typeof setInterval> | null = null;
const activeRetries = new Map<string, string>();
let running = false;
let ruleInterval: ReturnType<typeof setInterval> | null = null;

const WAL_CHECKPOINT_INTERVAL_MS = 60 * 60 * 1000; // hourly

const CIRCUIT_BREAKER_THRESHOLD = 3;
/** Finished job, flow and gateway history. Jobs keep their runs much longer than requests. */
const DEFAULT_JOB_HISTORY_RETENTION_DAYS = 90;

export async function startScheduler(): Promise<void> {
  if (running) return;
  await initializeTaskPickup();
  running = true;
  reconcileRuleActions();
  failQueuedAgentRuns();
  await settleAfterInterruption();
  ruleInterval = setInterval(() => {
    void drainRuleActions();
    void drainRetries().catch((err) => logger.error("Could not start waiting job retries", err));
  }, 2000);
  const db = getDb();
  const allJobs = await db.query.jobs.findMany({
    where: eq(jobs.enabled, true),
  });

  const knownTriggers = new Set([
    "cron",
    "one-shot",
    "watch",
    "webhook",
    "task",
    "manual",
    "bridge-msg",
  ]);
  const orphaned = allJobs.filter((j) => !knownTriggers.has(j.trigger_type));
  if (orphaned.length > 0) {
    logger.warn(
      `${orphaned.length} job(s) have an unsupported trigger type and will not fire: ${orphaned.map((j) => `${j.name} (${j.trigger_type})`).join(", ")}. ` +
        `Use 'cron' with a 6-field expression (e.g. '*/30 * * * * *') for sub-minute intervals.`,
    );
  }

  for (const job of allJobs) {
    if (job.command.startsWith("__internal:") && job.command !== PICKUP_COMMAND) continue;
    if (job.trigger_type === "cron" && job.cron_expr) {
      scheduleCronJob(job.id, job.name, job.cron_expr, job.settings?.timezone);
    } else if (job.trigger_type === "one-shot" && job.run_at) {
      scheduleOneShotJob(job.id, job.name, job.run_at, job.run_count);
    }
  }

  triggerTaskCheck();
  logger.info(
    `Scheduler started. ${activeCrons.size} cron + ${activeTimers.size} one-shot jobs scheduled.`,
  );

  pruneHistory();
  cleanupInterval = setInterval(() => pruneHistory(), 24 * 60 * 60 * 1000);
  checkpointInterval = setInterval(() => {
    try {
      checkpointWal();
    } catch (err) {
      logger.warn("WAL checkpoint failed", err);
    }
  }, WAL_CHECKPOINT_INTERVAL_MS);
}

export function pruneHistory(): void {
  try {
    const sqlite = getSqlite();
    const preferences = loadConfig().preferences;
    // A soft size cap: "warn" keeps normal windows and reports; "prune" drops
    // the windows to zero for terminal rows so the database shrinks in one pass.
    const sizeLimitMb = preferences.database_size_limit_mb ?? DEFAULT_DATABASE_SIZE_LIMIT_MB;
    const sizeAction = preferences.database_size_action ?? "warn";
    const sizeMb = databaseSizeBytes(sqlite) / (1024 * 1024);
    const overLimit = sizeLimitMb > 0 && sizeMb > sizeLimitMb;
    const pruneAll = overLimit && sizeAction === "prune";
    if (overLimit)
      logger.warn(
        `Database is ${sizeMb.toFixed(1)} MB, over the ${sizeLimitMb} MB limit; ${
          pruneAll ? "pruning all terminal history" : "warning only (database_size_action=warn)"
        }`,
      );
    const jobDays = pruneAll
      ? 0
      : (preferences.job_history_retention_days ?? DEFAULT_JOB_HISTORY_RETENTION_DAYS);
    const cutoffTs = Math.floor((Date.now() - jobDays * 24 * 60 * 60 * 1000) / 1000);
    // Only finished runs are history; a long-running job must survive any cutoff.
    // A failed attempt stays until its job's last attempt has been reported.
    const finishedRuns = `created_at < ? AND status IN ('success','failed','cancelled','skipped')
      AND NOT EXISTS(SELECT 1 FROM job_runs later WHERE later.retry_of=coalesce(job_runs.retry_of,job_runs.id)
        AND later.status IN ('pending','running'))`;

    // Run as one transaction: nulling/deleting referrers and then the parent
    // rows must commit together. Otherwise a FK error on the parent delete
    // leaves orphaned NULLs committed and aborts the whole prune (caught below),
    // so history would grow unbounded — the exact thing this prune prevents.
    const prune = sqlite.transaction(() => {
      // sessions hold a FK ref to job_runs with no ON DELETE action. Delete by
      // run reference (not session age) so no surviving session can point at a
      // run we're about to delete — a long run that started before the cutoff
      // but ended after it would otherwise dangle and trip the FK.
      sqlite
        .query(
          `DELETE FROM sessions WHERE job_run_id IN (SELECT id FROM job_runs WHERE ${finishedRuns})`,
        )
        .run(cutoffTs);

      // Nullify the remaining FK refs to job_runs before deleting the runs.
      sqlite
        .query(
          `UPDATE bridge_messages SET job_run_id = NULL WHERE job_run_id IN (SELECT id FROM job_runs WHERE ${finishedRuns})`,
        )
        .run(cutoffTs);
      sqlite
        .query(
          `UPDATE bridge_permissions SET job_run_id = NULL WHERE job_run_id IN (SELECT id FROM job_runs WHERE ${finishedRuns})`,
        )
        .run(cutoffTs);

      // Deleting job_runs cascades to job_run_logs.
      const result = sqlite.query(`DELETE FROM job_runs WHERE ${finishedRuns}`).run(cutoffTs);
      if (result.changes > 0) {
        logger.info(
          pruneAll
            ? `Pruned ${result.changes} terminal job runs to stay under the size limit`
            : `Pruned ${result.changes} job runs older than ${jobDays} days`,
        );
      }

      // Finished flow runs accumulate one row per run plus one per node visit,
      // each carrying a frozen copy of the graph. Keep `running` rows whatever
      // their age; flow_node_runs cascades from flow_runs.
      const flowResult = sqlite
        .query(
          `DELETE FROM flow_runs
           WHERE status IN ('completed','halted','cancelled')
             AND COALESCE(ended_at, updated_at) < ?`,
        )
        .run(cutoffTs);
      if (flowResult.changes > 0) {
        logger.info(
          pruneAll
            ? `Pruned ${flowResult.changes} finished flow runs to stay under the size limit`
            : `Pruned ${flowResult.changes} finished flow runs older than ${jobDays} days`,
        );
      }

      // Terminal gateway sessions are only ever status-flipped, never deleted —
      // they accumulate forever and are the dominant WAL-write source. Prune the
      // old finished ones (keep active 'running' rows regardless of age).
      // bridge_messages/bridge_permissions hold FK refs to gateway_sessions with
      // no ON DELETE action, so null those for the sessions we're pruning first.
      const gwPredicate = "status IN ('stopped','error') AND updated_at < ?";
      sqlite
        .query(
          `UPDATE bridge_messages SET gateway_session_id = NULL WHERE gateway_session_id IN (SELECT id FROM gateway_sessions WHERE ${gwPredicate})`,
        )
        .run(cutoffTs);
      sqlite
        .query(
          `UPDATE bridge_permissions SET gateway_session_id = NULL WHERE gateway_session_id IN (SELECT id FROM gateway_sessions WHERE ${gwPredicate})`,
        )
        .run(cutoffTs);

      const sessResult = sqlite
        .query(`DELETE FROM gateway_sessions WHERE ${gwPredicate}`)
        .run(cutoffTs);
      if (sessResult.changes > 0) {
        logger.info(`Pruned ${sessResult.changes} terminal gateway sessions`);
      }
    });

    prune();

    // Terminal requests and MCP tasks are not tied to a job run; prune them in
    // the same daily pass, then reclaim a bounded number of freed pages.
    const retention = pruneRetention(sqlite, {
      requestRetentionDays: pruneAll
        ? 0
        : (preferences.request_retention_days ?? DEFAULT_REQUEST_RETENTION_DAYS),
    });
    if (retention.human_requests || retention.mcp_tasks)
      logger.info(
        `Pruned ${retention.human_requests} terminal requests and ${retention.mcp_tasks} MCP tasks; reclaimed ${retention.vacuumed_pages} pages`,
      );
    if (overLimit) {
      const remainingMb = databaseSizeBytes(sqlite) / (1024 * 1024);
      logger.warn(
        `Database is ${remainingMb.toFixed(1)} MB after cleanup (limit ${sizeLimitMb} MB); ` +
          "pads, tasks, knowledge and memories are never deleted automatically",
      );
    }
  } catch (err) {
    logger.warn("Failed to prune job history", err);
  }
}

export async function drainRetries(): Promise<void> {
  await settleAfterInterruption();
  await Promise.all(takeDueRetries().map(runRetry));
  settleWebhookDeliveries();
}

/** One retry per job at a time, and no more jobs at once than the runner allows; the rest keep waiting. */
function takeDueRetries(): WaitingRetry[] {
  const limit = Math.max(1, loadConfig().runner.max_concurrent_jobs);
  const taken: WaitingRetry[] = [];
  for (const retry of dueRetries()) {
    if (activeRetries.size >= limit) break;
    if ([...activeRetries.values()].includes(retry.job_id)) continue;
    activeRetries.set(retry.id, retry.job_id);
    taken.push(retry);
  }
  return taken;
}

async function settleAfterInterruption(): Promise<void> {
  const settled = settleInterruptedRuns();
  if (settled.length) settleWebhookDeliveries();
  for (const run of settled)
    if (run.trigger_by === "cron") await checkCircuitBreaker(run.job_id, run.job_name);
}

async function runRetry(retry: WaitingRetry): Promise<void> {
  try {
    const triggerInput = claimRetry(retry, hasActiveRun(retry.job_id));
    if (triggerInput)
      await executeJob({
        jobId: retry.job_id,
        runId: retry.id,
        triggerBy: retry.trigger_by,
        ...triggerInput,
      });
    else publishJobNotification(getSqlite(), retry.id);
  } catch (err) {
    logger.error(`Job retry failed: ${retry.job_name}`, err);
  } finally {
    activeRetries.delete(retry.id);
  }
  if (retry.trigger_by === "cron")
    await checkCircuitBreaker(retry.job_id, retry.job_name).catch((err) =>
      logger.warn(`Circuit breaker check failed for ${retry.job_name}`, err),
    );
}

export async function checkCircuitBreaker(jobId: string, name: string): Promise<void> {
  const db = getDb();
  const recent = getSqlite()
    .query<{ status: string }, [string, number]>(
      `SELECT r.status FROM job_runs r
       WHERE r.job_id=? AND r.status NOT IN ('pending','running','skipped','cancelled')
       AND NOT EXISTS(SELECT 1 FROM job_runs later
         WHERE later.retry_of=coalesce(r.retry_of,r.id) AND later.retry_num>r.retry_num
         AND later.status NOT IN ('skipped','cancelled'))
       ORDER BY r.created_at DESC,r.rowid DESC LIMIT ?`,
    )
    .all(jobId, CIRCUIT_BREAKER_THRESHOLD);

  if (recent.length < CIRCUIT_BREAKER_THRESHOLD) return;
  if (!recent.every((r) => r.status === "failed")) return;

  const disabled = await db
    .update(jobs)
    .set({ enabled: false, updated_at: new Date() })
    .where(and(eq(jobs.id, jobId), eq(jobs.enabled, true)))
    .returning({ id: jobs.id });
  if (!disabled.length) return;
  await db.insert(comments).values({
    id: ulid(),
    resource_type: "job",
    resource_id: jobId,
    content: `Auto-disabled after ${CIRCUIT_BREAKER_THRESHOLD} consecutive failures. Fix the error and re-enable to resume.`,
    author: "system",
    created_at: new Date(),
  });
  unscheduleJob(jobId);
  logger.warn(
    `Job "${name}" auto-disabled after ${CIRCUIT_BREAKER_THRESHOLD} consecutive failures`,
  );
}

function runFailed(runId: string): boolean {
  return Boolean(
    getSqlite().query("SELECT 1 FROM job_runs WHERE id=? AND status='failed'").get(runId),
  );
}

export function scheduleCronJob(
  jobId: string,
  name: string,
  expr: string,
  timezone?: string,
): void {
  if (activeCrons.has(jobId)) {
    activeCrons.get(jobId)?.stop();
  }

  const cron = new Cron(expr, { protect: true, ...(timezone ? { timezone } : {}) }, async () => {
    const scheduledFor = Math.floor(Date.now() / 1000);
    const db = getDb();
    const still = await db.query.jobs.findFirst({
      where: eq(jobs.id, jobId),
      columns: { id: true, enabled: true, command: true },
    });
    if (!still) {
      logger.warn(`Cron job ${name} no longer exists, unscheduling`);
      unscheduleJob(jobId);
      return;
    }
    if (!still.enabled) return;
    if (hasOpenRetry(jobId)) {
      logger.info(`Cron trigger passed over while a retry is waiting or running: ${name}`);
      return;
    }
    logger.info(`Cron trigger: ${name}`);
    try {
      if (still.command === PICKUP_COMMAND) {
        await recordedCycle();
        return;
      }
      const runId = await executeJob({ jobId, triggerBy: "cron", scheduledFor });
      if (!runFailed(runId)) return;
    } catch (err) {
      logger.error(`Cron job failed: ${name}`, err);
    }
    await checkCircuitBreaker(jobId, name).catch((err) =>
      logger.warn(`Circuit breaker check failed for ${name}`, err),
    );
  });

  activeCrons.set(jobId, cron);
  logger.info(`Scheduled cron job: ${name} (${expr})`);
}

export function scheduleOneShotJob(
  jobId: string,
  name: string,
  runAt: Date,
  runCount: number,
): void {
  if (runCount > 0) return;

  activeTimers.get(jobId)?.clear();
  activeTimers.delete(jobId);

  const delayMs = Math.max(0, runAt.getTime() - Date.now());

  const timer = setLongTimeout(async () => {
    activeTimers.delete(jobId);
    try {
      const still = await getDb().query.jobs.findFirst({
        where: eq(jobs.id, jobId),
        columns: { id: true, enabled: true },
      });
      if (!still) {
        logger.warn(`One-shot job ${name} no longer exists, skipping`);
        return;
      }
      if (!still.enabled) return;
      logger.info(`One-shot trigger: ${name}`);
      await executeJob({
        jobId,
        triggerBy: "one-shot",
        scheduledFor: Math.floor(runAt.getTime() / 1000),
      });
    } catch (err) {
      logger.error(`One-shot job failed: ${name}`, err);
    }
  }, delayMs);

  activeTimers.set(jobId, timer);
  const fireIn = delayMs < 1000 ? "now" : `in ${Math.round(delayMs / 1000)}s`;
  logger.info(`Scheduled one-shot job: ${name} (${fireIn})`);
}

export function unscheduleJob(jobId: string): void {
  const cron = activeCrons.get(jobId);
  if (cron) {
    cron.stop();
    activeCrons.delete(jobId);
  }
  activeTimers.get(jobId)?.clear();
  activeTimers.delete(jobId);
  stopWatcher(jobId);
}

export function syncJob(job: typeof jobs.$inferSelect): void {
  if (!running) return;
  unscheduleJob(job.id);
  if (!job.enabled || (job.command.startsWith("__internal:") && job.command !== PICKUP_COMMAND))
    return;
  if (job.command === PICKUP_COMMAND || job.trigger_type === "task") triggerTaskCheck();
  if (job.trigger_type === "cron" && job.cron_expr) {
    scheduleCronJob(job.id, job.name, job.cron_expr, job.settings?.timezone);
  } else if (job.trigger_type === "one-shot" && job.run_at) {
    scheduleOneShotJob(job.id, job.name, job.run_at, job.run_count);
  } else if (job.trigger_type === "watch" && job.watch_path) {
    startWatcher(job.id, job.name, job.watch_path);
  }
}

export function stopScheduler(): void {
  stopTaskPickup();
  if (ruleInterval) clearInterval(ruleInterval);
  ruleInterval = null;
  running = false;
  for (const [, cron] of activeCrons) cron.stop();
  activeCrons.clear();
  for (const [, timer] of activeTimers) timer.clear();
  activeTimers.clear();
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
  if (checkpointInterval) {
    clearInterval(checkpointInterval);
    checkpointInterval = null;
  }
  logger.info("Scheduler stopped.");
}
