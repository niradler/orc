import { createLogger } from "@orcai/core/logger";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite } from "@orcai/db/client";
import { publishJobNotification } from "@orcai/db/notification-producers";
import { hasOwnRetryRules, queueRetry } from "./job-retry.js";
import { abandonedRunIds, clearRunOwner } from "./run-owner.js";

const logger = createLogger("runner:interrupted-runs");

export type InterruptedRun = { id: string; job_id: string; job_name: string; trigger_by: string };

/** Fails each run that a stopped process left behind; the attempt counts against the job's retries. */
export function settleInterruptedRuns(): InterruptedRun[] {
  const sqlite = getSqlite();
  const settled: InterruptedRun[] = [];
  for (const runId of abandonedRunIds(sqlite)) {
    const run = sqlite.transaction(() => failInterruptedRun(runId)).immediate();
    if (!run) continue;
    logger.warn(`Job ${run.job_name} [${run.id}] was interrupted when ORC stopped`);
    publishJobNotification(sqlite, run.id);
    settled.push(run);
  }
  return settled;
}

function failInterruptedRun(runId: string): InterruptedRun | null {
  const sqlite = getSqlite();
  clearRunOwner(sqlite, runId);
  const run = sqlite
    .query<InterruptedRun & { project_id: string | null }, [string]>(
      `SELECT r.id,r.job_id,coalesce(r.trigger_by,'manual') AS trigger_by,j.name AS job_name,j.project_id
       FROM job_runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=? AND r.status='running'`,
    )
    .get(runId);
  if (!run || hasOwnRetryRules(run.trigger_by)) return null;
  sqlite
    .query(
      "UPDATE job_runs SET status='failed',ended_at=unixepoch(),error_msg='Interrupted: ORC stopped while this run was in progress' WHERE id=?",
    )
    .run(runId);
  new AuditLog(sqlite).record({
    action: "job_run.failed",
    subject_ids: [runId],
    project_id: run.project_id,
    snapshot: { job_id: run.job_id, status: "failed", exit_code: null },
  });
  queueRetry(sqlite, runId, {});
  return run;
}
