import { type AssistantSettings, NATIVE_CHAT_AGENTS } from "@orc/core/chat";
import { agentLabel } from "@orc/core/coding-agents";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAgentCapabilities } from "@/hooks/useAgentCapabilities";
import { useProviders } from "@/hooks/useAgents";
import {
  agentEffortChoices,
  liveEffortChoices,
  type PermissionMode,
  permissionModes,
  permissionText,
} from "@/lib/composer-chips";
import { modelCatalogQuery } from "@/lib/model-catalog-query";

const assistantSettingsKey = ["assistant-settings"];
const LEGACY_ASSISTANT_AGENTS = ["claude", "codex"];
const CUSTOM_MODEL = "__custom__";
const selectControl =
  "block min-h-11 w-full rounded-md border border-border bg-surface px-2 text-base md:min-h-9 md:text-sm";

function Field({
  id,
  label,
  help,
  children,
}: {
  id: string;
  label: string;
  help: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>{label}</Label>
        <HelpPopover label={label} testId={`${id}-help`}>
          {help}
        </HelpPopover>
      </div>
      {children}
    </div>
  );
}

export function AssistantSettingsForm() {
  const queryClient = useQueryClient();
  const saved = useQuery({ queryKey: assistantSettingsKey, queryFn: api.settings.assistant.get });
  const [draft, setDraft] = useState<AssistantSettings | null>(null);
  const settings = draft ?? saved.data?.settings;
  const save = useMutation({
    mutationFn: api.settings.assistant.save,
    onSuccess: (value) => {
      queryClient.setQueryData(assistantSettingsKey, value);
      void queryClient.invalidateQueries({ queryKey: ["agent-instances"] });
      setDraft(null);
    },
  });
  if (saved.isError)
    return (
      <p role="alert" className="text-error">
        {saved.error.message}
      </p>
    );
  if (!settings) return <OrcLoader label="Loading Assistant settings…" />;
  return (
    <form
      data-testid="assistant-settings"
      className="max-w-xl space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(settings);
      }}
    >
      <AgentSettingsFields settings={settings} setDraft={setDraft} />
      <div className="flex items-center gap-3">
        <Button
          type="submit"
          data-testid="assistant-settings-save"
          disabled={!draft || save.isPending}
        >
          Save changes
        </Button>
        {save.isSuccess && !draft && (
          <span role="status" className="text-sm">
            Saved
          </span>
        )}
      </div>
      {save.isError && (
        <p role="alert" className="text-sm text-error">
          {save.error.message}
        </p>
      )}
    </form>
  );
}

