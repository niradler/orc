import { agentDefinition } from "./agent-instance-files.js";
import { readAgent } from "./agent-service.js";
import { type AssistantSettings, AssistantSettingsSchema } from "./chat.js";
import { loadConfig } from "./config.js";
import { ValidationError } from "./errors.js";
import { readProviderSettings } from "./provider-service.js";

export const BUILTIN_PROFILE = "orc-assistant/assistant";

export function resolveAssistantSettings(id: string): AssistantSettings {
  const definition = agentDefinition(id);
  if (!definition && id !== "assistant")
    throw new ValidationError("Unknown persistent agent instance.");
  if (
    definition &&
    id !== "assistant" &&
    definition.profile !== BUILTIN_PROFILE &&
    !readAgent(definition.profile, definition.scope)
  ) {
    throw new ValidationError(
      "Agent profile unavailable. Install the referenced package or profile first.",
    );
  }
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
