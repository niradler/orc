import { z } from "zod";
import { AgentInstanceIdSchema } from "./chat.js";

export const HeartbeatSchema = z
  .strictObject({
    owner: AgentInstanceIdSchema,
    time_zone: z
      .string()
      .max(80)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, "Use an IANA time zone")
      .default("UTC"),
    start_hour: z.number().int().min(0).max(23).default(9),
    end_hour: z.number().int().min(1).max(24).default(18),
    daily_limit: z.number().int().min(0).max(50).default(3),
    cooldown_hours: z.number().int().min(1).max(720).default(24),
  })
  .refine((p) => p.start_hour !== p.end_hour, "Choose distinct working hours");
export type Heartbeat = z.infer<typeof HeartbeatSchema>;

export const StandingGoalSchema = z
  .strictObject({
    kind: z.enum(["achieve", "maintain", "follow_up"]),
    criteria: z.string().trim().min(1).max(1000),
    next_step: z.string().trim().min(1).max(1000),
    review_at: z.string().datetime({ offset: true }).optional(),
    review_hours: z.number().int().min(1).max(8760).default(24),
    autonomy: z.enum(["observe", "suggest", "execute"]).default("suggest"),
    watch_task: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "Same-project evidence task. Execute completes the tracking task only when this task is done.",
      ),
    max_offers: z.number().int().min(1).max(100).default(5),
  })
  .refine((s) => s.autonomy !== "execute" || !!s.watch_task, "Execute requires a watched task");
export type StandingGoal = z.infer<typeof StandingGoalSchema>;
export const StandingDecisionSchema = z.enum([
  "pause",
  "resume",
  "complete",
  "decline",
  "reopen",
  "abandon",
]);
export type StandingDecision = z.infer<typeof StandingDecisionSchema>;
