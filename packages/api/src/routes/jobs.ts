import { createRoute, z } from "@hono/zod-openapi";
import { backendSupportsToolAllowlist } from "@orcai/agent-runtime";
import { loadConfig } from "@orcai/core/config";
import { ConflictError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { readFlow } from "@orcai/core/flow-service";
import { ulid } from "@orcai/core/ids";
import {
  type JobAction,
  JobActionSchema,
  PICKUP_COMMAND,
  type Routine,
  WebhookSubscriptionSchema,
} from "@orcai/core/job-actions";
import { publicJobEnvironment, storeJobEnvironment } from "@orcai/core/job-environment";
import { JobCreateFieldsSchema, JobUpdateFieldsSchema } from "@orcai/core/job-input";
import {
  type JobEnvironment,
  JobEnvironmentSchema,
  type JobSettings,
  JobSettingsSchema,
} from "@orcai/core/job-settings";
import { createLogger } from "@orcai/core/logger";
import { JobOverlapSchema, JobStatusSchema, JobTriggerTypeSchema } from "@orcai/core/types";
import { getDb, getSqlite, projectFolder } from "@orcai/db/client";
import { KB_DIGEST_COMMAND_PREFIX, kbDigestKbId } from "@orcai/db/kb-digest";
import { gateway_sessions, job_run_logs, job_runs, jobs } from "@orcai/db/schema";
import { AgentProjectAccess } from "@orcai/db/session-messages";
import { deleteJob, withTx } from "@orcai/db/tx";
import { digestBackendWarning } from "@orcai/knowledge";
import { executeJob } from "@orcai/runner/executor";
import { assertFactoryJobTarget } from "@orcai/runner/factory-jobs";
import { syncJob, unscheduleJob } from "@orcai/runner/scheduler";
import { Cron } from "croner";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { diffSummary, recordAudit } from "../lib/audit-actor.js";
import { readJobWebhooks, saveJobWebhooks, validateJobWebhooks } from "../lib/job-webhooks.js";
import { createRouter } from "../lib/router.js";
import { discoverJobSession } from "../session-watcher.js";

const logger = createLogger("api:jobs");

const app = createRouter();

// Reject invalid cron expressions at write time instead of letting the scheduler
// throw later and leave a silently-broken job stored in the DB.
function assertValidCron(triggerType: string, cronExpr: string | undefined): void {
  if (triggerType !== "cron") return;
  if (!cronExpr) throw new ValidationError("cron_expr is required for cron trigger_type");
  try {
    new Cron(cronExpr, { paused: true }).stop();
  } catch {
    throw new ValidationError(`Invalid cron expression: ${cronExpr}`);
  }
}

// A knowledge base digest owns its job: the job page may pause it or change when it runs,
// everything else (instructions, backend, removal) is changed from the knowledge base.
const DIGEST_JOB_FIELDS = new Set(["enabled", "trigger_type", "cron_expr", "timeout_secs"]);

function assertNotDigestCommand(command: string | undefined): void {
  if (command?.startsWith("__internal:"))
    throw new ValidationError("Internal commands are reserved");
  if (command?.startsWith(KB_DIGEST_COMMAND_PREFIX))
    throw new ValidationError("Digest jobs are created from a knowledge base's digest settings");
}

function assertJobNameFree(
  caller: string | undefined,
  name: string,
  selfId: string | null = null,
): void {
  const owner = getSqlite()
    .query<{ id: string | null; project: string | null }, [string, string | null]>(
      "SELECT p.id, p.name AS project FROM jobs j LEFT JOIN projects p ON p.id = j.project_id WHERE j.name = ? AND j.id IS NOT ?",
    )
    .get(name, selfId);
  if (!owner) return;
  if (owner.id && !new AgentProjectAccess(getSqlite(), caller).allows(owner.id))
    throw new ConflictError(`Job name "${name}" is already used by another job`);
  throw new ConflictError(
    `Job name "${name}" is already used by a job ${owner.project ? `in project "${owner.project}"` : "outside any project"}`,
  );
}

function assertDigestJobUpdate(command: string, body: Record<string, unknown>): void {
  const kbId = kbDigestKbId(command);
  if (!kbId) return;
  const other = Object.keys(body).filter((k) => body[k] !== undefined && !DIGEST_JOB_FIELDS.has(k));
  if (other.length)
    throw new ValidationError(
      `This job runs a knowledge base digest; change ${other.join(", ")} in the knowledge base's digest settings`,
    );
  if (
    body.trigger_type !== undefined &&
    body.trigger_type !== "cron" &&
    body.trigger_type !== "manual"
  )
    throw new ValidationError("A digest job runs on a cron schedule or manually");
  // Enabling a paused digest is the other way a digest job gets scheduled. A backend that cannot
  // enforce the digest's tool whitelist is a valid choice: the run continues without the
  // whitelist. Surface that in the server log rather than refusing the schedule.
  if (body.enabled === true) {
    const backend = getSqlite()
      .query<{ backend: string }, [string]>("SELECT backend FROM kb_digests WHERE kb_id = ?")
      .get(kbId)?.backend;
    const warning = backend ? digestBackendWarning(backend) : null;
    if (warning) logger.warn(warning);
  }
}

const JobSchema = z
  .object({
    system: z.boolean(),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    command: z.string(),
    settings: JobSettingsSchema.nullable(),
    environment: JobEnvironmentSchema,
    working_dir: z.string().nullable(),
    schedule_timezone: z.string(),
    action: JobActionSchema,
    webhooks: z.array(WebhookSubscriptionSchema),
    trigger_type: JobTriggerTypeSchema,
    cron_expr: z.string().nullable(),
    enabled: z.boolean(),
    timeout_secs: z.number(),
    max_retries: z.number(),
    overlap: JobOverlapSchema,
    notify_on: z.enum(["never", "failure", "always"]),
    project_id: z.string().nullable(),
    run_count: z.number(),
    last_run_at: z.string().datetime().nullable(),
    next_run_at: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi("Job");

const CreateJobSchema = JobCreateFieldsSchema.refine(
  (input) => input.env_vars === undefined || input.environment === undefined,
  "Use environment or env_vars, not both",
).openapi("CreateJob");

const JobRunSchema = z
  .object({
    id: z.string(),
    job_id: z.string(),
    task_id: z.string().nullable(),
    session_id: z.string().nullable(),
    native_session_id: z.string().nullable(),
    status: JobStatusSchema,
    trigger_by: z.string().nullable(),
    started_at: z.string().datetime().nullable(),
    ended_at: z.string().datetime().nullable(),
    exit_code: z.number().nullable(),
    error_msg: z.string().nullable(),
    retry_num: z.number(),
    created_at: z.string().datetime(),
  })
  .openapi("JobRun");

const JobRunLogSchema = z
  .object({
    id: z.number(),
    run_id: z.string(),
    ts: z.string().datetime(),
    stream: z.enum(["stdout", "stderr"]),
    line: z.string(),
  })
  .openapi("JobRunLog");

const listRoute = createRoute({
  method: "get",
  path: "/jobs",
  tags: ["Jobs"],
  summary: "List jobs",
  request: {
    query: z.object({
      enabled: z
        .enum(["true", "false"])
        .transform((value) => value === "true")
        .optional(),
      project_id: z.string().optional().openapi({
        description: "Project id, or unassigned for jobs without a project; filtered before limit",
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
      offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    }),
  },
  responses: {
    200: {
      description: "Jobs",
      content: {
        "application/json": {
          schema: z
            .object({
              jobs: z.array(JobSchema),
              offset: z.number().int(),
              limit: z.number().int(),
              next_offset: z.number().int().nullable(),
            })
            .openapi("JobPage"),
        },
      },
    },
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/jobs/{id}",
  tags: ["Jobs"],
  summary: "Get job",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Job",
      content: { "application/json": { schema: JobSchema } },
    },
  },
});

const createRoute_ = createRoute({
  method: "post",
  path: "/jobs",
  tags: ["Jobs"],
  summary: "Create job",
  request: {
    body: { content: { "application/json": { schema: CreateJobSchema } } },
  },
  responses: {
    201: {
      description: "Created",
      content: { "application/json": { schema: JobSchema } },
    },
  },
});

const UpdateJobSchema = JobUpdateFieldsSchema.refine(
  (input) => input.env_vars === undefined || input.environment === undefined,
  "Use environment or env_vars, not both",
).openapi("UpdateJob");

const updateRoute = createRoute({
  method: "patch",
  path: "/jobs/{id}",
  tags: ["Jobs"],
  summary: "Update job",
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: UpdateJobSchema } } },
  },
  responses: {
    200: {
      description: "Updated",
      content: { "application/json": { schema: JobSchema } },
    },
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/jobs/{id}",
  tags: ["Jobs"],
  summary: "Delete job",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    204: { description: "Deleted" },
  },
});

