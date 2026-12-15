import { ChatAgentOptionsSchema, chatRuntime } from "@orcai/core/chat-options";
import {
  agentLabel,
  CODING_AGENTS,
  supportsManualCompaction,
  supportsModelDiscovery,
  usesDirectAcp,
} from "@orcai/core/coding-agents";
import { ulid } from "@orcai/core/ids";
import {
  type ProviderProfile,
  type ProviderSettings,
  ProviderSettingsSchema,
  providerCompactionRange,
  providerSecretName,
} from "@orcai/core/providers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "@/api/client";
import { AgentIcon } from "@/components/AgentIcon";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { CHAT_PREFERENCES_KEY } from "@/hooks/chat-contract";
import { PROVIDER_SETTINGS_KEY, useProviders, WORKSPACE_PREFERENCES_KEY } from "@/hooks/useAgents";
import { modelCatalogQuery } from "@/lib/model-catalog-query";

function nativeConfigAgent(agent: string): boolean {
  return agent === "opencode" || agent === "cursor";
}

function optionsText(profile: ProviderProfile): string {
  return JSON.stringify(
    profile.options?.runtime === "claude-sdk" || profile.options?.runtime === "pi"
      ? profile.options.options
      : ((profile.options && "args" in profile.options ? profile.options.args : undefined) ??
          (["claude-sdk", "pi"].includes(chatRuntime(profile.agent)) ? {} : [])),
    null,
    2,
  );
}
function accountSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "account"
  );
}
function homeFor(agent: string, value: string): string | null {
  if (!["claude", "codex", "pi", "cursor"].includes(agent)) return null;
  return `~/.orc/agents/${agent}/${accountSlug(value)}`;
}
export function AgentSettings() {
  const client = useQueryClient();
  const query = useProviders();
  const [draft, setDraft] = useState<ProviderSettings | null>(null);
  const [params] = useSearchParams();
  const [editing, setEditing] = useState(() => params.get("provider") ?? "");
  const [optionDrafts, setOptionDrafts] = useState<Record<string, string>>({});
  const [optionErrors, setOptionErrors] = useState<Record<string, string>>({});
  const [environmentKeys, setEnvironmentKeys] = useState<Record<string, string[]>>({});
  const [newOpen, setNewOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [name, setName] = useState("");
  const [agent, setAgent] = useState("claude");
  const [custom, setCustom] = useState("");
  const [separate, setSeparate] = useState(false);
  const [newError, setNewError] = useState("");
  const settings = draft ?? query.data;
  const profile =
    settings?.providers.find((item) => item.id === (editing || settings.default_provider_id)) ??
    settings?.providers[0];
  const compactionRange = profile && providerCompactionRange(profile.agent);
  const compactionLabel =
    profile?.agent === "opencode" ? "Compaction buffer (tokens)" : "Auto-compact after (tokens)";
  const selectedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (profile?.id)
      selectedButton.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [profile?.id]);
  const validation = settings ? ProviderSettingsSchema.safeParse(settings) : null;
  const dirty =
    !!settings &&
    (JSON.stringify(settings) !== JSON.stringify(query.data) ||
      Object.values(optionErrors).some(Boolean));
  const afterSave = async (saved: ProviderSettings) => {
    client.setQueryData(PROVIDER_SETTINGS_KEY, saved);
    setDraft(null);
    setOptionDrafts({});
    setOptionErrors({});
    localStorage.removeItem(CHAT_PREFERENCES_KEY);
    await Promise.all([
      client.invalidateQueries({ queryKey: WORKSPACE_PREFERENCES_KEY }),
      client.invalidateQueries({ queryKey: ["provider-accounts"] }),
      client.invalidateQueries({ queryKey: ["terminal-launchers"] }),
      client.invalidateQueries({ queryKey: ["terminals"] }),
      client.invalidateQueries({ queryKey: ["chat-models"] }),
      client.invalidateQueries({ queryKey: ["usage-quotas"] }),
    ]);
    window.dispatchEvent(new Event("orc-chat-settings-changed"));
  };
  const save = useMutation({
    mutationFn: (value: ProviderSettings) => api.settings.providers.save(value),
    onSuccess: afterSave,
  });
  const chooseDefault = useMutation({
    mutationFn: (value: ProviderSettings) => api.settings.providers.save(value),
    onSuccess: afterSave,
  });
  const busy = query.isFetching || query.isError || save.isPending || chooseDefault.isPending;
  const accounts = useQuery({
    queryKey: ["provider-accounts", query.data?.revision],
    queryFn: api.settings.providers.accounts,
    enabled: !!query.data,
  });
  const account = accounts.data?.accounts.find((item) => item.provider_id === profile?.id);
  const duplicateAccounts =
    accounts.data?.accounts.filter((item) => item.duplicate_of !== null) ?? [];
  const duplicateName = account?.duplicate_of
    ? accounts.data?.accounts.find((item) => item.provider_id === account.duplicate_of)?.name
    : null;
  const quotas = useQuery({
    queryKey: ["usage-quotas"],
    queryFn: () => api.settings.usageQuotas(),
    enabled: false,
  });
  const quota = quotas.data?.accounts.find(
    (entry) =>
      (entry.provider_id && entry.provider_id === profile?.id) ||
      (!entry.provider_id && entry.provider === profile?.agent),
  );
  const accountFor = (id: string) =>
    accounts.data?.accounts.find((entry) => entry.provider_id === id);
  const homeVariable =
    profile?.agent === "claude"
      ? "CLAUDE_CONFIG_DIR"
      : profile?.agent === "codex"
        ? "CODEX_HOME"
        : profile?.agent === "pi"
          ? "PI_CODING_AGENT_DIR"
          : profile?.agent === "cursor"
            ? "CURSOR_CONFIG_DIR"
            : null;
  const suggestedHome = profile ? homeFor(profile.agent, profile.name) : null;
  const defaultHome =
    profile?.agent === "claude"
      ? "~/.claude"
      : profile?.agent === "pi"
        ? "~/.pi/agent"
        : profile?.agent === "cursor"
          ? "~/.cursor"
          : "~/.codex";
  const identity =
    account?.status === "signed_in"
      ? [account.label ?? "Signed in", account.plan, account.organization]
          .filter(Boolean)
          .join(" · ")
      : account?.status === "signed_out"
        ? "Not signed in in this directory"
        : null;
  const catalog = useQuery({
    queryKey: ["provider-models", profile?.id, query.data?.revision],
    queryFn: () =>
      api.chat.models(profile?.agent ?? "codex", undefined, undefined, undefined, profile?.id),
    enabled: !!profile && !dirty && supportsModelDiscovery(profile.agent),
    ...modelCatalogQuery,
  });
  function patch(change: Partial<ProviderProfile>, rowKeys?: string[]): void {
    if (!settings || !profile) return;
    const environment = change.environment;
    if (environment)
      setEnvironmentKeys((current) => ({
        ...current,
        [profile.id]:
          rowKeys ??
          environment.map(
            (_, index) =>
              current[profile.id]?.[index] ??
              profile.environment[index]?.name ??
              crypto.randomUUID(),
          ),
      }));
    save.reset();
    setDraft({
      ...settings,
      providers: settings.providers.map((item) =>
        item.id === profile.id ? { ...item, ...change } : item,
      ),
    });
  }
  function discard(): void {
    setDraft(null);
    setOptionDrafts({});
    setOptionErrors({});
    save.reset();
  }
  function create(): void {
    if (!settings) return;
    const adapter = agent === "other" ? custom.trim().toLowerCase() : agent;
    if (!name.trim() || !/^[a-z][a-z0-9-]{0,31}$/.test(adapter)) {
      setNewError("Enter a name and a valid adapter.");
      return;
    }
    if (settings.providers.some((item) => item.name.toLowerCase() === name.trim().toLowerCase())) {
      setNewError("Choose a unique provider name.");
      return;
    }
    const next: ProviderProfile = {
      id: ulid().toLowerCase(),
      name: name.trim(),
      agent: adapter,
      enabled: true,
      executable: "",
      ...(separate ? { home: homeFor(adapter, name.trim()) ?? "" } : {}),
      model: "",
      environment: [],
    };
    setDraft({ ...settings, providers: [...settings.providers, next] });
    setEditing(next.id);
    setNewOpen(false);
    setName("");
    setCustom("");
    setSeparate(false);
    save.reset();
  }
  function removeProvider(): void {
    if (!settings || !profile || settings.providers.length <= 1) return;
    const id = profile.id;
    const remaining = settings.providers.filter((item) => item.id !== id);
    const nextDefault =
      settings.default_provider_id === id
        ? (remaining.find((item) => item.enabled) ?? remaining[0]).id
        : settings.default_provider_id;
    const without = <T,>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
    save.reset();
    setDraft({ ...settings, providers: remaining, default_provider_id: nextDefault });
    setOptionDrafts(without);
    setOptionErrors(without);
    setEnvironmentKeys(without);
    setEditing(nextDefault);
    setDeleteOpen(false);
  }
  function changeOptions(value: string): void {
    if (!profile) return;
    setOptionDrafts((current) => ({ ...current, [profile.id]: value }));
    try {
      const raw = JSON.parse(value);
      const runtime = chatRuntime(profile.agent);
      const options = ChatAgentOptionsSchema.parse(
        runtime === "claude-sdk" ||
          runtime === "pi" ||
          runtime === "opencode" ||
          runtime === "cursor"
          ? { runtime, options: raw }
          : { runtime, args: raw },
      );
      patch({ options });
      setOptionErrors((current) => ({ ...current, [profile.id]: "" }));
    } catch {
      setOptionErrors((current) => ({
        ...current,
        [profile.id]: "Enter valid JSON with supported options for this adapter.",
      }));
    }
  }
  return (
    <section aria-labelledby="agent-settings-title" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-1">
          <h2 id="agent-settings-title" className="text-base font-medium">
            Coding providers{" "}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {settings?.providers.filter((item) => item.enabled).length ?? 0} enabled
            </span>
          </h2>
          <HelpPopover label="Coding providers" testId="provider-help">
            Named configurations for coding agents. Existing conversations keep their selected
            provider.
          </HelpPopover>
        </div>
        <Button
          variant="outline"
          data-testid="provider-new"
          disabled={busy || (settings?.providers.length ?? 0) >= 64}
          onClick={() => {
            setNewError("");
            setSeparate(false);
            setNewOpen(true);
          }}
        >
          <Plus size={14} />
          New provider
        </Button>
      </div>
      {query.isPending && <p role="status">Loading providers...</p>}
      {query.error && (
        <div role="alert">
          <p>Providers could not be loaded.</p>
          <Button variant="ghost" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      )}
      {settings && !settings.providers.some((item) => item.enabled) && (
        <p
          role="status"
          data-testid="provider-none-enabled"
          className="text-sm text-muted-foreground"
        >
          No coding providers enabled. Install an agent, then enable it here.
        </p>
      )}
      {duplicateAccounts.length > 0 && (
        <p role="alert" data-testid="provider-account-duplicate" className="text-sm text-error">
          {duplicateAccounts
            .map(
              (item) =>
                `${item.name} uses the same login as ${
                  accounts.data?.accounts.find((entry) => entry.provider_id === item.duplicate_of)
                    ?.name ?? "another provider"
                }`,
            )
            .join(". ")}
          .
        </p>
      )}
      {settings && (
        <div className="grid items-center gap-2 sm:grid-cols-[140px_minmax(0,1fr)]">
          <Label htmlFor="provider-default">Default provider</Label>
          <select
            id="provider-default"
            data-testid="provider-default"
            className="form-control form-control-single"
            disabled={busy}
            value={settings.default_provider_id}
            onChange={(event) => {
              save.reset();
              setDraft({ ...settings, default_provider_id: event.target.value });
            }}
          >
            {settings.providers.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.enabled}>
                {item.name}
                {item.enabled ? "" : " (disabled)"}
              </option>
            ))}
          </select>
        </div>
      )}
      {settings && profile && (
        <div className="grid min-w-0 overflow-hidden rounded-md border border-border lg:grid-cols-[220px_minmax(0,1fr)]">
          <nav
            aria-label="Coding providers"
            className="flex overflow-x-auto border-b border-border lg:block lg:max-h-[36rem] lg:overflow-y-auto lg:divide-y lg:divide-border lg:border-r lg:border-b-0"
          >
            {settings.providers.map((item) => (
              <div
                key={item.id}
                className={
                  "flex min-h-11 shrink-0 items-center gap-2 px-3 lg:min-w-0 " +
                  (profile.id === item.id ? "bg-surface-highest" : "")
                }
              >
                <button
                  type="button"
                  data-testid={`provider-select-${item.id}`}
                  ref={profile.id === item.id ? selectedButton : undefined}
                  title={item.name}
                  aria-pressed={profile.id === item.id}
                  onClick={() => setEditing(item.id)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <AgentIcon agent={item.agent} decorative size={16} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{item.name}</span>
                    {["claude", "codex"].includes(item.agent) && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {accountFor(item.id)?.label ??
                          (accountFor(item.id)?.status === "signed_out"
                            ? "Not signed in"
                            : "Default account")}
                      </span>
                    )}
                  </span>
                </button>
                <label className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
                  <input
                    type="checkbox"
                    className="accent-primary"
                    aria-label={`Enable ${item.name}`}
                    data-testid={`agent-enabled-${item.id}`}
                    checked={item.enabled}
                    disabled={busy}
                    onChange={(event) => {
                      save.reset();
                      setDraft({
                        ...settings,
                        providers: settings.providers.map((entry) =>
                          entry.id === item.id
                            ? { ...entry, enabled: event.target.checked }
                            : entry,
                        ),
                      });
                    }}
                  />
                </label>
              </div>
            ))}
          </nav>
          <div data-testid="provider-editor" className="min-w-0 space-y-4 p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="provider-name">Name</Label>
                <Input
                  id="provider-name"
                  data-testid="provider-name"
                  maxLength={80}
                  value={profile.name}
                  disabled={busy}
                  onChange={(event) => patch({ name: event.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label>Adapter</Label>
                <p className="flex min-h-8 items-center gap-2 text-sm">
                  <AgentIcon agent={profile.agent} decorative size={16} />
                  {agentLabel(profile.agent)}
                  <span className="text-xs text-muted-foreground">
                    {supportsManualCompaction(profile.agent)
                      ? "native"
                      : usesDirectAcp(profile.agent)
                        ? "acp"
                        : "acpx"}
                  </span>
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="provider-use-for-new"
                disabled={
                  busy || dirty || !profile.enabled || settings.default_provider_id === profile.id
                }
                onClick={() => {
                  if (query.data)
                    chooseDefault.mutate({ ...query.data, default_provider_id: profile.id });
                }}
              >
                {settings.default_provider_id === profile.id
                  ? "Used for new sessions"
                  : "Use for new sessions"}
              </Button>
              <HelpPopover label="Default for new sessions" testId="provider-default-help">
                Save the current provider as the default for new chats and terminal launches. A
                browser picker choice still applies until provider settings are saved.
              </HelpPopover>
              {chooseDefault.error && (
                <p role="alert" className="text-xs text-error">
                  {chooseDefault.error.message}
                </p>
              )}
            </div>
            {homeVariable && (
              <div className="space-y-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="provider-home">Config directory</Label>
                    <HelpPopover label="Config directory" testId="provider-home-help">
                      The CLI's own configuration and session directory. Use one per account; ORC
                      reads the login but never stores credentials. Blank uses the host default.
                    </HelpPopover>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="provider-home-toggle"
                    disabled={busy}
                    onClick={() => patch({ home: profile.home ? "" : (suggestedHome ?? "") })}
                  >
                    {profile.home ? "Use default account" : "Use separate account"}
                  </Button>
                </div>
                <Input
                  id="provider-home"
                  data-testid="provider-home"
                  value={profile.home ?? ""}
                  placeholder={defaultHome}
                  maxLength={2048}
                  disabled={busy}
                  onChange={(event) => patch({ home: event.target.value })}
                />
                <p className="text-xs text-muted-foreground" data-testid="provider-account">
                  {identity ?? (accounts.isFetching ? "Checking account…" : "Account unavailable")}
                </p>
                {duplicateName && (
                  <p role="alert" className="text-xs text-error">
                    Same login as {duplicateName}.
                  </p>
                )}
                {account?.sign_in_command && (
                  <div className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all rounded bg-surface-highest px-2 py-1 font-mono text-xs">
                      {account.sign_in_command}
                    </code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Copy sign-in command"
                      data-testid="provider-sign-in-copy"
                      onClick={() =>
                        void navigator.clipboard.writeText(account.sign_in_command ?? "")
                      }
                    >
                      <Copy size={14} />
                    </Button>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  Sign in once with that command, then choose this provider for a session.
                </p>
              </div>
            )}
            {["claude", "codex", "opencode", "cursor", "pi"].includes(profile.agent) && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="provider-binary">Executable path</Label>
                    <HelpPopover label="Executable path" testId="provider-binary-help">
                      Optional local binary path, without arguments. Blank uses the default
                      installation. SSH uses its remote installation.
                    </HelpPopover>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="provider-use-default"
                    disabled={busy || !profile.executable}
                    onClick={() => patch({ executable: "" })}
                  >
                    Use default
                  </Button>
                </div>
                <Input
                  id="provider-binary"
                  data-testid="provider-binary"
                  value={profile.executable}
                  maxLength={2048}
                  placeholder={profile.agent}
                  disabled={busy}
                  onChange={(event) => patch({ executable: event.target.value })}
                />
              </div>
            )}
            <div className="space-y-2">
              <div className="flex items-center gap-1">
                <Label htmlFor="provider-model">Default model</Label>
                <HelpPopover label="Default model" testId="provider-model-help">
                  Leave blank for the adapter default. Explicit session models take precedence. Save
                  connection changes before loading model choices.
                </HelpPopover>
              </div>
              <Input
                id="provider-model"
                data-testid="provider-model"
                value={profile.model}
                placeholder="Adapter default"
                list="provider-model-choices"
                disabled={busy}
                onFocus={() => {
                  if (
                    !dirty &&
                    supportsModelDiscovery(profile.agent) &&
                    !catalog.isFetching &&
                    (catalog.isStale || catalog.isError)
                  )
                    void catalog.refetch();
                }}
                onChange={(event) => patch({ model: event.target.value })}
              />
              <datalist id="provider-model-choices">
                {catalog.data?.models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label}
                  </option>
                ))}
              </datalist>
              {(catalog.isFetching || catalog.data?.refreshing) && !catalog.data?.models.length && (
                <p role="status" className="text-xs text-muted-foreground">
                  Loading models…
                </p>
              )}
              {(catalog.data?.warning || catalog.isError) && (
                <p role="status" className="text-xs text-muted-foreground">
                  {catalog.data?.warning ?? "Models could not be loaded. Enter a custom model ID."}
                </p>
              )}
            </div>
            <details
              key={profile.id}
              data-testid="provider-advanced"
              className="space-y-3 border-t border-border pt-3"
            >
              <summary className="min-h-11 cursor-pointer text-sm">
                Advanced configuration{" "}
                <span className="ml-1 text-xs text-muted-foreground">
                  {profile.environment.length ? `${profile.environment.length} variables` : ""}
                </span>
              </summary>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <Label>Environment overrides</Label>
                    <HelpPopover label="Environment overrides" testId="provider-env-help">
                      Applies to launches and model discovery. Empty values clear inherited values.
                      Credential variables are encrypted and write-only. Leave a saved secret
                      untouched to preserve it; enter a value to replace it.
                    </HelpPopover>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="provider-env-add"
                    disabled={busy || profile.environment.length >= 64}
                    onClick={() =>
                      patch({
                        environment: [
                          ...profile.environment,
                          { name: "", value: "", secret: false },
                        ],
                      })
                    }
                  >
                    <Plus size={14} />
                    Add variable
                  </Button>
                </div>
                {profile.environment.map((row, index) => (
                  <div
                    key={environmentKeys[profile.id]?.[index] ?? row.name}
                    data-testid="provider-env-row"
                    className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-b border-border py-2"
                  >
                    <Input
                      aria-label="Variable name"
                      data-testid="provider-env-name"
                      value={row.name}
                      placeholder="VARIABLE_NAME"
                      maxLength={128}
                      disabled={busy || row.value === null}
                      className="font-mono text-xs"
                      onChange={(event) =>
                        patch({
                          environment: profile.environment.map((item, number) =>
                            number === index
                              ? {
                                  ...item,
                                  name: event.target.value,
                                  secret: item.secret || providerSecretName(event.target.value),
                                }
                              : item,
                          ),
                        })
                      }
                    />
                    <label className="flex min-h-11 items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={row.secret}
                        disabled={busy || providerSecretName(row.name) || row.value === null}
                        onChange={(event) =>
                          patch({
                            environment: profile.environment.map((item, number) =>
                              number === index ? { ...item, secret: event.target.checked } : item,
                            ),
                          })
                        }
                      />
                      Secret
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove variable ${row.name}`}
                      disabled={busy}
                      onClick={() =>
                        patch(
                          {
                            environment: profile.environment.filter(
                              (_, number) => number !== index,
                            ),
                          },
                          profile.environment
                            .map(
                              (item, number) => environmentKeys[profile.id]?.[number] ?? item.name,
                            )
                            .filter((_, number) => number !== index),
                        )
                      }
                    >
                      <X size={14} />
                    </Button>
                    <Input
                      aria-label={`Value for ${row.name || "variable"}`}
                      data-testid="provider-env-value"
                      type={row.secret ? "password" : "text"}
                      autoComplete="off"
                      value={row.value ?? ""}
                      placeholder={
                        row.value === null
                          ? "Saved secret - enter to replace"
                          : "Value (can be empty)"
                      }
                      maxLength={8192}
                      disabled={busy}
                      className="col-span-3"
                      onChange={(event) =>
                        patch({
                          environment: profile.environment.map((item, number) =>
                            number === index ? { ...item, value: event.target.value } : item,
                          ),
                        })
                      }
                    />
                  </div>
                ))}
              </div>
              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex items-center gap-1">
                  <Label
                    htmlFor={nativeConfigAgent(profile.agent) ? undefined : "provider-options"}
                  >
                    {nativeConfigAgent(profile.agent)
                      ? `${agentLabel(profile.agent)} configuration`
                      : "Chat launch options (JSON)"}
                  </Label>
                  <HelpPopover
                    label={
                      nativeConfigAgent(profile.agent)
                        ? `${agentLabel(profile.agent)} configuration`
                        : "Chat launch options"
                    }
                    testId="provider-options-help"
                  >
                    {profile.agent === "cursor"
                      ? "Cursor takes no ORC launch options: effort, context window and fast mode are part of the exact model id above, and the chat permission mode picks Agent or Plan. Environment rows apply to ACP and model discovery."
                      : profile.agent === "opencode"
                        ? "Configure providers and models in OpenCode on the host. Default model above overrides provider/model; env overrides apply to ACP and model discovery."
                        : chatRuntime(profile.agent) === "claude-sdk"
                          ? 'Claude SDK options, for example {"effort":"high","maxTurns":20}.'
                          : chatRuntime(profile.agent) === "pi"
                            ? 'Example: {"thinkingLevel":"high","autoCompaction":true}. Queue, retry and compaction live in Pi\'s host settings; thinking level is session-only.'
                            : chatRuntime(profile.agent) === "codex"
                              ? 'Codex arguments, for example ["-c","model_reasoning_effort=\\"high\\""].'
                              : 'ACPX arguments, for example ["--timeout","120"].'}{" "}
                    Session options override these defaults, for chat only — not terminal launches.
                  </HelpPopover>
                </div>
                {!nativeConfigAgent(profile.agent) && (
                  <Textarea
                    id="provider-options"
                    data-testid="provider-options"
                    rows={4}
                    maxLength={20000}
                    className="font-mono text-xs"
                    disabled={busy}
                    value={optionDrafts[profile.id] ?? optionsText(profile)}
                    onChange={(event) => changeOptions(event.target.value)}
                  />
                )}
                {optionErrors[profile.id] && (
                  <p role="alert" className="text-xs text-error">
                    {optionErrors[profile.id]}
                  </p>
                )}
              </div>
            </details>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <div className="flex items-center gap-1">
                <Label htmlFor={compactionRange ? "provider-compaction-tokens" : undefined}>
                  {compactionRange ? compactionLabel : "Context compaction"}
                </Label>
                <HelpPopover label="Context compaction" testId="provider-compact-help">
                  {profile.agent === "opencode"
                    ? "Tokens OpenCode keeps free before it compacts. A larger buffer compacts earlier. Leave blank to use your OpenCode config."
                    : compactionRange
                      ? "Set the context size for provider-managed compaction. The model’s context limit and the provider’s reserved headroom also apply. Leave blank to use the provider’s default."
                      : supportsManualCompaction(profile.agent)
                        ? "Compact an idle conversation from its actions or send /compact. Automatic compaction uses the agent’s own configuration."
                        : "Manual compaction is not available through this adapter."}
                </HelpPopover>
              </div>
              {compactionRange && (
                <Input
                  id="provider-compaction-tokens"
                  data-testid="provider-compaction-tokens"
                  type="number"
                  min={compactionRange.min}
                  max={compactionRange.max}
                  value={profile.context_compaction_tokens ?? ""}
                  placeholder="Provider default"
                  disabled={busy}
                  className="min-h-11 w-full sm:w-48"
                  onChange={(event) =>
                    patch({
                      context_compaction_tokens:
                        event.target.value === "" ? undefined : event.target.valueAsNumber,
                    })
                  }
                />
              )}
            </div>
            {["claude", "codex"].includes(profile.agent) && (
              <details className="space-y-2 border-t border-border pt-3">
                <summary className="min-h-11 cursor-pointer text-sm">Local account limits</summary>
                <div className="flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={quotas.isFetching}
                    onClick={() => void quotas.refetch()}
                  >
                    {quotas.isFetching ? "Checking..." : "Check limits"}
                  </Button>
                  <HelpPopover label="Local account limits" testId="provider-limits-help">
                    Local CLI account only. Gateway, Bedrock billing and SSH quotas are not
                    included.
                  </HelpPopover>
                </div>
                {quotas.isError && <p role="alert">Limits could not be loaded. Try again.</p>}
                {quota && (
                  <div data-testid="provider-limits" className="space-y-2 text-xs">
                    <p>Checked {new Date(quota.checked_at).toLocaleTimeString()}</p>
                    {quota.status !== "available" && (
                      <p>{quota.message ?? "Account limits are unavailable."}</p>
                    )}
                    {quota.windows.map((window) => (
                      <p key={window.label}>
                        {window.label}: {window.used_percent}% used
                        {window.resets_at
                          ? ` - Resets ${new Date(window.resets_at).toLocaleString()}`
                          : " - Reset time unavailable"}
                      </p>
                    ))}
                  </div>
                )}
              </details>
            )}
            <div className="flex items-center gap-1 border-t border-border pt-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="provider-delete"
                disabled={busy || settings.providers.length <= 1}
                onClick={() => setDeleteOpen(true)}
                className="text-error"
              >
                <Trash2 size={14} />
                Delete provider
              </Button>
              <HelpPopover label="Delete provider" testId="provider-delete-help">
                Removes this provider and its saved secrets when you save changes. Existing
                conversations keep their provider; new sessions need another one.
              </HelpPopover>
            </div>
          </div>
        </div>
      )}
      {validation && !validation.success && dirty && (
        <p role="alert" data-testid="provider-validation" className="text-sm text-error">
          {[...new Set(validation.error.issues.map((issue) => issue.message))].join(" ")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="agent-settings-save"
          disabled={
            busy || !dirty || !validation?.success || Object.values(optionErrors).some(Boolean)
          }
          onClick={() => {
            if (settings) save.mutate(settings);
          }}
        >
          {save.isPending ? "Saving..." : "Save changes"}
        </Button>
        {dirty && (
          <Button
            variant="ghost"
            data-testid="provider-discard"
            disabled={save.isPending}
            onClick={discard}
          >
            Discard changes
          </Button>
        )}
        {save.isSuccess && (
          <p role="status" data-testid="agent-settings-saved">
            Provider settings saved.
          </p>
        )}
        {save.error && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-error">
              {save.error.message}
            </p>
            <Button
              variant="outline"
              onClick={() => {
                discard();
                void query.refetch();
              }}
            >
              Discard draft and reload
            </Button>
          </div>
        )}
      </div>
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent>
          <div className="flex items-center gap-1">
            <DialogTitle>New provider</DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            Choose a coding-agent adapter, then configure its models and environment.
          </DialogDescription>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="provider-new-name">Provider name</Label>
              <Input
                id="provider-new-name"
                data-testid="provider-new-name"
                value={name}
                placeholder="e.g. Claude LiteLLM"
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="provider-new-adapter">Adapter</Label>
              <select
                id="provider-new-adapter"
                data-testid="provider-new-adapter"
                className="form-control form-control-single"
                value={agent}
                onChange={(event) => setAgent(event.target.value)}
              >
                {CODING_AGENTS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                    {supportsManualCompaction(item.id)
                      ? ""
                      : usesDirectAcp(item.id)
                        ? " (acp)"
                        : " (acpx)"}
                  </option>
                ))}
                <option value="other">Other acpx agent</option>
              </select>
            </div>
            {agent === "other" && (
              <div className="space-y-2">
                <Label htmlFor="provider-custom-agent">acpx agent ID</Label>
                <Input
                  id="provider-custom-agent"
                  data-testid="agent-custom"
                  value={custom}
                  placeholder="e.g. qoder"
                  onChange={(event) => setCustom(event.target.value)}
                />
              </div>
            )}
            {["claude", "codex", "pi", "cursor"].includes(agent) && (
              <div className="space-y-1">
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="provider-new-separate"
                    checked={separate}
                    onChange={(event) => setSeparate(event.target.checked)}
                  />
                  Use a separate account
                </label>
                <p className="text-xs text-muted-foreground">
                  {separate
                    ? `Sessions and login live in ${homeFor(agent, name.trim() || "account")}. Sign in there before use.`
                    : "Shares the host's default login. You can change this after creating the provider."}
                </p>
              </div>
            )}
            {newError && <p role="alert">{newError}</p>}
            <Button data-testid="provider-create" disabled={!name.trim()} onClick={create}>
              Configure provider
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {settings && profile && (
        <ConfirmDialog
          open={deleteOpen}
          title="Delete provider"
          description={`Remove "${profile.name}" and its saved secrets? Existing conversations keep this provider; new sessions need another one.${
            settings.default_provider_id === profile.id
              ? ` The default moves to "${
                  (
                    settings.providers.find((item) => item.id !== profile.id && item.enabled) ??
                    settings.providers.find((item) => item.id !== profile.id)
                  )?.name
                }".`
              : ""
          } Save changes to apply.`}
          confirmLabel="Delete"
          onConfirm={removeProvider}
          onCancel={() => setDeleteOpen(false)}
        />
      )}
    </section>
  );
}
