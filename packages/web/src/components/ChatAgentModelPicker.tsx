import { ASSISTANT_ID, type ComposerProfile, NATIVE_CHAT_AGENTS } from "@orcai/core/chat";
import { agentLabel } from "@orcai/core/coding-agents";
import { ulid } from "@orcai/core/ids";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import { AgentModelPicker } from "@/components/AgentModelPicker";
import { permissionMenu } from "@/components/ChatPermissionSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { providerSelection } from "@/hooks/chat-provider-config";
import { useAgentCapabilities } from "@/hooks/useAgentCapabilities";
import { useComposerPreferences, useEnabledAgents, useProviders } from "@/hooks/useAgents";
import { useChat } from "@/hooks/useChat";
import { useSsh } from "@/hooks/useSsh";
import {
  agentEffort,
  agentEffortChoices,
  agentEffortValue,
  effectivePermissionMode,
  liveEffortChoices,
  permissionModes,
  permissionText,
  withAgentEffort,
  withPermissionMode,
} from "@/lib/composer-chips";
import { folderHistory } from "@/lib/folder-history";
import { isRemoteHost } from "@/lib/host-labels";
import { modelCatalogQuery } from "@/lib/model-catalog-query";
import { cn } from "@/lib/utils";

const profileChip =
  "inline-flex min-h-8 items-center px-2 text-xs hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus max-sm:min-h-11 pointer-coarse:min-h-11";