// Bun closes a bodyless request left unanswered for 255s (runtime.ts idleTimeout), and a trigger
// usually has no body, so a sync wait must end first.
const MAX_SYNC_WAIT_SECS = 240;

const triggerRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/trigger",
  tags: ["Jobs"],
  summary: "Manually trigger a job",
  description:
    "Starts a run and returns 202 with its id. With sync=true the request waits for the run " +
    "and returns 200 with its output; stdout that is a JSON document is also returned parsed " +
    "as result. A run still going after wait_secs returns 202 and keeps running.",
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      sync: z
        .enum(["true", "false"])
        .transform((value) => value === "true")
        .optional(),
      wait_secs: z.coerce
        .number()
        .int()
        .min(1)
        .max(MAX_SYNC_WAIT_SECS)
        .optional()
        .default(MAX_SYNC_WAIT_SECS),
    }),
  },
  responses: {
    200: {
      description: "Finished (sync=true)",
      content: {
        "application/json": {
          schema: z
            .object({
              run_id: z.string(),
              status: JobStatusSchema,
              exit_code: z.number().nullable(),
              error_msg: z.string().nullable(),
              stdout: z.string().nullable(),
              stderr: z.string().nullable(),
              result: z.unknown().nullable().openapi({
                description: "stdout parsed as JSON, or null when it is not JSON",
              }),
            })
            .openapi("JobRunResult"),
        },
      },
    },
    202: {
      description: "Triggered, or still running when the sync wait ended",
      content: {
        "application/json": {
          schema: z.object({ run_id: z.string(), status: JobStatusSchema.optional() }),
        },
      },
    },
  },
});

