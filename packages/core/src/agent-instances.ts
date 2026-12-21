import { z } from "zod";
import { AgentInstanceIdSchema, AssistantSettingsSchema } from "./chat.js";

import { InventoryProfileSchema } from "./session-messages.js";
export const AgentDefinitionSchema = z
  .object({
    version: z.literal(1).default(1),
    id: AgentInstanceIdSchema,
    profile: InventoryProfileSchema,
    settings: AssistantSettingsSchema.prefault({}),
    allowedPeers: z.array(AgentInstanceIdSchema).max(32).default([]),
    rules: z
      .array(
        z.enum([
          "assistant-approve-delete",
          "assistant-approve-channel-send",
          "assistant-approve-bypass-worker",
          "assistant-approve-skill-write",
          "assistant-approve-codex",
        ]),
      )
      .max(5)
      .default([]),
    routines: z
      .array(z.enum(["morning-brief", "memory-digest", "heartbeat"]))
      .max(3)
      .default([]),
  })
  .strict();
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export const AgentInventorySchema = z.object({
  folders: z.record(z.string(), z.string()),
  instances: z.array(AgentDefinitionSchema),
  invalid: z.array(z.string()),
  channelSessions: z.record(
    z.string(),
    z.array(
      z.object({ id: z.string(), title: z.string(), status: z.string(), platform: z.string() }),
    ),
  ),
});
export type AgentInventory = z.infer<typeof AgentInventorySchema>;
