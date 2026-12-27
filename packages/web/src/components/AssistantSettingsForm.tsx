import {
  ASSISTANT_NATIVE_TOOLS,
  type AssistantSettings,
  NATIVE_CHAT_AGENTS,
} from "@orcai/core/chat";
import { agentLabel } from "@orcai/core/coding-agents";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAgentCapabilities, useToolAllowlistSupport } from "@/hooks/useAgentCapabilities";
import { useProviders } from "@/hooks/useAgents";
import { useJobs, useUpdateJob } from "@/hooks/useJobs";
import {
  agentEffortChoices,
  liveEffortChoices,
  type PermissionMode,
  permissionModes,
  permissionText,
} from "@/lib/composer-chips";
import { modelCatalogQuery } from "@/lib/model-catalog-query";

const assistantSettingsKey = ["assistant-settings"];
const CUSTOM_MODEL = "__custom__";
const selectControl =
  "block min-h-11 w-full rounded-md border border-border bg-surface px-2 text-base md:min-h-9 md:text-sm";

function Field({
  id,
  label,
  help,
  action,
  children,
}: {
  id: string;
  label: string;
  help: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>{label}</Label>
        <HelpPopover label={label} testId={`${id}-help`}>
          {help}
        </HelpPopover>
        {action}
      </div>
      {children}
    </div>
  );
}

const heartbeatIntervals = new Map([
  ["*/5 * * * *", "Every 5 minutes"],
  ["*/10 * * * *", "Every 10 minutes"],
  ["*/15 * * * *", "Every 15 minutes"],
  ["*/30 * * * *", "Every 30 minutes"],
  ["0 * * * *", "Hourly"],
  ["0 */2 * * *", "Every 2 hours"],
  ["0 */4 * * *", "Every 4 hours"],
  ["0 */6 * * *", "Every 6 hours"],
  ["0 */12 * * *", "Every 12 hours"],
  ["0 0 * * *", "Daily at midnight"],
]);