function parseJsonOutput(stdout: string | null): unknown {
  const text = stdout?.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const runsRoute = createRoute({
  method: "get",
  path: "/jobs/{id}/runs",
  tags: ["Jobs"],
  summary: "List job runs",
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(50).optional().default(20),
    }),
  },
  responses: {
    200: {
      description: "Runs",
      content: {
        "application/json": {
          schema: z.object({ runs: z.array(JobRunSchema) }),
        },
      },
    },
  },
});

const runLogsRoute = createRoute({
  method: "get",
  path: "/jobs/{id}/runs/{runId}/logs",
  tags: ["Jobs"],
  summary: "Stream log lines for a specific run",
  request: {
    params: z.object({ id: z.string(), runId: z.string() }),
    query: z.object({
      stream: z.enum(["stdout", "stderr"]).optional(),
      limit: z.coerce.number().int().min(1).max(5000).optional().default(500),
    }),
  },
  responses: {
    200: {
      description: "Log lines",
      content: {
        "application/json": {
          schema: z.object({ logs: z.array(JobRunLogSchema) }),
        },
      },
    },
  },
});

function assertHeartbeat(
  action: JobAction,
  project: string | null | undefined,
  name: string,
  trigger: string,
  notify: string,
  id?: string,
) {
  if (action.type !== "agent" || !action.heartbeat) return;
  const owner = action.heartbeat.owner;
  const key = owner === "assistant" ? "heartbeat" : `${owner}-heartbeat`;
  const home =
    owner === "assistant"
      ? loadConfig().assistant_state?.project_id
      : getSqlite()
          .query<{ project_id: string }, [string]>(
            "SELECT project_id FROM assistant_bindings WHERE instance_id=?",
          )
          .get(owner)?.project_id;
  if (
    !project ||
    home !== project ||
    trigger !== "cron" ||
    notify !== "never" ||
    ![key, `${key}-${project}`].includes(name)
  )
    throw new ValidationError(
      "Keep the heartbeat in the owning agent home with its preset name, cron trigger and notifications off",
    );
  if (
    getSqlite()
      .query(
        "SELECT id FROM jobs WHERE project_id=? AND id!=? AND json_extract(action,'$.heartbeat.owner')=?",
      )
      .get(project, id ?? "", owner)
  )
    throw new ConflictError("Update the existing heartbeat for this agent");
}
function assertReadOnlyEnforced(action: JobAction): void {
  // Heartbeats read task evidence directly and never launch the configured backend.
  if (action.type !== "agent" || action.heartbeat) return;
  const config = loadConfig().agent_loop;
  const agent = action.agent === "default" ? config.default_backend : action.agent;
  if (
    action.permissions === "read_only" &&
    !backendSupportsToolAllowlist(config.acp_commands?.[agent] ? "acp" : agent)
  )
    throw new ValidationError(
      `Backend ${agent} cannot enforce read-only tools. Choose another permission level or a backend that supports it.`,
    );
}

