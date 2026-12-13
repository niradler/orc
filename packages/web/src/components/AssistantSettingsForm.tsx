import type { AssistantSettings } from "@orc/core/chat";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useProviders } from "@/hooks/useAgents";

const assistantSettingsKey = ["assistant-settings"];
const ASSISTANT_AGENTS = ["claude", "codex"];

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
  const choices =
    providers.data?.providers.filter(
      (profile) => profile.enabled && ASSISTANT_AGENTS.includes(profile.agent),
    ) ?? [];
  const providerMissing =
    settings.providerId && !choices.some((profile) => profile.id === settings.providerId);
  const number = (
    key: "idleSeconds" | "handoffPercent" | "burstPercent" | "handoffTokens",
    value: string,
  ) => setDraft({ ...settings, [key]: Number(value) });
  return (
    <>
      <Field
        id={`${prefix}-provider`}
        label="Provider"
        help="Automatic prefers the first enabled Claude provider, then Codex. A restricted tool list requires Claude."
      >
        <select
          id={`${prefix}-provider`}
          value={settings.providerId ?? ""}
          data-testid={`${prefix}-provider`}
          className="block min-h-11 w-full rounded-md border border-border bg-surface px-2 text-base md:min-h-9 md:text-sm"
          onChange={(event) => setDraft({ ...settings, providerId: event.target.value || null })}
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
            Enable a Claude or Codex provider
          </Link>
        )}
      </Field>
      <Field
        id={`${prefix}-permission`}
        label="Permission mode"
        help="For Claude this limits job and worker permissions. For Codex it controls approvals and shell access. Bypass allows an unsandboxed shell."
      >
        <select
          id={`${prefix}-permission`}
          value={settings.permissionMode}
          data-testid={`${prefix}-permission-mode`}
          className="block min-h-11 w-full rounded-md border border-border bg-surface px-2 text-base md:min-h-9 md:text-sm"
          onChange={(event) =>
            setDraft({
              ...settings,
              permissionMode: event.target.value as AssistantSettings["permissionMode"],
            })
          }
        >
          <option value="default">Default (ask)</option>
          <option value="acceptEdits">Accept edits</option>
          <option value="auto">Auto</option>
          <option value="bypassPermissions">Bypass permissions</option>
          <option value="plan">Plan</option>
        </select>
      </Field>
      <Field
        id={`${prefix}-model`}
        label="Model"
        help="Leave blank to use the default model for this provider."
      >
        <Input
          id={`${prefix}-model`}
          data-testid={`${prefix}-model`}
          placeholder="Provider default"
          value={settings.model}
          onChange={(event) => setDraft({ ...settings, model: event.target.value })}
        />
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