export function AssistantSettingsForm() {
  const queryClient = useQueryClient();
  const saved = useQuery({ queryKey: assistantSettingsKey, queryFn: api.settings.assistant.get });
  const [draft, setDraft] = useState<AssistantSettings | null>(null);
  const settings = draft ?? saved.data?.settings;
  const jobs = useJobs();
  const heartbeat = jobs.data?.find(
    (job) => job.action?.type === "agent" && job.action.heartbeat?.owner === "assistant",
  );
  const updateJob = useUpdateJob();
  const [schedule, setSchedule] = useState<{ enabled?: boolean; cron_expr?: string }>({});
  const cron = schedule.cron_expr ?? heartbeat?.cron_expr ?? "";
  const changedSchedule = Object.keys(schedule).length > 0;
  const dirty = !!draft || changedSchedule;
  const save = useMutation({
    mutationFn: async () => {
      if (draft) {
        const value = await api.settings.assistant.save(draft);
        queryClient.setQueryData(assistantSettingsKey, value);
        void queryClient.invalidateQueries({ queryKey: ["agent-instances"] });
        setDraft(null);
      }
      if (changedSchedule && heartbeat) {
        await updateJob.mutateAsync({ id: heartbeat.id, ...schedule });
        await jobs.refetch();
        setSchedule({});
      }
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
        save.mutate();
      }}
    >
      <fieldset className="min-w-0 space-y-4" disabled={save.isPending}>
        <AgentSettingsFields showNativeTools settings={settings} setDraft={setDraft} />
        {heartbeat ? (
          <Field
            id="assistant-heartbeat"
            label="Heartbeat interval"
            action={
              <Link
                className="ml-auto inline-flex min-h-11 items-center text-sm underline underline-offset-4 md:min-h-8"
                to={`/jobs/${heartbeat.id}?project=all`}
                data-testid="assistant-heartbeat-job"
              >
                Open job
              </Link>
            }
            help="How often ORC reviews standing goals. Checks run without a model. Quiet hours, cooldowns and outreach limits still apply. Set custom schedules in Jobs."
          >
            <div className="flex items-center gap-4">
              <select
                className={`${selectControl} min-w-0`}
                data-testid="assistant-heartbeat"
                id="assistant-heartbeat"
                value={cron}
                onChange={(event) => setSchedule({ ...schedule, cron_expr: event.target.value })}
              >
                {heartbeat.cron_expr && !heartbeatIntervals.has(heartbeat.cron_expr) && (
                  <option value={heartbeat.cron_expr}>Custom · {heartbeat.cron_expr}</option>
                )}
                {Array.from(heartbeatIntervals, ([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <Label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  data-testid="assistant-heartbeat-enabled"
                  checked={schedule.enabled ?? heartbeat.enabled}
                  onChange={(event) => setSchedule({ ...schedule, enabled: event.target.checked })}
                />
                Enabled
              </Label>
            </div>
          </Field>
        ) : jobs.isError ? (
          <p role="alert" className="text-sm text-error">
            {jobs.error.message}
          </p>
        ) : (
          jobs.isSuccess && (
            <p className="text-sm text-muted-foreground">
              No heartbeat job found.{" "}
              <Link className="underline" to="/chat?assistant=1">
                Open Assistant
              </Link>{" "}
              to initialize its jobs.
            </p>
          )
        )}
      </fieldset>
      <div className="flex items-center gap-3">
        <Button
          type="submit"
          data-testid="assistant-settings-save"
          disabled={!dirty || save.isPending || (changedSchedule && !heartbeat)}
        >
          Save changes
        </Button>
        {save.isSuccess && !dirty && (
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

function AssistantTools({
  agent,
  settings,
  setDraft,
}: {
  agent: string;
  settings: AssistantSettings;
  setDraft: (settings: AssistantSettings) => void;
}) {
  const supported = useToolAllowlistSupport(agent);
  const [open, setOpen] = useState(false);
  const tools = settings.nativeTools;
  if (!supported)
    return (
      <p data-testid="assistant-tools-unavailable" className="text-sm text-muted-foreground">
        {supported === false
          ? "This provider controls native tools. ORC cannot enforce individual tool choices."
          : "Checking native tool support…"}
      </p>
    );
  return (
    <div>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="flex min-h-11 items-center gap-2 text-sm font-medium md:min-h-9"
          data-testid="assistant-tools-toggle"
          aria-expanded={open}
          aria-controls="assistant-tools"
          onClick={() => setOpen(!open)}
        >
          Native tools{" "}
          <span className="font-normal text-muted-foreground">
            {tools.length ? `${tools.length} enabled` : "All blocked"}
          </span>
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </button>
        <HelpPopover label="Native tools" testId="assistant-tools-help">
          Choose which tools the Assistant can use directly in chat. Changes apply on the next turn.
          Clear all to keep only ORC tools. Worker sessions have separate permissions.
        </HelpPopover>
      </div>
      {tools.includes("Bash") && (
        <p className="text-xs text-muted-foreground">
          Bash can read and change files even when file tools are off.
        </p>
      )}
      <fieldset id="assistant-tools" hidden={!open} aria-label="Native tools">
        <div className="grid grid-cols-2 sm:grid-cols-3">
          {ASSISTANT_NATIVE_TOOLS.map((tool) => (
            <label
              key={tool}
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm md:min-h-9"
            >
              <input
                type="checkbox"
                className="size-4"
                data-testid={`assistant-tool-${tool}`}
                checked={tools.includes(tool)}
                onChange={(event) =>
                  setDraft({
                    ...settings,
                    nativeTools: event.target.checked
                      ? [...tools, tool]
                      : tools.filter((item) => item !== tool),
                  })
                }
              />
              {tool}
            </label>
          ))}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="assistant-tools-clear"
          disabled={!tools.length}
          onClick={() => setDraft({ ...settings, nativeTools: [] })}
        >
          Block all native tools
        </Button>
      </fieldset>
    </div>
  );
}

export function AgentSettingsFields({
  showNativeTools = false,
  prefix = "assistant",
  settings,
  setDraft,
}: {
  showNativeTools?: boolean;
  prefix?: string;
  settings: AssistantSettings;
  setDraft: (value: AssistantSettings) => void;
}) {
  const providers = useProviders();
  const [customModel, setCustomModel] = useState(false);
  const choices =
    providers.data?.providers.filter(
      (profile) => profile.enabled && NATIVE_CHAT_AGENTS.includes(profile.agent),
    ) ?? [];
  const selectedProvider = settings.providerId
    ? choices.find((profile) => profile.id === settings.providerId)
    : (choices.find((profile) => profile.agent === "claude") ??
      choices.find((profile) => profile.agent === "codex"));
  const agent = selectedProvider?.agent ?? "claude";
  const providerMissing = settings.providerId && !selectedProvider;
  const catalog = useQuery({
    queryKey: ["chat-models", agent, selectedProvider?.id, providers.data?.revision],
    queryFn: () => api.chat.models(agent, undefined, undefined, undefined, selectedProvider?.id),
    ...modelCatalogQuery,
    enabled: !!selectedProvider,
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
        id={`${prefix}-provider`}
        label="Provider"
        help="Each provider specifies its runtime. Automatic uses the first enabled Claude provider, then Codex."
      >
        <select
          id={`${prefix}-provider`}
          value={settings.providerId ?? ""}
          data-testid={`${prefix}-provider`}
          className={selectControl}
          onChange={(event) => {
            setCustomModel(false);
            setDraft({
              ...settings,
              providerId: event.target.value || null,
              model: "",
              effort: "",
              permissionMode: "default",
            });
          }}
        >
          <option value="">Automatic</option>
          {choices.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name === agentLabel(profile.agent)
                ? profile.name
                : `${profile.name} · ${agentLabel(profile.agent)}`}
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
        help="Reasoning effort for this provider and model. Leave it at the default to use the runtime setting."
      >
        <select
          id={`${prefix}-effort`}
          data-testid={`${prefix}-effort`}
          className={selectControl}
          value={settings.effort}
          disabled={!efforts.length}
          onChange={(event) => setDraft({ ...settings, effort: event.target.value })}
        >
          <option value="">{efforts.length ? "Default" : "Not adjustable"}</option>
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
        help="Limits what the agent may do without approval. The available modes depend on the provider's runtime."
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
      {showNativeTools && <AssistantTools agent={agent} settings={settings} setDraft={setDraft} />}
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
