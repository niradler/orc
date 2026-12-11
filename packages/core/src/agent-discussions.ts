import { z } from "zod";
import { AgentInstanceIdSchema } from "./chat.js";

export const DISCUSSION_TURNS = 12;
export const DISCUSSION_QUOTE_LIMIT = 5500;
const members = z
  .array(AgentInstanceIdSchema)
  .min(2)
  .max(4)
  .refine((ids) => new Set(ids).size === ids.length, "Select distinct participants");
const index = z.number().int().min(0).lt(DISCUSSION_TURNS);
export const DiscussionPromptSchema = z
  .object({
    members,
    speaker: AgentInstanceIdSchema,
    prompt: z.string().trim().min(1).max(1800),
    quote: index.optional(),
    index,
  })
  .strict()
  .refine((turn) => turn.members.includes(turn.speaker), "Select a participant to answer");
export type DiscussionPrompt = z.infer<typeof DiscussionPromptSchema>;
export const DiscussionSummarySchema = z.object({
  id: z.uuid(),
  members,
  title: z.string(),
});
export const DiscussionSchema = DiscussionSummarySchema.extend({
  turns: z.array(
    z.object({
      speaker: AgentInstanceIdSchema,
      prompt: z.string(),
      quote: index.optional(),
      status: z.enum(["pending", "completed", "unavailable", "mixed", "failed"]),
      reply: z.string().optional(),
    }),
  ),
});
export type Discussion = z.infer<typeof DiscussionSchema>;
export type DiscussionSummary = z.infer<typeof DiscussionSummarySchema>;
