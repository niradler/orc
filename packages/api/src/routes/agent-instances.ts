import { createRoute, z } from "@hono/zod-openapi";
import { agentDefinition } from "@orcai/core/agent-instance-files";
import { AgentDefinitionSchema, AgentInventorySchema } from "@orcai/core/agent-instances";
import {
  AgentInstanceIdSchema,
  AssistantConversationSchema,
  AssistantSelectionSchema,
  ChatThreadSchema,
} from "@orcai/core/chat";
import { ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";
import {
  agentDefinitionIds,
  agentInventory,
  BUILTIN_PROFILE,
  bootstrapAssistant,
  inventoryTools,
  requireProfile,
  saveDefinition,
} from "../sessions/agent-definitions.js";
import { assistantProject, assistantProvider } from "../sessions/assistant.js";
import {
  latestAssistantThread,
  openAssistant,
  rearmAssistantHandoff,
  seedAssistant,
} from "./chat.js";

const app = createRouter();
const params = z.object({ id: AgentInstanceIdSchema });
const tags = ["Agents"];
app.use("/agent-instances/*", bodyLimit({ maxSize: 131072 }));
app.use("/agent-instances/*", async (c, next) => {
  if (c.req.header("X-ORC-Session") !== undefined)
    throw new ForbiddenError("Manage instances from the operator inventory.");
  await next();
});

export async function provisionAgents(report: (id: string) => void) {
  for (const id of agentDefinitionIds()) {
    try {
      if (id === "assistant") bootstrapAssistant();
      const definition = agentDefinition(id);
      if (!definition) throw new ValidationError("Missing definition.");
      if (id !== "assistant") requireProfile(definition.profile, definition.scope);
      await seedAssistant(assistantProject(id), id);
      if (id !== "assistant") rearmAssistantHandoff(id);
    } catch {
      report(id);
    }
  }
}

app.openapi(
  createRoute({
    method: "get",
    path: "/agent-instances",
    tags,
    responses: {
      200: {
        description: "Persistent agent inventory",
        content: { "application/json": { schema: AgentInventorySchema } },
      },
    },
  }),
  (c) => c.json(agentInventory(), 200),
);

app.openapi(
  createRoute({
    method: "put",
    path: "/agent-instances/{id}",
    tags,
    request: {
      params,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z
              .object({
                definition: AgentDefinitionSchema,
                previous: AgentDefinitionSchema.optional(),
              })
              .strict(),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Saved persistent agent",
        content: { "application/json": { schema: AgentDefinitionSchema } },
      },
    },
  }),
  async (c) => {
    const { definition, previous } = c.req.valid("json");
    const { id } = c.req.valid("param");
    if (id !== definition.id || (id === "assistant" && !previous))
      throw new ValidationError("Persistent agent identity mismatch.");
    for (const peer of definition.allowedPeers)
      if (!agentDefinition(peer)) throw new ValidationError("Unknown peer.");
    if (definition.settings.providerId) assistantProvider(definition.settings, false);
    if (id !== "assistant") {
      const profile = requireProfile(definition.profile, agentDefinition(id)?.scope ?? "");
      if (profile.source === "project" && !agentDefinition(id))
        throw new ValidationError("Choose a shared or package profile.");
      if (
        inventoryTools(profile) &&
        assistantProvider(definition.settings, false)?.agent !== "claude"
      )
        throw new ValidationError("Choose Claude to enforce this profile's tool restrictions.");
    }
    const saved = saveDefinition(definition, previous);
    await seedAssistant(assistantProject(id), id);
    return c.json(saved, 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/agent-instances/{id}/export",
    tags,
    request: { params },
    responses: {
      200: {
        description: "Portable definition without local grants, provider settings or state",
        content: { "application/json": { schema: AgentDefinitionSchema } },
      },
    },
  }),
  (c) => {
    const saved = agentDefinition(c.req.valid("param").id);
    if (!saved) throw new NotFoundError("Agent", "instance");
    const { idleSeconds, burstPercent, handoffPercent, handoffTokens } = saved.settings;
    return c.json(
      AgentDefinitionSchema.parse({
        id: saved.id,
        profile: saved.id === "assistant" ? BUILTIN_PROFILE : saved.profile,
        settings: { idleSeconds, burstPercent, handoffPercent, handoffTokens },
        rules: saved.rules,
        routines: saved.routines,
      }),
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/agent-instances/{id}/thread",
    tags,
    request: { params },
    responses: {
      200: {
        description: "Current agent conversation",
        content: { "application/json": { schema: ChatThreadSchema } },
      },
    },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    requireInstance(id);
    return c.json(latestAssistantThread(id), 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/agent-instances/{id}/conversations",
    tags,
    request: { params },
    responses: {
      200: {
        description: "Conversations, newest activity first",
        content: { "application/json": { schema: z.array(AssistantConversationSchema) } },
      },
    },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    requireInstance(id);
    return c.json(new ChatStore(getSqlite()).assistantConversations(id), 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/agent-instances/{id}/conversations",
    tags,
    request: {
      params,
      body: {
        required: true,
        content: { "application/json": { schema: AssistantSelectionSchema } },
      },
    },
    responses: {
      200: {
        description: "Selected conversation",
        content: { "application/json": { schema: ChatThreadSchema } },
      },
    },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    requireInstance(id);
    return c.json(openAssistant(id, c.req.valid("json")), 200);
  },
);

function requireInstance(id: string) {
  if (id === "assistant") return;
  const saved = agentDefinition(id);
  if (!saved) throw new NotFoundError("Agent", id);
  requireProfile(saved.profile, saved.scope);
}

export { app as agentInstancesRouter };