export function ChatAgentModelPicker() {
  const chat = useChat();
  const { config, setConfig, streaming, thread, ready, workspace } = chat;
  const { data: ssh } = useSsh();
  const [savingModel, setSavingModel] = useState(false);
  // A new chat asks the server for models on the host it will actually run on.
  const picked = workspace?.host === undefined ? (ssh?.host ?? null) : workspace.host;
  const remote = isRemoteHost(picked);
  const host = remote ? null : picked;
  const cwd =
    thread || remote ? undefined : (workspace?.cwd ?? folderHistory(host).last).trim() || undefined;
  const agents = Array.from(new Set([...useEnabledAgents(), config.agent]));
  const providerSettings = useProviders();
  const providers =
    providerSettings.data?.providers.filter(
      (profile) => profile.enabled || profile.id === config.providerId,
    ) ?? [];
  const selectedProvider = providers.find(
    (profile) => profile.id === (config.providerId ?? config.agent),
  );
  const catalog = useQuery({
    queryKey: [
      "chat-models",
      config.agent,
      config.providerId,
      providerSettings.data?.revision,
      thread?.id ?? [host, cwd],
      config.agent === "codex" && thread ? config.agentOptions.codex : undefined,
    ],
    queryFn: () =>
      api.chat.models(config.agent, thread?.id, thread ? undefined : host, cwd, config.providerId),
    enabled: ready,
    ...modelCatalogQuery,
    // Reuse a healthy thread catalog on return. Warnings and refreshes stay stale.
    refetchOnMount: true,
  });
  const choices = new Map((catalog.data?.models ?? []).map((entry) => [entry.id, entry.label]));
  for (const entry of config.models.filter((entry) => entry.agent === config.agent))
    if (!choices.has(entry.id)) choices.set(entry.id, entry.id);
  if (config.model && !choices.has(config.model)) choices.set(config.model, config.model);
  const runtimeModel = thread?.runtimeModel?.trim() || "";
  if (runtimeModel && !choices.has(runtimeModel)) choices.set(runtimeModel, runtimeModel);
  const warning = catalog.isError
    ? "Models could not be loaded. Saved and custom models are available."
    : catalog.data?.warning;
  const catalogDefault = catalog.data?.models.find((entry) => entry.isDefault);
  const defaultModelLabel =
    !thread && catalogDefault ? `Agent default (${catalogDefault.label})` : "Agent default";
  const modelName = choices.get(config.model) || config.model || defaultModelLabel;
  const effortValue = agentEffortValue(config);
  const capabilities = useAgentCapabilities(config.agent, thread);
  // OpenCode's effort levels are model-dependent: the session reports them live,
  // and the model catalog probes them for a chat that has not started yet.
  const effortsFor = (model: string) => {
    if (config.agent === "opencode")
      return liveEffortChoices(capabilities?.effortChoices ?? catalog.data?.effortChoices);
    const models = catalog.data?.models ?? [];
    const entry = models.find((item) => item.id === model);
    return agentEffortChoices(
      config.agent,
      entry && (entry.efforts ?? (models.some((item) => item.efforts) ? [] : undefined)),
    );
  };
  const effortChoices = effortsFor(config.model);
  const staleEffort =
    config.agent !== "opencode" &&
    !!effortValue &&
    !!catalog.data?.models.some((item) => item.id === config.model) &&
    !effortChoices.some((choice) => choice.value === effortValue);
  const effort = staleEffort ? null : agentEffort(config);
  useEffect(() => {
    if (!staleEffort || streaming || thread?.assistant) return;
    const next = withAgentEffort(config, "");
    setConfig(next);
    const options = next.agentOptions[config.agent];
    if (thread && options) void chat.applyAgentOptions(config.agent, options).catch(() => {});
  }, [staleEffort, streaming, config, setConfig, thread, chat]);
  const name = selectedProvider?.name ?? agentLabel(config.agent);
  const started = !!thread || streaming;
  const navigate = useNavigate();
  const preferences = useComposerPreferences();
  const favorites = new Set(
    preferences.favorites.filter((entry) => entry.agent === config.agent).map((entry) => entry.id),
  );
  const [naming, setNaming] = useState<{ name: string; id?: string; replace?: boolean } | null>(
    null,
  );
  const modes = permissionModes(capabilities);
  function applyProfile(profile: ComposerProfile): void {
    const provider = providers.find((item) => item.id === profile.providerId);
    const providerId = provider?.id;
    const base = provider
      ? providerSelection(config, undefined, provider).config
      : { ...config, agent: profile.agent, providerId: undefined };
    let next = withAgentEffort({ ...base, model: profile.model }, profile.effort);
    if (profile.permissionMode) next = withPermissionMode(next, profile.permissionMode);
    const options = next.agentOptions[profile.agent];
    if (
      started &&
      (profile.agent !== config.agent ||
        (providerId ?? profile.agent) !== (config.providerId ?? config.agent))
    ) {
      chat.startAgentConversation(
        profile.agent,
        providerId,
        profile.model,
        options,
        profile.permissionMode,
      );
      return;
    }
    void chat.changePermissions(next);
    if (thread && options) void chat.applyAgentOptions(profile.agent, options).catch(() => {});
  }
  const mode = effectivePermissionMode(config);
  // A profile is "selected" only while every value it carries still matches the
  // composer; any later model/effort/permission change drops the label back to
  // the model. Ambiguous duplicates fall back to the model name.
  const matchingProfiles = preferences.profiles.filter(
    (profile) =>
      profile.agent === config.agent &&
      (profile.providerId ?? profile.agent) === (config.providerId ?? config.agent) &&
      profile.model === config.model &&
      profile.effort === effortValue &&
      (!profile.permissionMode || profile.permissionMode === mode),
  );
  const activeProfile = matchingProfiles.length === 1 ? matchingProfiles[0] : undefined;
  const currentSettings = {
    agent: config.agent,
    ...(config.providerId ? { providerId: config.providerId } : {}),
    model: config.model,
    effort: effortValue,
    ...(modes.includes(mode) ? { permissionMode: mode } : {}),
  };
  const profileSummary = (profile: Omit<ComposerProfile, "id" | "name">) =>
    [
      agentLabel(profile.agent),
      profile.model || "Agent default",
      profile.effort,
      profile.permissionMode &&
        permissionText(
          profile.permissionMode,
          profile.agent === config.agent ? capabilities : undefined,
        ).label,
    ]
      .filter(Boolean)
      .join(" · ");
  function saveProfile(form: { name: string; id?: string; replace?: boolean }): void {
    const name = form.name.trim();
    preferences.save((current) => {
      const saved = current.composer_profiles ?? [];
      const existing = saved.find((item) => item.id === form.id);
      const profile: ComposerProfile =
        existing && !form.replace
          ? { ...existing, name }
          : { id: existing?.id ?? ulid(), name, ...currentSettings };
      return {
        composer_profiles: existing
          ? saved.flatMap((item) =>
              item.id === profile.id ? [profile] : item.name === name ? [] : [item],
            )
          : [...saved.filter((item) => item.name !== name), profile].slice(-50),
      };
    });
    setNaming(null);
  }
  const assistant = !!thread?.assistant;
  const builtin = thread?.assistant?.id === ASSISTANT_ID;
  const fixedModel = capabilities?.modelSelection === false;
  const modelsDisabled = !ready || fixedModel || savingModel || (streaming && !thread);

  const assistantNote = builtin
    ? "Switching providers keeps this chat and sends prior context to the new provider on your next message. Model, effort and permissions reset to defaults."
    : "Agent and effort are managed in Settings → Assistant. Model changes apply to the next turn.";
  const note = assistant
    ? assistantNote
    : fixedModel
      ? `${name} picks its own model here.${thread ? " Changing agent starts a new session." : ""}`
      : streaming
        ? "Model changes apply to the next response. Switch providers or change effort after this response finishes."
        : thread
          ? "Switching to another account of the same agent continues this chat with your prior context. Changing agent starts a new session. Model and effort changes apply to the next turn."
          : config.agent === "opencode" && !effortChoices.length
            ? "Effort levels load from the agent when the session starts."
            : undefined;
  return (
    <AgentModelPicker
      composer
      preferenceError={preferences.error?.message}
      permissions={
        assistant
          ? undefined
          : permissionMenu(config, capabilities, streaming, chat.changePermissions)
      }
      agent={config.agent}
      agentName={name}
      providers={
        builtin
          ? providers.filter((item) => item.enabled && NATIVE_CHAT_AGENTS.includes(item.agent))
          : assistant
            ? providers.filter((item) => item === selectedProvider)
            : providers
      }
      providerId={config.providerId}
      onProvider={(id) => {
        const profile = providers.find((item) => item.id === id);
        if (!profile || id === (config.providerId ?? config.agent)) return false;
        if (streaming || savingModel) return false;
        if (builtin) {
          setSavingModel(true);
          void chat.selectProvider(profile).finally(() => setSavingModel(false));
          return false;
        }
        if (thread && profile.agent === config.agent) {
          // Same adapter: keep this conversation and let the server rebuild the
          // native session on the next turn with the new account.
          chat.selectProvider(profile);
          return false;
        }
        if (started) {
          chat.startAgentConversation(profile.agent, id, profile.model, profile.options);
          return true;
        }
        chat.selectProvider(profile);
        return false;
      }}
      favorites={favorites}
      onFavorite={(model) =>
        preferences.save((current) => {
          const saved = current.favorite_models ?? [];
          const pinned = saved.some((entry) => entry.agent === config.agent && entry.id === model);
          return {
            favorite_models: pinned
              ? saved.filter((entry) => entry.agent !== config.agent || entry.id !== model)
              : [...saved, { agent: config.agent, id: model }].slice(-100),
          };
        })
      }
      onProviderSettings={(id) =>
        navigate(
          `/settings?settingsSection=agents&agentsTab=providers&provider=${encodeURIComponent(id)}`,
        )
      }
      footer={
        assistant
          ? undefined
          : (close) => (
              <div data-testid="chat-profiles">
                <div className="flex flex-wrap items-center gap-1 px-1">
                  {preferences.profiles.map((profile) => (
                    <span
                      key={profile.id}
                      className="inline-flex min-w-0 items-center overflow-hidden rounded-md border border-border"
                    >
                      <button
                        type="button"
                        data-testid={`chat-profile-${profile.id}`}
                        aria-current={activeProfile?.id === profile.id ? "true" : undefined}
                        disabled={!ready || streaming}
                        title={profileSummary(profile)}
                        onClick={() => {
                          applyProfile(profile);
                          close();
                        }}
                        className={cn(
                          profileChip,
                          "min-w-0 truncate",
                          activeProfile?.id === profile.id && "bg-surface-highest text-on-surface",
                        )}
                      >
                        {profile.name}
                      </button>
                      <button
                        type="button"
                        data-testid={`chat-profile-edit-${profile.id}`}
                        aria-label={`Edit profile ${profile.name}`}
                        aria-pressed={naming?.id === profile.id}
                        onClick={() => setNaming({ name: profile.name, id: profile.id })}
                        className={`${profileChip} border-l border-border text-muted-foreground aria-pressed:bg-surface-highest`}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`chat-profile-delete-${profile.id}`}
                        aria-label={`Delete profile ${profile.name}`}
                        onClick={() =>
                          preferences.save((current) => ({
                            composer_profiles: (current.composer_profiles ?? []).filter(
                              (item) => item.id !== profile.id,
                            ),
                          }))
                        }
                        className={`${profileChip} border-l border-border text-muted-foreground`}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  {naming === null ? (
                    <button
                      type="button"
                      data-testid="chat-profile-new"
                      onClick={() => setNaming({ name: "" })}
                      className={`${profileChip} gap-1 rounded-md text-muted-foreground`}
                    >
                      <Plus size={12} aria-hidden="true" />
                      Save current
                    </button>
                  ) : (
                    <form
                      className="flex w-full min-w-0 flex-wrap gap-1"
                      onSubmit={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (naming.name.trim()) saveProfile(naming);
                      }}
                    >
                      <Input
                        data-testid="chat-profile-name"
                        aria-label="Profile name"
                        placeholder="Profile name"
                        autoFocus
                        maxLength={60}
                        value={naming.name}
                        onChange={(event) => setNaming({ ...naming, name: event.target.value })}
                        onKeyDown={(event) => {
                          if (event.key !== "Escape") return;
                          event.preventDefault();
                          event.stopPropagation();
                          setNaming(null);
                        }}
                        className="min-w-0 flex-1"
                      />
                      <Button
                        type="submit"
                        data-testid="chat-profile-save"
                        disabled={!naming.name.trim()}
                        className="min-h-8 px-2"
                      >
                        Save
                      </Button>
                      {naming.id && (
                        <label className="flex min-h-8 w-full min-w-0 items-center gap-2 px-1 text-xs text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11">
                          <input
                            type="checkbox"
                            data-testid="chat-profile-replace"
                            checked={!!naming.replace}
                            onChange={(event) =>
                              setNaming({ ...naming, replace: event.target.checked })
                            }
                          />
                          <span className="min-w-0 truncate">
                            Use current: {profileSummary(currentSettings)}
                          </span>
                        </label>
                      )}
                    </form>
                  )}
                </div>
              </div>
            )
      }
      selectedModel={config.model}
      displayModelLabel={modelName}
      profileName={activeProfile?.name}
      agents={assistant ? [config.agent] : agents}
      choices={choices}
      descriptions={
        new Map(
          (catalog.data?.models ?? []).flatMap((entry) =>
            entry.description ? [[entry.id, entry.description] as const] : [],
          ),
        )
      }
      ready={ready && !savingModel}
      streaming={streaming}
      modelsDisabled={modelsDisabled}
      defaultModelLabel={defaultModelLabel}
      onOpen={() => {
        if (!catalog.isFetching && (catalog.isStale || catalog.isError)) void catalog.refetch();
      }}
      fetching={catalog.isFetching || catalog.data?.refreshing === true}
      warning={warning}
      accessibleSummary={`${modelName}${effort ? `, ${effort} effort` : ""}`}
      note={note}
      started={started}
      onAgent={(agent) => {
        if (assistant) return false;
        if (agent === config.agent) return false;
        if (started) {
          chat.startAgentConversation(agent);
          return true;
        }
        setConfig({ ...config, agent, providerId: undefined, model: "" });
        return false;
      }}
      onModel={(model) => {
        setSavingModel(true);
        void chat.changeModel(model).finally(() => setSavingModel(false));
      }}
      hasEfforts={(model) => !assistant && effortsFor(model).length > 0}
      efforts={assistant ? [] : effortChoices}
      effort={effortValue}
      onEffort={(value) => {
        const next = withAgentEffort(config, value);
        setConfig(next);
        // Persist on the conversation right away; a send also carries the options,
        // so a failed save still applies on the next message.
        const options = next.agentOptions[config.agent];
        if (thread && options) void chat.applyAgentOptions(config.agent, options).catch(() => {});
      }}
    />
  );
}
