import { createHash } from "node:crypto";
import {
  ASSISTANT_ID,
  type AssistantSettings,
  AssistantSettingsSchema,
  type ChatThread,
} from "@orc/core/chat";
import { loadConfig, updateGlobalConfig } from "@orc/core/config";
import { ValidationError } from "@orc/core/errors";
import { providerEffectiveHome, readProviderSettings } from "@orc/core/provider-service";
import { getSqlite } from "@orc/db/client";

export function assistantSettings() {
  return {
    id: ASSISTANT_ID as typeof ASSISTANT_ID,
    settings: AssistantSettingsSchema.parse(loadConfig().assistant ?? {}),
  };
}

export function saveAssistantSettings(settings: AssistantSettings) {
  if (settings.providerId) assistantProvider(settings, false);
  updateGlobalConfig((config) => {
    config.assistant = settings;
  });
  return assistantSettings();
}

function assistantProvider(settings: AssistantSettings, mock: boolean) {
  const { providers } = readProviderSettings();
  const supported = providers.filter(
    (provider) => ["claude", "pi"].includes(provider.agent) && provider.enabled,
  );
  const profile = settings.providerId
    ? supported.find((provider) => provider.id === settings.providerId)
    : (supported.find((provider) => provider.id === "claude") ?? supported[0]);
  if (!profile && !mock)
    throw new ValidationError("Choose an enabled Claude or Pi provider in Settings → Assistant.");
  return profile;
}

export function assistantLaunch(thread: ChatThread, mock: boolean) {
  const { settings } = assistantSettings();
  const provider = assistantProvider(settings, mock);
  const model = settings.model || provider?.model || "";
  const config = {
    agent: provider?.agent ?? "claude",
    providerId: provider?.id ?? "claude",
    model,
    system: settings.system,
    models: [],
    autoApprove: false,
    mcp: thread.projectId && (settings.knowledge || settings.memory) ? "orc" : "native",
    permissionMode: "default",
    sendWhileRunning: "queue",
    agentOptions: {},
  } as const;
  const launch = createHash("sha256")
    .update(
      JSON.stringify([
        config,
        provider && providerEffectiveHome(provider),
        settings.knowledge,
        settings.memory,
      ]),
    )
    .digest("hex");
  return { config: { ...config, models: [] }, launch };
}

export function activeAssistantProject(id: string) {
  return getSqlite()
    .query<{ id: string; name: string }, [string]>(
      "SELECT id, name FROM projects WHERE id = ? AND status = 'active'",
    )
    .get(id);
}