export function AgentSettingsFields({
  prefix = "assistant",
  settings,
  setDraft,
}: {
  prefix?: string;
  settings: AssistantSettings;
  setDraft: (value: AssistantSettings) => void;
}) {
  const providers = useProviders();
  const [customModel, setCustomModel] = useState(false);
  const enabled = providers.data?.providers.filter((profile) => profile.enabled) ?? [];
  const selectedProvider = settings.providerId
    ? enabled.find((profile) => profile.id === settings.providerId)
    : undefined;
  const agent =
    settings.agent ??
    selectedProvider?.agent ??
    enabled.find((profile) => profile.agent === "claude")?.agent ??
    enabled.find((profile) => profile.agent === "codex")?.agent ??
    "claude";
  const choices = enabled.filter((profile) =>
    settings.agent
      ? profile.agent === settings.agent
      : LEGACY_ASSISTANT_AGENTS.includes(profile.agent),
  );
  const providerMissing =
    settings.providerId && !enabled.some((profile) => profile.id === settings.providerId);
  const catalog = useQuery({
    queryKey: ["chat-models", agent, settings.providerId, providers.data?.revision],
    queryFn: () =>
      api.chat.models(agent, undefined, undefined, undefined, settings.providerId ?? undefined),
    ...modelCatalogQuery,
  });
  const capabilities = useAgentCapabilities(agent);
  const models = catalog.data?.models ?? [];
  const modelWarning = catalog.isError
    ? "Models could not be loaded. Saved and custom models are available."
    : catalog.data?.warning;
  const modelEntry = models.find((model) => model.id === settings.model);
  const modelEfforts =
    modelEntry && (modelEntry.efforts ?? (models.some((model) => model.efforts) ? [] : undefined));
  const efforts =
    agent === "opencode"
      ? liveEffortChoices(capabilities?.effortChoices ?? catalog.data?.effortChoices)
      : agentEffortChoices(agent, modelEfforts);
  const modes = permissionModes(capabilities);
  const permissionChoices = Array.from(
    new Set<PermissionMode>([
      ...(modes.length ? modes : (["default"] as PermissionMode[])),
      settings.permissionMode,
    ]),
  );
  const number = (
    key: "idleSeconds" | "handoffPercent" | "burstPercent" | "handoffTokens",
    value: string,
  ) => setDraft({ ...settings, [key]: Number(value) });
  return (
    <>
      <Field
        id={`${prefix}-agent`}
        label="Agent"
        help="Automatic prefers the first enabled Claude provider, then Codex. Pick a harness to use any enabled provider of that agent."
      >
        <select
          id={`${prefix}-agent`}
          data-testid={`${prefix}-agent`}
          className={selectControl}
          value={settings.agent ?? ""}
          onChange={(event) => {
            setCustomModel(false);
            setDraft({
              ...settings,
              agent: event.target.value || null,
              providerId: null,
              model: "",
              effort: "",
              permissionMode: "default",
            });
          }}
        >
          <option value="">Automatic</option>
          {NATIVE_CHAT_AGENTS.map((id) => (
            <option key={id} value={id}>
              {agentLabel(id)}
            </option>
          ))}
        </select>
      </Field>
      <Field
        id={`${prefix}-provider`}
        label="Provider"
        help="Automatic uses the first enabled provider for the chosen agent. Picking a provider selects its harness."
      >
        <select
          id={`${prefix}-provider`}
          value={settings.providerId ?? ""}
          data-testid={`${prefix}-provider`}
          className={selectControl}
          onChange={(event) => {
            const profile = choices.find((item) => item.id === event.target.value);
            setCustomModel(false);
            setDraft({
              ...settings,
              providerId: event.target.value || null,
              agent: profile ? profile.agent : settings.agent,
              model: "",
              effort: "",
              permissionMode: "default",
            });
          }}
        >
          <option value="">Automatic</option>
          {choices.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
          {providerMissing && (
            <option value={settings.providerId ?? ""}>Unavailable provider</option>
          )}
        </select>
        {providers.isError && (
          <p role="alert" className="text-sm text-error">
            {providers.error.message}
          </p>
        )}
        {providers.isSuccess && !choices.length && (
          <Link className="text-sm underline" to="/settings?settingsSection=agents">
            Enable a provider
          </Link>
        )}
      </Field>
      <Field
        id={`${prefix}-model`}
        label="Model"
        help="Pick a listed model, or choose Custom model to enter an id. Provider default uses the provider's own model."
      >
        <select
          id={`${prefix}-model`}
          data-testid={`${prefix}-model`}
          className={selectControl}
          value={customModel ? CUSTOM_MODEL : settings.model}
          onChange={(event) => {
            const value = event.target.value;
            if (value === CUSTOM_MODEL) {
              setCustomModel(true);
              return;
            }
            setCustomModel(false);
            setDraft({ ...settings, model: value });
          }}
        >
          <option value="">Provider default</option>
          {settings.model && !models.some((model) => model.id === settings.model) && (
            <option value={settings.model}>{settings.model}</option>
          )}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
          <option value={CUSTOM_MODEL}>Custom model…</option>
        </select>
        {customModel && (
          <Input
            id={`${prefix}-model-custom`}
            data-testid={`${prefix}-model-custom`}
            placeholder="Custom model id"
            value={settings.model}
            onChange={(event) => setDraft({ ...settings, model: event.target.value })}
          />
        )}
        {modelWarning && <p className="text-sm text-muted-foreground">{modelWarning}</p>}
      </Field>
      <Field
        id={`${prefix}-effort`}
        label="Effort"
        help="Reasoning effort for the chosen agent and model. Agent default leaves it to the adapter."
      >
        <select
          id={`${prefix}-effort`}
          data-testid={`${prefix}-effort`}
          className={selectControl}
          value={settings.effort}
          disabled={!efforts.length}
          onChange={(event) => setDraft({ ...settings, effort: event.target.value })}
        >
          <option value="">{efforts.length ? "Agent default" : "Not adjustable"}</option>
          {efforts.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </Field>
      <Field
        id={`${prefix}-permission`}
        label="Permission mode"
        help="Limits what the agent may do without approval. The available modes depend on the chosen agent."
      >
        <select
          id={`${prefix}-permission`}
          value={settings.permissionMode}
          data-testid={`${prefix}-permission-mode`}
          className={selectControl}
          onChange={(event) =>
            setDraft({
              ...settings,
              permissionMode: event.target.value as AssistantSettings["permissionMode"],
            })
          }
        >
          {permissionChoices.map((mode) => (
            <option key={mode} value={mode}>
              {permissionText(mode, capabilities).label}
            </option>
          ))}
        </select>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          id={`${prefix}-idle`}
          label="Idle seconds"
          help="After the context passes the handoff percent, the agent writes its handoff once the conversation has been idle this long. The next message then starts a fresh session."
        >
          <Input
            id={`${prefix}-idle`}
            data-testid={`${prefix}-idle`}
            type="number"
            min={5}
            max={86400}
            required
            value={settings.idleSeconds}
            onChange={(event) => number("idleSeconds", event.target.value)}
          />
        </Field>
        <Field
          id={`${prefix}-handoff`}
          label="Handoff %"
          help="Context use, as a percent of the model's window, at which an idle agent hands off to a fresh session."
        >
          <Input
            id={`${prefix}-handoff`}
            data-testid={`${prefix}-handoff`}
            type="number"
            min={1}
            max={100}
            required
            value={settings.handoffPercent}
            onChange={(event) => number("handoffPercent", event.target.value)}
          />
        </Field>
        <Field
          id={`${prefix}-burst`}
          label="Burst %"
          help="Context use at which the agent hands off right after the current turn, without waiting for idle time."
        >
          <Input
            id={`${prefix}-burst`}
            data-testid={`${prefix}-burst`}
            type="number"
            min={1}
            max={100}
            required
            value={settings.burstPercent}
            onChange={(event) => number("burstPercent", event.target.value)}
          />
        </Field>
        <Field
          id={`${prefix}-handoff-tokens`}
          label="Handoff tokens"
          help="Hands off at this many context tokens if reached before Handoff %. Burst at twice this."
        >
          <Input
            id={`${prefix}-handoff-tokens`}
            data-testid={`${prefix}-handoff-tokens`}
            type="number"
            min={10000}
            step={1000}
            required
            value={settings.handoffTokens}
            onChange={(event) => number("handoffTokens", event.target.value)}
          />
        </Field>
      </div>
    </>
  );
}
