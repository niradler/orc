import type { Database } from "bun:sqlite";
import { loadConfig } from "@orcai/core/config";
import type { NotificationInput, OrcNotification } from "@orcai/core/notifications";
import { folderLabel, NotificationStore, projectLabel } from "./notifications.js";

/**
 * A notification names where it came from: the owning project, or the source
 * folder when no project claims it. The label is cosmetic, never user content.
 */
export function notificationProjectLabel(
  db: Database,
  projectId: string | null | undefined,
  cwd?: string | null,
): string | null {
  return projectLabel(db, projectId) ?? folderLabel(cwd);
}

type NotificationEvent = Omit<NotificationInput, "created_at" | "expires_at" | "project_label"> & {
  created_at?: number;
  expires_at?: number;
  /** The source folder, used for the label when no project owns it. */
  cwd?: string | null;
};

export function publishNotification(
  db: Database,
  event: NotificationEvent,
  now: () => number = Date.now,
): OrcNotification | null {
  const { cwd, ...input } = event;
  const createdAt = input.created_at ?? now();
  return new NotificationStore(db, now).publish({
    ...input,
    project_label: notificationProjectLabel(db, input.project_id, cwd),
    title: input.title.trim().slice(0, 200) || "Notification",
    body: input.body?.slice(0, 500),
    created_at: createdAt,
    expires_at:
      input.expires_at ??
      createdAt + (loadConfig().preferences.notification_retention_days ?? 30) * 86400000,
  });
}

/** A run and its retries notify once: for the last attempt that really ran. */
function attemptToReport(db: Database, runId: string): string | undefined {
  const attempt = db
    .query<
      { id: string; status: string; retry_num: number; retry_of: string | null; retried: number },
      [string]
    >(
      `SELECT r.id,r.status,r.retry_num,r.retry_of,
       EXISTS(SELECT 1 FROM job_runs later WHERE later.retry_of=coalesce(r.retry_of,r.id)
         AND later.retry_num>r.retry_num) AS retried
       FROM job_runs r WHERE r.id=?`,
    )
    .get(runId);
  if (!attempt || attempt.retried) return undefined;
  if (!attempt.retry_of || !["cancelled", "skipped"].includes(attempt.status)) return attempt.id;
  return db
    .query<{ id: string }, [string, string, number]>(
      "SELECT id FROM job_runs WHERE (id=? OR retry_of=?) AND retry_num=?",
    )
    .get(attempt.retry_of, attempt.retry_of, attempt.retry_num - 1)?.id;
}

export function publishJobNotification(db: Database, runId: string): void {
  const reportedRunId = attemptToReport(db, runId);
  if (!reportedRunId) return;
  const run = db
    .query<
      {
        id: string;
        job_id: string;
        name: string;
        status: string;
        ended_at: number | null;
        started_at: number | null;
        exit_code: number | null;
        retry_num: number;
        notify_on: string;
        project_id: string | null;
        working_dir: string | null;
      },
      [string]
    >(`SELECT r.id,r.job_id,r.status,r.ended_at,r.started_at,r.exit_code,r.retry_num,j.name,j.notify_on,j.project_id,j.working_dir
    FROM job_runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=?`)
    .get(reportedRunId);
  if (!run || !["success", "failed", "timeout"].includes(run.status) || run.notify_on === "never")
    return;
  const success = run.status === "success";
  if (success && run.notify_on !== "always") return;
  publishNotification(db, {
    type: success ? "job.finished" : "job.failed",
    source_key: `job:${run.id}`,
    source_id: run.id,
    title: `${run.name} ${success ? "finished" : run.status === "timeout" ? "timed out" : "failed"}`,
    body: jobRunDetail(run),
    level: success ? "done" : "needs-you",
    project_id: run.project_id,
    cwd: run.working_dir,
    path: `/jobs/${encodeURIComponent(run.job_id)}?run=${encodeURIComponent(run.id)}&project=all`,
    created_at: run.ended_at === null ? Date.now() : run.ended_at * 1000,
  });
}

function jobRunDetail(run: {
  status: string;
  started_at: number | null;
  ended_at: number | null;
  exit_code: number | null;
  retry_num: number;
}): string {
  const elapsed =
    run.started_at === null || run.ended_at === null
      ? null
      : Math.max(0, Math.round(run.ended_at - run.started_at));
  const timing =
    elapsed === null ? "" : run.status === "success" ? `in ${elapsed}s` : `after ${elapsed}s`;
  const exit = run.exit_code === null ? "" : `exit ${run.exit_code}`;
  const attempt = run.retry_num ? `attempt ${run.retry_num + 1}` : "";
  const detail = [timing, exit, attempt].filter(Boolean).join(", ");
  if (run.status === "success") return detail ? `Finished ${detail}.` : "Finished.";
  const verb = run.status === "timeout" ? "Timed out" : "Failed";
  return detail ? `${verb} ${detail}. Open the run for logs.` : `${verb}. Open the run for logs.`;
}
