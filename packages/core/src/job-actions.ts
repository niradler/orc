import { z } from "zod";
import { AgentRunSchema, optionsExceedPermissions } from "./agent-run.js";
import { agentEffortValues } from "./chat-options.js";
import { HeartbeatSchema } from "./standing-goal.js";

export const PICKUP_COMMAND = "__internal:flow-pickup__";

export const RoutineSchema = z.enum(["morning-brief", "memory-digest", "heartbeat"]);
export type Routine = z.infer<typeof RoutineSchema>;

export const MEMORY_DIGEST_PROFILE = "orc-assistant/memory-digest";
export const MEMORY_DIGEST_INSTRUCTIONS = "Review this project's memories and report the results.";
export const LEGACY_DIGEST_INSTRUCTIONS =
  "Read the memory-digest skill with skill_read and follow it exactly.";
export const DEFAULT_DIGEST_DAYS = 30;
export const NativeMemoryMode = z.enum(["off", "learn", "maintain"]);
export const MemoryDigestSchema = z.strictObject({
  stale_days: z.number().int().min(1).max(36500),
  native_mode: NativeMemoryMode.optional().describe(
    "Project-only native evidence. Omitted or off leaves native files alone. Learn verifies facts. Maintain also corrects supported Claude notes.",
  ),
});

export function legacyMemoryDigestPrompt(projectName: string) {
  return [LEGACY_DIGEST_INSTRUCTIONS, `project: ${projectName}`, "stale_days: 30"].join("\n");
}

export const LearningChangeSchema = z.strictObject({
  source: z.string().min(1).max(250),
  passage: z.string().trim().min(3).max(900),
  title: z.string().trim().min(1).max(180),
  before: z.string().max(2000),
  replacement: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(400),
});

export const JobActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command"), command: z.string().trim().min(1) }).strict(),
  z
    .strictObject({
      type: z.literal("flow"),
      learning: z
        .strictObject({
          revision: z.number().int().positive(),
          mode: z.enum(["suggest", "approve", "automatic"]).default("suggest"),
          effort: z.enum(["economical", "thorough"]).default("economical"),
          reuse_session: z.boolean().default(false),
          target: z
            .discriminatedUnion("kind", [
              z.strictObject({
                kind: z.literal("kb"),
                document_id: z.string().trim().min(1).max(128).optional(),
                kb_id: z.string().trim().min(1).max(128),
              }),
              z.strictObject({
                kind: z.literal("memory"),
                name: z.string().trim().min(1).max(128).optional(),
              }),
            ])
            .optional(),
          min_items: z.number().int().min(1).max(8).default(3),
          interval_minutes: z.number().int().min(1).max(1440).default(60),
          max_age_minutes: z.number().int().min(1).max(10080).default(1440),
          on_completion: z.boolean().default(false),
        })
        .refine(
          (l) => (l.mode === "suggest" ? !l.target : !!l.target),
          "Specify a destination only for application",
        )
        .refine(
          (l) =>
            l.mode !== "automatic" ||
            !(l.target?.kind === "memory" ? l.target.name : l.target?.document_id),
          "Editing an existing record requires approval",
        )
        .optional(),
      flow_id: z.string().trim().min(1).max(128),
      event: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .optional()
        .describe("Signal a waiting run instead of starting a new one. Requires correlation."),
      correlation: z
        .string()
        .trim()
        .max(200)
        .regex(/^[\w-]+(?:\.[\w-]+)*$/)
        .optional()
        .describe(
          "Path to a correlation value in a signed webhook body, for example deployment.id.",
        ),
    })
    .refine((action) => !action.event || !!action.correlation, {
      message: "An event target needs a correlation path",
      path: ["correlation"],
    }),
  z
    .object({
      type: z.literal("agent"),
      prompt: z.string().trim().min(1).max(100000),
      ...AgentRunSchema.shape,
      heartbeat: HeartbeatSchema.optional(),
      memory_digest: MemoryDigestSchema.optional(),
      mcp: z.enum(["none", "meta", "full", "restricted"]).optional(),
    })
    .strict()
    .superRefine((action, context) => {
      if (action.heartbeat && action.memory_digest)
        context.addIssue({ code: "custom", message: "A heartbeat cannot run a memory digest" });
      if (
        action.memory_digest?.native_mode &&
        action.memory_digest.native_mode !== "off" &&
        (action.permissions !== "read_only" || action.mcp !== "meta")
      )
        context.addIssue({
          code: "custom",
          message: "Native memory review requires Read-only tools and Meta ORC tools",
        });
      if (action.heartbeat && (action.permissions !== "read_only" || action.mcp !== "none"))
        context.addIssue({ code: "custom", message: "Heartbeat requires read_only and mcp none" });
      const efforts = action.effort
        ? agentEffortValues(action.agent === "codex-cli" ? "codex" : action.agent)
        : null;
      if (action.effort && efforts && !efforts.includes(action.effort))
        context.addIssue({
          code: "custom",
          path: ["effort"],
          message: "This agent does not support that reasoning effort.",
        });
      if (["claude-cli", "a2a", "agentapi"].includes(action.agent)) {
        if (!action.options) return;
        context.addIssue({
          code: "custom",
          path: ["options"],
          message:
            "This agent does not support job launch options. Choose Claude SDK, Codex CLI or ACPX.",
        });
      }
      if (!action.options) return;
      const runtime =
        action.agent === "claude"
          ? "claude-sdk"
          : action.agent === "pi"
            ? "pi"
            : action.agent === "codex-cli"
              ? "codex"
              : action.agent === "opencode"
                ? "opencode"
                : "acpx";
      if (action.options.runtime !== runtime)
        context.addIssue({
          code: "custom",
          path: ["options"],
          message: "Launch options do not match this agent",
        });
      if (optionsExceedPermissions(action.options, action.permissions))
        context.addIssue({
          code: "custom",
          path: ["options"],
          message: "Launch options approve more than the chosen permissions allow",
        });
    }),
  z
    .object({
      type: z.literal("task"),
      title: z.string().trim().min(1).max(200),
      body: z.string().max(100000).default(""),
      start_automatically: z.boolean().default(false),
      flow_name: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
]);
export type JobAction = z.infer<typeof JobActionSchema>;

export function upgradeJobAction(raw: unknown): JobAction | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.type !== "agent" || !("backend" in record || "auto_approve" in record))
    return raw as JobAction;
  const { backend, auto_approve, ...rest } = record;
  return {
    ...rest,
    agent: rest.agent ?? backend,
    permissions: rest.permissions ?? (auto_approve === true ? "auto" : "ask"),
  } as JobAction;
}
export const WebhookSubscriptionSchema = z
  .object({
    webhook_id: z.string().min(1).max(128),
    events: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
    actions: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  })
  .strict();
export type WebhookSubscription = z.infer<typeof WebhookSubscriptionSchema>;
