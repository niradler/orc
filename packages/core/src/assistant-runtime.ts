import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinitionSchema } from "./agent-instances.js";
import { AgentInstanceIdSchema, type AssistantSettings, AssistantSettingsSchema } from "./chat.js";
import { loadConfig } from "./config.js";
import { ValidationError } from "./errors.js";
import { orcHome } from "./home.js";
import { readProviderSettings } from "./provider-service.js";

export function safePath(parent: string, part: string) {
  const path = join(parent, part);
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new ValidationError("Linked agent paths are not supported.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return path;
}

export function agentFolder(id: string) {
  if (!AgentInstanceIdSchema.safeParse(id).success)
    throw new ValidationError("Invalid persistent agent ID.");
  return id === "assistant"
    ? safePath(orcHome(), id)
    : safePath(safePath(orcHome(), "assistants"), id);
}

export function readAgentDefinition(id: string) {
  const scope = agentFolder(id);
  const file = safePath(scope, "instance.json");
  if (!existsSync(file)) return undefined;
  try {
    if (lstatSync(file).size > 65536) throw new Error();
    const data = AgentDefinitionSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (
      data.id !== id ||
      (id === "assistant" && data.profile !== "assistant") ||
      data.allowedPeers.includes(id)
    )
      throw new Error();
    return { ...data, scope };
  } catch {
    throw new ValidationError(`Invalid instance.json for ${id}`);
  }
}

export function resolveAssistantSettings(id: string): AssistantSettings {
  const definition = readAgentDefinition(id);
  if (!definition && id !== "assistant")
    throw new ValidationError("Unknown persistent agent instance.");
  return definition?.settings ?? AssistantSettingsSchema.parse(loadConfig().assistant ?? {});
}

export function selectedAssistantProvider(settings: AssistantSettings) {
  const supported = readProviderSettings().providers.filter(
    (provider) => provider.enabled && (provider.agent === "claude" || provider.agent === "codex"),
  );
  return settings.providerId
    ? supported.find((item) => item.id === settings.providerId)
    : (supported.find((item) => item.agent === "claude") ?? supported[0]);
}