function assertAgentDestination(
  action: JobAction,
  settings: JobSettings | null | undefined,
  environment: JobEnvironment | null | undefined,
): void {
  if (action.type !== "agent" || !["a2a", "agentapi"].includes(action.agent)) return;
  if (
    settings?.host !== undefined ||
    settings?.workspace?.mode === "worktree" ||
    environment?.length
  )
    throw new ValidationError(
      "HTTP agent backends cannot apply a host, local worktree or job environment. Choose a CLI backend for these settings.",
    );
}

function prepareEnvironment(input: JobEnvironment | undefined, previous: JobEnvironment = []) {
  if (!input) return undefined;
  try {
    return storeJobEnvironment(input, previous);
  } catch {
    throw new ValidationError(
      "Cannot keep a secret that was not previously saved. Enter its value.",
    );
  }
}

function systemJobReason(job: typeof jobs.$inferSelect): string | null {
  if (job.system_routine) return "Disable this agent routine instead of deleting its system job";
  if (job.command === PICKUP_COMMAND)
    return "Disable automatic pickup instead of deleting its system job";
  const kbId = kbDigestKbId(job.command);
  if (kbId && getSqlite().query("SELECT 1 FROM knowledge_bases WHERE id = ?").get(kbId))
    return "This job runs a knowledge base digest; remove the digest from the knowledge base instead";
  return null;
}

function toDto(j: typeof jobs.$inferSelect) {
  const { system_routine: _, ...fields } = j;
  return {
    ...fields,
    system: systemJobReason(j) !== null,
    action: j.action ?? { type: "command" as const, command: j.command },
    webhooks: readJobWebhooks(j.id),
    env_vars: undefined,
    environment: publicJobEnvironment([
      ...Object.entries(j.env_vars ?? {})
        .filter(([name]) => !j.environment?.some((entry) => entry.name === name))
        .map(([name, value]) => ({ name, value, secret: false })),
      ...(j.environment ?? []),
    ]),
    schedule_timezone: j.settings?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    next_run_at:
      j.trigger_type === "cron" && j.cron_expr && j.enabled
        ? (new Cron(j.cron_expr, {
            paused: true,
            ...(j.settings?.timezone ? { timezone: j.settings.timezone } : {}),
          })
            .nextRun()
            ?.toISOString() ?? null)
        : (j.next_run_at?.toISOString() ?? null),
    project_id: j.project_id ?? null,
    last_run_at: j.last_run_at?.toISOString() ?? null,

    created_at: j.created_at.toISOString(),
    updated_at: j.updated_at.toISOString(),
  };
}

