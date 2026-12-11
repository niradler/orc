import { z } from "zod";
import { GithubPullUrlSchema } from "./github-sync.js";

const id = z.string().trim().min(1).max(200);
const events = ["checks_failed", "review", "conflict", "closed"] as const;

export const MonitorSourceSchema = z.discriminatedUnion("kind", [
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
  z.strictObject({
    kind: z.literal("background_job"),
    job_id: z.string().regex(/^[0-9A-Za-z_-]{4,64}$/),
  }),
]);

export const MonitorCreateSchema = z.strictObject({
  session_id: id,
  source: MonitorSourceSchema,
  delivery: z.enum(["notify", "wake"]).default("notify"),
  interval_secs: z.number().int().min(30).max(86_400).default(60),
  ttl_secs: z
    .number()
    .int()
    .min(30)
    .max(30 * 86_400)
    .default(86_400),
  max_checks: z.number().int().min(1).max(10_000).default(1_000),
});

const timestamp = z.number().int().nonnegative();
export const MonitorSchema = MonitorCreateSchema.extend({
  id,
  project_id: id.nullable(),
  state: z.enum(["active", "paused", "fired", "stopped", "expired"]),
  checks: z.number().int().nonnegative(),
  last_error: z.string().nullable(),
  last_event: z.string().nullable(),
  last_check_at: timestamp.nullable(),
  next_check_at: timestamp.nullable(),
  expires_at: timestamp,
  created_at: timestamp,
});

export type MonitorCreate = z.input<typeof MonitorCreateSchema>;
export type Monitor = z.infer<typeof MonitorSchema>;
export type MonitorSource = Monitor["source"];
