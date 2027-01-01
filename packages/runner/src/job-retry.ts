import type { Database } from "bun:sqlite";
import { ulid } from "@orcai/core/ids";
import { MAX_JOB_RETRIES } from "@orcai/core/job-input";
import { getSqlite } from "@orcai/db/client";
import type { RunOptions } from "./executor.js";

const RETRY_BASE_MS = 10_000;
const RETRY_MAX_MS = 300_000;
const FINAL_ATTEMPT_POLL_MS = 500;

export type TriggerInput = Pick<RunOptions, "input" | "envOverrides" | "retryRefusal">;

export type WaitingRetry = {
  id: string;
  job_id: string;
  job_name: string;
  trigger_by: string;
};

const triggerInputs = new Map<string, TriggerInput>();

export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const delay = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
  return Math.round(delay * (0.8 + random() * 0.4));
}

export function hasOwnRetryRules(trigger: string): boolean {
  return trigger === "rule" || trigger === "completion" || trigger.startsWith("factory:");
}

function needsTriggerInput(trigger: string): boolean {
  return trigger === "watch" || trigger.startsWith("webhook:") || trigger.startsWith("channel:");
}

function needsEnabledJob(trigger: string): boolean {
  return trigger === "cron" || trigger === "one-shot" || needsTriggerInput(trigger);
}

/** Call inside the transaction that marks the run failed, so a crash cannot lose the retry. */
export function queueRetry(
  database: Database,
  failedRunId: string,
  triggerInput: TriggerInput,
): void {
  const failed = database
    .query<
      {
        job_id: string;
        trigger_by: string | null;
        retry_num: number;
        retry_of: string | null;
        max_retries: number;
        enabled: number;
      },
      [string]
    >(
      `SELECT r.job_id,r.trigger_by,r.retry_num,r.retry_of,j.max_retries,j.enabled
       FROM job_runs r JOIN jobs j ON j.id=r.job_id
       WHERE r.id=? AND substr(j.command,1,11)<>'__internal:'
       AND coalesce(json_extract(j.action,'$.type'),'')<>'flow'`,
    )
    .get(failedRunId);
  if (!failed || failed.retry_num >= Math.min(failed.max_retries, MAX_JOB_RETRIES)) return;
  const trigger = failed.trigger_by ?? "manual";
  if (hasOwnRetryRules(trigger) || (needsEnabledJob(trigger) && !failed.enabled)) return;

  const attempt = failed.retry_num + 1;
  const runId = ulid();
  const now = Date.now();
  database
    .query(
      "INSERT INTO job_runs(id,job_id,status,trigger_by,retry_num,retry_of,retry_at,created_at) VALUES(?,?,'pending',?,?,?,?,?)",
    )
    .run(
      runId,
      failed.job_id,
      trigger,
      attempt,
      failed.retry_of ?? failedRunId,
      Math.ceil((now + retryDelayMs(attempt)) / 1000),
      Math.floor(now / 1000),
    );
  if (triggerInput.input || triggerInput.envOverrides || triggerInput.retryRefusal)
    triggerInputs.set(runId, triggerInput);
}

/** Whether a retry of this job is waiting or running, so its current set of attempts is not over. */
export function hasOpenRetry(jobId: string): boolean {
  return Boolean(
    getSqlite()
      .query(
        "SELECT 1 FROM job_runs WHERE job_id=? AND retry_of IS NOT NULL AND status IN ('pending','running') LIMIT 1",
      )
      .get(jobId),
  );
}

export function dueRetries(): WaitingRetry[] {
  return getSqlite()
    .query<WaitingRetry, []>(
      `SELECT r.id,r.job_id,r.trigger_by,j.name AS job_name FROM job_runs r JOIN jobs j ON j.id=r.job_id
       WHERE r.status='pending' AND r.retry_at<=unixepoch() ORDER BY r.retry_at`,
    )
    .all();
}

/** Returns the input for a due retry, or ends the retry and returns null when it may not run. */
export function claimRetry(retry: WaitingRetry, jobIsActive: boolean): TriggerInput | null {
  const triggerInput = triggerInputs.get(retry.id);
  triggerInputs.delete(retry.id);
  const job = getSqlite()
    .query<{ enabled: number; max_retries: number; overlap: string; retry_num: number }, [string]>(
      "SELECT j.enabled,j.max_retries,j.overlap,r.retry_num FROM job_runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=?",
    )
    .get(retry.id);
  if (!job) return null;
  if (needsEnabledJob(retry.trigger_by) && !job.enabled)
    return endRetry(retry.id, "cancelled", "Retry cancelled: the job was disabled");
  if (job.retry_num > job.max_retries)
    return endRetry(retry.id, "cancelled", "Retry cancelled: the job's retries were lowered");
  const refusal = triggerInput?.retryRefusal?.();
  if (refusal) return endRetry(retry.id, "cancelled", `Retry cancelled: ${refusal}`);
  if (jobIsActive && job.overlap !== "queue")
    return endRetry(retry.id, "skipped", "Retry skipped: a newer run of this job is active");
  if (!triggerInput && needsTriggerInput(retry.trigger_by))
    return endRetry(
      retry.id,
      "failed",
      "Could not retry: ORC restarted and the input that triggered this run was not kept",
    );
  return triggerInput ?? {};
}

function endRetry(runId: string, status: "cancelled" | "skipped" | "failed", reason: string): null {
  getSqlite()
    .query(
      "UPDATE job_runs SET status=?,ended_at=unixepoch(),error_msg=? WHERE id=? AND status='pending'",
    )
    .run(status, reason, runId);
  return null;
}

function latestAttempt(runId: string): { id: string; status: string } | null {
  return getSqlite()
    .query<{ id: string; status: string }, [string, string]>(
      "SELECT id,status FROM job_runs WHERE id=? OR retry_of=? ORDER BY retry_num DESC LIMIT 1",
    )
    .get(runId, runId);
}

export function hasRetry(runId: string): boolean {
  return (latestAttempt(runId)?.id ?? runId) !== runId;
}

/** Waits until a run and its retries are finished, or `shouldStop`, and returns the last attempt's id. */
export async function waitForFinalAttempt(
  runId: string,
  shouldStop: () => boolean = () => false,
): Promise<string> {
  for (;;) {
    const latest = latestAttempt(runId);
    if (shouldStop() || !latest || !["pending", "running"].includes(latest.status))
      return latest?.id ?? runId;
    await Bun.sleep(FINAL_ATTEMPT_POLL_MS);
  }
}