async function runToDto(r: typeof job_runs.$inferSelect) {
  const session = r.session_id
    ? await getDb().query.gateway_sessions.findFirst({
        where: eq(gateway_sessions.id, r.session_id),
      })
    : null;
  return {
    ...r,
    native_session_id: session?.runtime_session_id ?? null,
    started_at: r.started_at?.toISOString() ?? null,
    ended_at: r.ended_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

app.openapi(listRoute, async (c) => {
  const db = getDb();
  const { limit, offset, project_id, enabled } = c.req.valid("query");
  const conditions: ReturnType<typeof eq>[] = [];
  if (project_id === "unassigned") conditions.push(isNull(jobs.project_id));
  else if (project_id) conditions.push(eq(jobs.project_id, project_id));
  if (enabled !== undefined) conditions.push(eq(jobs.enabled, enabled));
  const rows = await db.query.jobs.findMany({
    where: conditions.length ? and(...conditions) : undefined,
    limit: limit + 1,
    offset,
    orderBy: (j, { asc }) => [asc(j.name), asc(j.id)],
  });
  return c.json({
    jobs: rows.slice(0, limit).map(toDto),
    offset,
    limit,
    next_offset: rows.length > limit ? offset + limit : null,
  });
});

app.openapi(getRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const job = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!job) throw new NotFoundError("Job", id);
  return c.json(toDto(job));
});

app.openapi(createRoute_, async (c) => {
  return c.json(toDto(await createJob(c.req.valid("json"), c)), 201);
});

export function createRoutineJob(input: z.input<typeof CreateJobSchema>, routine: Routine) {
  return createJob(CreateJobSchema.parse(input), null, routine);
}

async function createJob(
  body: z.output<typeof CreateJobSchema>,
  c: Context | null,
  routine?: Routine,
) {
  const db = getDb();
  assertValidCron(body.trigger_type, body.cron_expr);
  const action =
    body.action ?? (body.command ? { type: "command" as const, command: body.command } : null);
  if (!action) throw new ValidationError("Choose a job action");
  assertHeartbeat(action, body.project_id, body.name, body.trigger_type, body.notify_on);
  assertFactoryJobTarget(action, body.project_id ?? null, body.trigger_type);
  assertReadOnlyEnforced(action);
  assertAgentDestination(action, body.settings, body.environment);
  if (
    action.type === "task" &&
    action.flow_name &&
    !readFlow(action.flow_name, projectFolder(body.project_id))
  )
    throw new ValidationError("Configured task flow does not exist");
  if (body.command && (action.type !== "command" || action.command !== body.command))
    throw new ValidationError("Command conflicts with action configuration");
  assertNotDigestCommand(action.type === "command" ? action.command : undefined);
  const bindings = body.webhooks ?? [];
  if (bindings.length && body.trigger_type !== "webhook")
    throw new ValidationError("Webhook connections require the webhook trigger");
  validateJobWebhooks(bindings, body.project_id ?? null);
  assertJobNameFree(c?.req.header("X-ORC-Session"), body.name);
  const now = new Date();
  const id = ulid();

  withTx((tx) => {
    tx.insert(jobs)
      .values({
        id,
        name: body.name,
        system_routine: routine ?? null,
        description: body.description,
        command: action.type === "command" ? action.command : "",
        action,
        trigger_type: body.trigger_type,
        enabled: body.enabled,
        cron_expr: body.cron_expr,
        watch_path: body.watch_path,
        timeout_secs: body.timeout_secs,
        max_retries: body.max_retries,
        overlap: body.overlap,
        notify_on: body.notify_on,
        settings: body.settings,
        environment: prepareEnvironment(body.environment),
        env_vars: body.env_vars,
        working_dir: body.working_dir || null,
        project_id: body.project_id,
        created_at: now,
        updated_at: now,
      })
      .run();

    saveJobWebhooks(id, bindings);
  });

  const job = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!job) throw new Error("Expected job to exist after write");
  syncJob(job);
  recordAudit(c, {
    action: "job.created",
    subject_ids: [id],
    project_id: job.project_id ?? null,
    snapshot: {
      name: job.name,
      trigger_type: job.trigger_type,
      enabled: job.enabled,
      action_type: action.type,
    },
  });
  return job;
}

