import { z } from "zod";
import { GithubPullUrlSchema } from "./github-sync.js";

export const monitorDefaults = {
  monitor_retention_days: 7,
  monitor_event_limit: 100,
  monitor_log_limit_mb: 10,
} as const;

export const monitorPreferenceFields = {
  monitor_retention_days: z.number().int().min(1).max(3650).optional(),
  monitor_event_limit: z.number().int().min(1).max(10000).optional(),
  monitor_log_limit_mb: z.number().int().min(1).max(1024).optional(),
};

const id = z.string().trim().min(1).max(200);
const events = ["checks_failed", "review", "conflict", "closed"] as const;

const external = [
  z.strictObject({
    kind: z.literal("github_pr"),
    url: GithubPullUrlSchema,
    events: z
      .array(z.enum(events))
      .min(1)
      .max(events.length)
      .refine((values) => new Set(values).size === values.length, "Choose each event once")
      .default([...events]),
  }),
  z.strictObject({ kind: z.literal("job_run"), run_id: id }),
] as const;

export const commandOptions = {
  command: z
    .string()
    .trim()
    .min(1)
    .max(16000)
    .refine((value) => !value.includes("\0")),
  cwd: z.string().trim().min(1).max(4096).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  match: z.array(z.string().min(1).max(128)).min(1).max(16).optional(),
  events: z
    .array(z.enum(["completed", "failed", "timeout"]))
    .min(1)
    .max(3)
    .optional(),
};
const command = z.strictObject({ kind: z.literal("command"), ...commandOptions });
const storedCommand = command
  .omit({ command: true, cwd: true, label: true })
  .extend({ job_id: z.string().regex(/^[0-9a-z]{4,64}$/) });
export const MonitorSourceSchema = z.discriminatedUnion("kind", [...external, storedCommand]);
export const MonitorCreateFields = z.strictObject({
  session_id: id,
  timeout_secs: z
    .number()
    .int()
    .min(1)
    .max(30 * 86400),
  delivery: z.enum(["notify", "queue"]).optional(),
  interval_secs: z.number().int().min(30).max(86400).optional(),
});
export const MonitorCreateSchema = MonitorCreateFields.extend({
  source: z.discriminatedUnion("kind", [...external, command]),
}).refine((x) => x.source.kind !== "command" || x.interval_secs === undefined, {
  message: "Commands are managed automatically",
  path: ["interval_secs"],
});

export const monitorInputs = {
  command: command.omit({ kind: true }),
  github_pr: external[0].omit({ kind: true }),
  job_run: external[1].omit({ kind: true }),
};

const timestamp = z.number().int().nonnegative();
export const MonitorSchema = MonitorCreateFields.extend({
  source: MonitorSourceSchema,
  delivery: z.enum(["notify", "queue"]),
  interval_secs: z.number().int().positive(),
  id,
  label: z.string().max(200).nullable(),
  project_id: id.nullable(),
  state: z.enum(["active", "failed", "interrupted", "stop_failed", "fired", "stopped", "expired"]),
  checks: z.number().int().nonnegative(),
  last_error: z.string().nullable(),
  last_event: z.string().nullable(),
  last_check_at: timestamp.nullable(),
  next_check_at: timestamp.nullable(),
  expires_at: timestamp,
  created_at: timestamp,
});

export type MonitorCreate = z.output<typeof MonitorCreateSchema>;
export type Monitor = z.infer<typeof MonitorSchema>;
export type MonitorSource = Monitor["source"];
