import { createHash } from "node:crypto";
import { type ChannelService, getChannelService } from "@orcai/channels";
import { CHANNEL_ANY, type ChannelReceipt } from "@orcai/core/channels";
import { ConflictError, ValidationError } from "@orcai/core/errors";
import type { FactoryContext, FactoryResult } from "@orcai/core/factory";
import type { FlowNode } from "@orcai/core/flow";
import { ulid } from "@orcai/core/ids";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { ChannelStore } from "@orcai/db/channels";
import { getDb, getSqlite } from "@orcai/db/client";
import { kbDigestKbId } from "@orcai/db/kb-digest";
import { type Job, job_runs, jobs } from "@orcai/db/schema";
import { withSqliteTx } from "@orcai/db/tx";
import { eq } from "drizzle-orm";
import { executeJob } from "./executor.js";
import { factoryField } from "./factory-jobs.js";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function jobHash(job: Job | undefined, project: string) {
  if (
    !job ||
    job.project_id !== project ||
    (job.action && job.action.type !== "command") ||
    !job.command.trim() ||
    job.command.startsWith("__internal:") ||
    job.command.startsWith("__orc_") ||
    kbDigestKbId(job.command)
  )
    throw new ValidationError("Choose a reusable script job from the flow project");
  return digest([
    job.id,
    job.project_id,
    job.command,
    job.settings,
    job.environment,
    job.env_vars,
    job.working_dir,
    job.timeout_secs,
  ]);
}

function destination(node: FlowNode, project: string) {
  const [connection, target, ...tail] = node.channel?.split("/") ?? [];
  if (!connection || !target || tail.length || !node.message?.trim())
    throw new ValidationError("Specify a connection/target and a message");
  const config = new ChannelStore(getSqlite()).connections().find((item) => item.id === connection);
  const recipient = config?.targets.find((item) => item.id === target);
  if (
    !config?.enabled ||
    !recipient?.outbound ||
    recipient.chat_id === CHANNEL_ANY ||
    (recipient.project_ids.length && !recipient.project_ids.includes(project))
  )
    throw new ValidationError("Choose an enabled outbound destination for the flow project");
  return {
    connection,
    target,
    hash: digest([connection, config.revision, config.provider, recipient]),
  };
}

function scriptInput(node: FlowNode, vars?: Record<string, unknown>) {
  const data = Object.entries(node.inputs ?? {}).map(([key, value]) => {
    if (!key || key.length > 256 || ["__proto__", "constructor", "prototype"].includes(key))
      throw new ValidationError("Invalid job input key");
    if (typeof value === "object" && value !== null && "var" in value) {
      if (
        Object.keys(value).length !== 1 ||
        typeof value.var !== "string" ||
        !value.var ||
        value.var.length > 256
      )
        throw new ValidationError("An input variable requires a single var path");
      if (vars) {
        const resolved = factoryField(vars, value.var);
        if (resolved === undefined) throw new ValidationError(`Missing job input for ${key}`);
        return [key, resolved];
      }
    }
    return [key, value];
  });
  const input = JSON.stringify(Object.fromEntries(data));
  if (Buffer.byteLength(input) > 65536) throw new ValidationError("Job input exceeds 64 KiB");
  return input;
}

function messageText(template: string, vars: Record<string, unknown>) {
  const message = template.replace(/\{\{([\w.-]+)\}\}/g, (_, path: string) => {
    const value = factoryField(vars, path);
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
      throw new ValidationError("Message references an unavailable or non-scalar variable");
    return String(value);
  });
  if (!message.trim() || message.length > 100000) throw new ValidationError("Invalid message size");
  return redactRegisteredSecrets(message);
}

export function freezeFactoryEffect(node: FlowNode, projectId: string): FlowNode {
  if (node.kind === "job") {
    scriptInput(node);
    const job = getDb()
      .select()
      .from(jobs)
      .where(eq(jobs.id, node.job_id ?? ""))
      .get();
    return { ...node, reference_hash: jobHash(job, projectId) };
  }
  if (node.kind === "notify") return { ...node, reference_hash: destination(node, projectId).hash };
  return node;
}

export function validateFactoryEffect(node: FlowNode, projectId: string): string[] {
  try {
    freezeFactoryEffect(node, projectId);
    return [];
  } catch (error) {
    return [error instanceof ValidationError ? error.message : "Effect reference unavailable"];
  }
}

type Reservation = {
  step_id: string;
  node_id: string;
  project_id: string;
  job_run_id: string | null;
  connection: string | null;
  target: string | null;
  result: string | null;
};
function findReservation(id: string) {
  return getSqlite()
    .query<Reservation, [string]>("SELECT * FROM factory_effects WHERE step_id=?")
    .get(id);
}

function receiptResult(id: string, receipt: ChannelReceipt): FactoryResult | null {
  if (receipt.status !== "accepted" && receipt.status !== "failed") return null;
  return {
    outcome: receipt.status === "accepted" ? "passed" : "failed",
    summary: `Channel receipt ${receipt.id} ${receipt.status}`,
    vars: { [`${id}_receipt_id`]: receipt.id },
    evidence: [`channel:${receipt.id}`],
  };
}