app.openapi(updateRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const existing = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!existing) throw new NotFoundError("Job", id);
  assertDigestJobUpdate(existing.command, body);
  if (
    existing.command === PICKUP_COMMAND &&
    Object.keys(body).some((k) => k !== "enabled" && k !== "cron_expr")
  )
    throw new ValidationError("Only the pickup schedule and enabled state can be changed");
  assertNotDigestCommand(body.command);

  const action =
    body.action ??
    (body.command
      ? { type: "command" as const, command: body.command }
      : (existing.action ?? { type: "command" as const, command: existing.command }));
  if (
    body.command &&
    body.action &&
    (body.action.type !== "command" || body.action.command !== body.command)
  )
    throw new ValidationError("Command conflicts with action configuration");
  if (body.action?.type === "command") assertNotDigestCommand(body.action.command);
  if (
    action.type === "task" &&
    action.flow_name &&
    !readFlow(
      action.flow_name,
      projectFolder(body.project_id !== undefined ? body.project_id : existing.project_id),
    )
  )
    throw new ValidationError("Configured task flow does not exist");
  if (body.action !== undefined) assertReadOnlyEnforced(action);
  assertAgentDestination(
    action,
    body.settings ?? existing.settings,
    body.environment ?? existing.environment,
  );
  const bindings = body.webhooks ?? readJobWebhooks(id);
  validateJobWebhooks(
    bindings,
    body.project_id !== undefined ? body.project_id : (existing.project_id ?? null),
  );
  if (body.name !== undefined) assertJobNameFree(c.req.header("X-ORC-Session"), body.name, id);
  const effectiveTrigger = body.trigger_type ?? existing.trigger_type;
  assertHeartbeat(
    action,
    body.project_id === undefined ? existing.project_id : body.project_id,
    body.name ?? existing.name,
    effectiveTrigger,
    body.notify_on ?? existing.notify_on,
    id,
  );
  assertFactoryJobTarget(
    action,
    body.project_id === undefined ? existing.project_id : body.project_id,
    effectiveTrigger,
    id,
  );
  const effectiveCron =
    body.cron_expr !== undefined ? body.cron_expr : (existing.cron_expr ?? undefined);
  assertValidCron(effectiveTrigger, effectiveCron);

  const webhooksBefore = JSON.stringify(readJobWebhooks(id));
  withTx((tx) => {
    tx.update(jobs)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.command !== undefined || body.action !== undefined
          ? { action, command: action.type === "command" ? action.command : "" }
          : {}),
        ...(body.trigger_type !== undefined ? { trigger_type: body.trigger_type } : {}),
        ...(body.cron_expr !== undefined ? { cron_expr: body.cron_expr } : {}),
        ...(body.watch_path !== undefined ? { watch_path: body.watch_path } : {}),
        ...(body.timeout_secs !== undefined ? { timeout_secs: body.timeout_secs } : {}),
        ...(body.max_retries !== undefined ? { max_retries: body.max_retries } : {}),
        ...(body.overlap !== undefined ? { overlap: body.overlap } : {}),
        ...(body.notify_on !== undefined ? { notify_on: body.notify_on } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.settings !== undefined ? { settings: body.settings } : {}),
        ...(body.environment !== undefined
          ? {
              environment: prepareEnvironment(body.environment, existing.environment ?? []),
              env_vars: null,
            }
          : {}),
        ...(body.env_vars !== undefined ? { env_vars: body.env_vars } : {}),
        ...(body.working_dir !== undefined ? { working_dir: body.working_dir || null } : {}),
        ...(body.project_id !== undefined ? { project_id: body.project_id } : {}),
        updated_at: new Date(),
      })
      .where(eq(jobs.id, id))
      .run();

    if (body.webhooks !== undefined || body.trigger_type !== undefined)
      saveJobWebhooks(id, effectiveTrigger === "webhook" ? bindings : []);
  });

  const updated = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!updated) throw new Error("Expected job to exist after write");
  syncJob(updated);
  const diff = diffSummary(existing, body, updated);
  if (JSON.stringify(readJobWebhooks(id)) !== webhooksBefore) diff.changed.push("webhooks");
  if (diff.changed.length)
    recordAudit(c, {
      action: "job.updated",
      subject_ids: [id],
      project_id: updated.project_id ?? null,
      note: updated.name,
      snapshot: diff,
    });
  return c.json(toDto(updated));
});

