import { ValidationError } from "@orcai/core/errors";
import { factorySignal, factoryStart } from "@orcai/core/factory";
import type { JobAction } from "@orcai/core/job-actions";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite } from "@orcai/db/client";
import { publishJobNotification } from "@orcai/db/notification-producers";
import type { Job } from "@orcai/db/schema";
import { signalFactoryEvent, startFactoryRun } from "./factory.js";

import { checkLearning, startLearning } from "./learning.js";

type FlowTarget = Extract<JobAction, { type: "flow" }>;
type SourceJob = Pick<Job, "id" | "project_id">;

export function assertFactoryJobTarget(
  action: JobAction,
  projectId: string | null,
  trigger: string,
  jobId?: string,
): void {
  if (trigger === "task") {
    if (action.type !== "flow")
      throw new ValidationError("Only a saved flow can handle task pickup");
    if (
      projectId &&
      getSqlite()
        .query("SELECT 1 FROM jobs WHERE trigger_type='task' AND project_id=? AND id<>?")
        .get(projectId, jobId ?? "")
    )
      throw new ValidationError("This project already has a task pickup job");
  }
  if (action.type !== "flow") return;
  if (
    !projectId ||
    !getSqlite()
      .query("SELECT 1 FROM factory_flows WHERE id=? AND project_id=?")
      .get(action.flow_id, projectId)
  )
    throw new ValidationError("Choose a saved flow in this job's project");
  checkLearning(action, projectId, trigger);
  if ((action.event || action.correlation) && trigger !== "webhook")
    throw new ValidationError("A correlated flow job requires a webhook trigger");
}

export function factoryField(data: Record<string, unknown>, path: string): unknown {
  let value: unknown = data;
  for (const segment of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function correlationValue(payload: Record<string, unknown> | undefined, path: string) {
  const value = payload && factoryField(payload, path);
  if (
    (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) ||
    !String(value).trim() ||
    String(value).length > 512
  )
    throw new ValidationError("Missing or invalid event correlation");
  return String(value);
}

function dispatchFlowJob(
  job: SourceJob,
  action: FlowTarget,
  runId: string,
  webhook?: Record<string, unknown>,
  key = `job:${runId}`,
  task_id?: string,
): string {
  const project_id = job.project_id;
  if (!project_id) throw new ValidationError("Flow targets require a project");
  if (action.learning) return startLearning(project_id, job.id, action, runId);
  const flow_id = action.flow_id;
  const correlation = action.correlation
    ? correlationValue(webhook, action.correlation)
    : undefined;
  if (action.event) {
    if (!webhook || !correlation)
      throw new ValidationError("A signal requires a signed, correlated webhook");
    const args = factorySignal.safeParse({
      project_id,
      flow_id,
      key,
      event: action.event,
      correlation,
      payload: webhook,
    });
    if (!args.success) throw new ValidationError("Invalid flow signal or oversized payload");
    const event = signalFactoryEvent(args.data);
    return JSON.stringify({ flow_id, accepted: event.accepted });
  }
  const input = {
    job_id: job.id,
    job_run_id: runId,
    ...(webhook ? { webhook } : {}),
    ...(correlation ? { correlation } : {}),
  };
  const args = factoryStart.safeParse({ project_id, flow_id, key, input, task_id });
  if (!args.success) throw new ValidationError("Invalid flow start or oversized payload");
  const run = startFactoryRun(args.data);
  return JSON.stringify({ flow_id, flow_run_id: run.id, status: run.status });
}

// Commit the trigger, job counter and durable start together. A crash before
// commit must not mark a one-shot job or a signed delivery as consumed.
export function dispatchFlowTarget(
  job: Job,
  runId: string,
  options: {
    payload?: Record<string, unknown>;
    key?: string | undefined;
    scheduled?: boolean;
    taskId?: string;
  },
) {
  const db = getSqlite();
  if (!db.inTransaction || job.action?.type !== "flow")
    throw new Error("Expected a transactional flow target");
  const actual = db
    .query<{ enabled: number }, [string, string | null, string, string]>(
      "SELECT enabled FROM jobs WHERE id=? AND project_id=? AND action=? AND trigger_type=?",
    )
    .get(job.id, job.project_id, JSON.stringify(job.action), job.trigger_type);
  if (
    !actual ||
    ((options.payload || options.scheduled || options.taskId || job.action.learning) &&
      !actual.enabled)
  )
    throw new ValidationError("Flow job changed during delivery");
  if ((job.trigger_type === "task") !== Boolean(options.taskId))
    throw new ValidationError("A task trigger needs an eligible task");
  if (options.payload && job.trigger_type !== "webhook")
    throw new ValidationError("Signed flow targets require a webhook trigger");
  const output = dispatchFlowJob(
    job,
    job.action,
    runId,
    options.payload,
    options.key,
    options.taskId,
  );
  db.query(
    "UPDATE jobs SET run_count=run_count+1,last_run_at=unixepoch(),updated_at=unixepoch() WHERE id=?",
  ).run(job.id);
  const updated = db
    .query(
      "UPDATE job_runs SET status='success',exit_code=0,started_at=unixepoch(),ended_at=unixepoch(),stdout=? WHERE id=? AND job_id=? AND status IN ('running','pending')",
    )
    .run(output, runId, job.id);
  if (!updated.changes) throw new ValidationError("Flow job run changed during dispatch");
  db.query("INSERT INTO job_run_logs(run_id,ts,stream,line) VALUES(?,unixepoch(),'stdout',?)").run(
    runId,
    output,
  );
  new AuditLog(db).record({
    action: "job_run.success",
    project_id: job.project_id,
    subject_ids: [runId],
    snapshot: { job_id: job.id, status: "success", exit_code: 0 },
  });
  if (options.payload || options.taskId) publishJobNotification(db, runId);
}
