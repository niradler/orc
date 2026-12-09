import type { AssistantSettings } from "@orc/core/chat";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useProviders } from "@/hooks/useAgents";

const assistantSettingsKey = ["assistant-settings"];

export function AssistantSettingsForm() {
  const queryClient = useQueryClient();
  const saved = useQuery({ queryKey: assistantSettingsKey, queryFn: api.settings.assistant.get });
  const providers = useProviders();
  const [draft, setDraft] = useState<AssistantSettings | null>(null);
  const settings = draft ?? saved.data?.settings;
  const save = useMutation({
    mutationFn: api.settings.assistant.save,
    onSuccess: (value) => {
      queryClient.setQueryData(assistantSettingsKey, value);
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
  const choices =
    providers.data?.providers.filter(
      (profile) => profile.enabled && ["claude", "pi"].includes(profile.agent),
    ) ?? [];
  const providerMissing =
    settings.providerId && !choices.some((profile) => profile.id === settings.providerId);
  return (
    <form
      className="max-w-xl space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(settings);
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="assistant-provider">Provider</Label>
        <select
          id="assistant-provider"
          value={settings.providerId ?? ""}
          data-testid="assistant-provider"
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
            Enable a Claude or Pi provider
          </Link>
        )}
      </div>
      <div className="space-y-2">
        <Label htmlFor="assistant-model">Model</Label>
        <Input
          id="assistant-model"
          placeholder="Provider default"
          value={settings.model}
          onChange={(event) => setDraft({ ...settings, model: event.target.value })}
        />
      </div>
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Label htmlFor="assistant-system">System prompt</Label>
          <HelpPopover label="system prompt">
            Changes apply on the next message. The Assistant keeps the conversation and starts a new
            provider context when its settings change.
          </HelpPopover>
        </div>
        <textarea
          id="assistant-system"
          rows={5}
          maxLength={20000}
          value={settings.system}
          className="block w-full rounded-md border border-border bg-surface p-2 text-base md:text-sm"
          onChange={(event) => setDraft({ ...settings, system: event.target.value })}
        />
      </div>
      <fieldset>
        <legend className="mb-1 text-sm font-medium">Project tools</legend>
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <input
            type="checkbox"
            checked={settings.knowledge}
            onChange={(event) => setDraft({ ...settings, knowledge: event.target.checked })}
          />
          Search and cite knowledge
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <input
            type="checkbox"
            checked={settings.memory}
            onChange={(event) => setDraft({ ...settings, memory: event.target.checked })}
          />
          Read project memories
        </label>
      </fieldset>
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!draft || save.isPending}>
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