app.openapi(deleteRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const existing = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!existing) throw new NotFoundError("Job", id);
  const reason = systemJobReason(existing);
  if (reason) throw new ValidationError(reason);
  deleteJob(id);
  unscheduleJob(id);
  recordAudit(c, {
    action: "job.deleted",
    subject_ids: [id],
    project_id: existing.project_id ?? null,
    snapshot: { name: existing.name, trigger_type: existing.trigger_type },
  });
  return new Response(null, { status: 204 });
});

app.openapi(triggerRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const { sync, wait_secs } = c.req.valid("query");
  const job = await db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  if (!job) throw new NotFoundError("Job", id);
  if (job.trigger_type === "task")
    throw new ValidationError("A task trigger needs an eligible task");

  const runId = ulid();
  await db.insert(job_runs).values({
    id: runId,
    job_id: id,
    status: "pending",
    trigger_by: "api",
    created_at: new Date(),
  });

  const execution = executeJob({ jobId: id, runId, triggerBy: "api" }).catch((err) =>
    logger.error(
      `Background execution failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
  if (!sync) return c.json({ run_id: runId }, 202);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    execution.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), wait_secs * 1000);
    }),
  ]);
  clearTimeout(timer);
  const run = await db.query.job_runs.findFirst({ where: eq(job_runs.id, runId) });
  if (!run) throw new NotFoundError("JobRun", runId);
  if (!finished || run.status === "pending" || run.status === "running")
    return c.json({ run_id: runId, status: run.status }, 202);
  return c.json(
    {
      run_id: runId,
      status: run.status,
      exit_code: run.exit_code,
      error_msg: run.error_msg,
      stdout: run.stdout,
      stderr: run.stderr,
      result: parseJsonOutput(run.stdout),
    },
    200,
  );
});

app.openapi(runsRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const { limit } = c.req.valid("query");
  const rows = await db.query.job_runs.findMany({
    where: eq(job_runs.job_id, id),
    limit,
    orderBy: [desc(job_runs.created_at)],
  });
  return c.json({ runs: await Promise.all(rows.map(runToDto)) });
});

app.openapi(
  createRoute({
    method: "get",
    path: "/jobs/{id}/runs/{runId}/session",
    tags: ["Jobs"],
    summary: "Resolve the native agent conversation created by this run",
    request: { params: z.object({ id: z.string(), runId: z.string() }) },
    responses: {
      200: {
        description: "Discovered native session, or null if the provider did not retain one",
        content: {
          "application/json": { schema: z.object({ session_id: z.string().nullable() }) },
        },
      },
    },
  }),
  async (c) => {
    const { id, runId } = c.req.valid("param");
    const run = await getDb().query.job_runs.findFirst({
      where: and(eq(job_runs.id, runId), eq(job_runs.job_id, id)),
    });
    if (!run) throw new NotFoundError("Job run", runId);
    const session = run.session_id
      ? await getDb().query.gateway_sessions.findFirst({
          where: eq(gateway_sessions.id, run.session_id),
        })
      : null;
    if (!session?.runtime_session_id) return c.json({ session_id: null });
    return c.json({
      session_id: await discoverJobSession(
        session.backend,
        session.runtime_session_id,
        session.execution_host ?? null,
      ),
    });
  },
);

app.openapi(runLogsRoute, async (c) => {
  const db = getDb();
  const { id, runId } = c.req.valid("param");
  const { stream, limit } = c.req.valid("query");

  const run = await db.query.job_runs.findFirst({
    where: eq(job_runs.id, runId),
  });
  if (!run || run.job_id !== id) throw new NotFoundError("JobRun", runId);

  const rows = await db.query.job_run_logs.findMany({
    where: stream
      ? and(eq(job_run_logs.run_id, runId), eq(job_run_logs.stream, stream))
      : eq(job_run_logs.run_id, runId),
    limit,
    orderBy: [asc(job_run_logs.ts)],
  });

  return c.json({
    logs: rows.map((l) => ({ ...l, ts: l.ts.toISOString() })),
  });
});

export { app as jobsRouter };