function reconcile(row: Reservation): FactoryResult | null {
  if (row.result) return JSON.parse(row.result) as FactoryResult;
  const id = row.node_id;
  if (row.job_run_id) {
    const run = getDb().select().from(job_runs).where(eq(job_runs.id, row.job_run_id)).get();
    if (!run || !["success", "failed", "cancelled", "timeout", "skipped"].includes(run.status))
      return null;
    return {
      outcome: run.status === "success" && run.exit_code === 0 ? "passed" : "failed",
      summary: `Job run ${run.id} ${run.status}${run.exit_code === null ? "" : ` (exit ${run.exit_code})`}`,
      vars: {
        [`${id}_job_run_id`]: run.id,
        [`${id}_exit`]: run.exit_code,
        [`${id}_output`]: (run.stdout ?? "").slice(0, 16000),
      },
      evidence: [`job_run:${run.id}`],
    };
  }
  if (!row.connection) return null;
  const db = getSqlite();
  const store = new ChannelStore(db);
  const record = db
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM channel_receipts WHERE connection=? AND idem=?",
    )
    .get(row.connection, `factory:${row.step_id}`);
  if (!record) return null;
  const receipt = store.get(record.id);
  if (receipt.project_id !== row.project_id || receipt.target !== row.target) return null;
  return receiptResult(id, receipt);
}

function saveResult(stepId: string, result: FactoryResult) {
  getSqlite()
    .query("UPDATE factory_effects SET result=? WHERE step_id=? AND result IS NULL")
    .run(JSON.stringify(result), stepId);
  return result;
}

function attachEvidence(stepId: string, evidence: string) {
  getSqlite()
    .query("UPDATE factory_steps SET evidence=? WHERE id=? AND status IN ('running','uncertain')")
    .run(JSON.stringify([evidence]), stepId);
}

export async function reconcileFactoryEffect(stepId: string): Promise<FactoryResult | null> {
  const row = findReservation(stepId);
  const result = row ? reconcile(row) : null;
  return result && !row?.result ? saveResult(stepId, result) : result;
}

function activeRun(ctx: FactoryContext) {
  const run = getSqlite()
    .query<{ host: string | null }, [string, string, string, string, number]>(`
    SELECT r.host FROM factory_runs r JOIN factory_steps s ON s.run_id=r.id
    WHERE r.id=? AND r.project_id=? AND s.id=? AND s.node_id=? AND s.attempt=?
      AND r.status='running' AND s.status='running' AND s.lease IS NOT NULL
  `)
    .get(ctx.run_id, ctx.project_id, ctx.step_id, ctx.node_id, ctx.attempt);
  if (!run) throw new ConflictError("Flow step is no longer active");
  return run;
}

export async function executeFactoryEffect(
  ctx: FactoryContext,
  channel?: ChannelService,
): Promise<FactoryResult> {
  const { step_id, project_id, node, node_id, signal, vars } = ctx;
  signal.throwIfAborted();
  const reservation = withSqliteTx(() => {
    const db = getSqlite();
    const existing = findReservation(step_id);
    if (existing) {
      if (existing.project_id !== project_id || existing.node_id !== node_id)
        throw new ConflictError("Effect reservation mismatch");
      return null;
    }
    const run = activeRun(ctx);
    const frozen = freezeFactoryEffect(node, project_id);
    if (!node.reference_hash || frozen.reference_hash !== node.reference_hash)
      throw new ConflictError("Flow reference changed since the run started");
    if (node.kind === "job" && node.job_id) {
      const runId = ulid();
      const stdin = scriptInput(node, vars);
      db.query(
        "INSERT INTO factory_effects(step_id,node_id,project_id,job_run_id) VALUES(?,?,?,?)",
      ).run(step_id, node_id, project_id, runId);
      db.query("INSERT INTO job_runs(id,job_id,status,trigger_by) VALUES(?,?,'pending',?)").run(
        runId,
        node.job_id,
        `factory:${step_id}`,
      );
      attachEvidence(step_id, `job_run:${runId}`);
      return { kind: "job" as const, jobId: node.job_id, runId, stdin, host: run.host };
    }
    if (node.kind !== "notify" || !node.message)
      throw new ValidationError("Expected a script job or notification");
    const { connection, target } = destination(node, project_id);
    const text = messageText(node.message, vars);
    db.query(
      "INSERT INTO factory_effects(step_id,node_id,project_id,connection,target) VALUES(?,?,?,?,?)",
    ).run(step_id, node_id, project_id, connection, target);
    return { kind: "notify" as const, connection, target, text };
  });
  if (reservation?.kind === "job") {
    try {
      await executeJob({
        jobId: reservation.jobId,
        runId: reservation.runId,
        triggerBy: `factory:${step_id}`,
        flowWorkspace: { cwd: ctx.cwd, host: reservation.host },
        signal,
        validateJob(job) {
          activeRun(ctx);
          if (jobHash(job, project_id) !== node.reference_hash)
            throw new ConflictError("Job definition changed before launch");
        },
        input: { stdin: reservation.stdin },
      });
    } catch (error) {
      if (!(await reconcileFactoryEffect(step_id))) throw error;
    }
  } else if (reservation?.kind === "notify") {
    const receipt = await (channel ?? getChannelService()).send({
      connection: reservation.connection,
      target: reservation.target,
      project_id,
      idempotency_key: `factory:${step_id}`,
      message: { text: reservation.text, format: "plain" },
    });
    const outcome = receiptResult(node_id, receipt);
    if (outcome) return saveResult(step_id, outcome);
    attachEvidence(step_id, `channel:${receipt.id}`);
    throw new ConflictError(
      `Channel receipt ${receipt.id} is ${receipt.status}. Verify delivery before continuing.`,
    );
  }
  const result = await reconcileFactoryEffect(step_id);
  if (!result)
    throw new ConflictError("External effect is unresolved. Inspect its receipt before retrying.");
  return result;
}
