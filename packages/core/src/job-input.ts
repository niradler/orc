import { z } from "zod";
import { JobActionSchema, WebhookSubscriptionSchema } from "./job-actions.js";
import { JobEnvironmentSchema, JobSettingsSchema } from "./job-settings.js";
import { JobOverlapSchema, JobTriggerTypeSchema } from "./types.js";

export const MAX_JOB_RETRIES = 10;

const maxRetries = z
  .number()
  .int()
  .min(0)
  .max(MAX_JOB_RETRIES, `max_retries can be at most ${MAX_JOB_RETRIES}`);

const envVars = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string());
const notifyOn = z.enum(["never", "failure", "always"]);

export const JobCreateFieldsSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().optional(),
  command: z
    .string()
    .min(1)
    .describe("Script executed with the configured shell and host privileges.")
    .optional(),
  settings: JobSettingsSchema.optional(),
  environment: JobEnvironmentSchema.optional(),
  action: JobActionSchema.optional(),
  webhooks: z.array(WebhookSubscriptionSchema).max(30).optional(),
  trigger_type: JobTriggerTypeSchema,
  cron_expr: z.string().optional(),
  enabled: z.boolean().default(false),
  watch_path: z.string().optional(),
  timeout_secs: z.number().int().positive().optional().default(300),
  max_retries: maxRetries.optional().default(0),
  overlap: JobOverlapSchema.optional().default("skip"),
  notify_on: notifyOn.optional().default("failure"),
  env_vars: envVars.optional(),
  working_dir: z.string().optional(),
  project_id: z.string().nullable().optional(),
});

export const JobUpdateFieldsSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().optional(),
  command: z.string().min(1).optional(),
  settings: JobSettingsSchema.optional(),
  environment: JobEnvironmentSchema.optional(),
  action: JobActionSchema.optional(),
  webhooks: z.array(WebhookSubscriptionSchema).max(30).optional(),
  trigger_type: JobTriggerTypeSchema.optional(),
  cron_expr: z.string().optional(),
  watch_path: z.string().optional(),
  timeout_secs: z.number().int().positive().optional(),
  max_retries: maxRetries.optional(),
  overlap: JobOverlapSchema.optional(),
  notify_on: notifyOn.optional(),
  enabled: z.boolean().optional(),
  env_vars: envVars.optional(),
  working_dir: z.string().optional(),
  project_id: z.string().nullable().optional(),
});
