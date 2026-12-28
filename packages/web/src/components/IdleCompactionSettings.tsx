import {
  IDLE_COMPACTION_DEFAULTS,
  type IdleCompactionPolicy,
  IdleCompactionPolicySchema,
} from "@orcai/core/chat";
import { ChevronRight } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const limits = [
  { name: "min_cached_tokens", label: "Minimum cached tokens", min: 1024, max: 2_000_000 },
  { name: "idle_seconds", label: "Minimum idle time (seconds)", min: 10, max: 3600 },
  { name: "lead_seconds", label: "Lead time before expiry (seconds)", min: 15, max: 600 },
] as const;

export function IdleCompactionSettings({ initial }: { initial: IdleCompactionPolicy }) {
  const [draft, setDraft] = useState({ ...IDLE_COMPACTION_DEFAULTS, ...initial });
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setFeedback("");
    setError("");
    try {
      const policy =
        draft.mode === "off" ? { mode: "off" as const } : IdleCompactionPolicySchema.parse(draft);
      const saved = await api.settings.save({
        idle_compaction: policy,
      });
      setDraft({ ...IDLE_COMPACTION_DEFAULTS, ...saved.idle_compaction });
      setFeedback("Idle compaction settings saved.");
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Could not save idle compaction settings.",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      aria-labelledby="idle-compaction-title"
      className="space-y-3 border-t border-border py-4"
      data-testid="idle-compaction-settings"
      onSubmit={(event) => void save(event)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Label
            id="idle-compaction-title"
            htmlFor="idle-compaction-mode"
            className="text-base font-medium"
          >
            Idle compaction
          </Label>
          <HelpPopover label="Idle compaction" testId="idle-compaction-help">
            Local Claude chats can compact before the prompt cache expires. Observe logs eligible
            chats. Automatic mode uses provider tokens. Provider and project overrides take
            precedence.
          </HelpPopover>
        </div>
        <select
          id="idle-compaction-mode"
          data-testid="idle-compaction-mode"
          className="min-h-11 w-full rounded-md border border-control-border bg-background px-3 text-base sm:w-auto sm:text-sm"
          value={draft.mode}
          onChange={(event) =>
            setDraft({
              ...draft,
              mode: event.target.value as NonNullable<IdleCompactionPolicy["mode"]>,
            })
          }
        >
          <option value="off">Off</option>
          <option value="observe">Observe</option>
          <option value="auto">Automatic (experimental)</option>
        </select>
      </div>
      {draft.mode !== "off" && (
        <details className="group">
          <summary
            data-testid="idle-compaction-advanced"
            className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 rounded text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8 [&::-webkit-details-marker]:hidden"
          >
            <ChevronRight aria-hidden size={14} className="group-open:rotate-90" />
            Advanced
          </summary>
          <div className="mt-2 grid gap-3 sm:grid-cols-3">
            {limits.map(({ name, label, min, max }) => (
              <div key={name} className="min-w-0 space-y-1.5">
                <Label htmlFor={`idle-compaction-${name}`}>{label}</Label>
                <Input
                  id={`idle-compaction-${name}`}
                  data-testid={`idle-compaction-${name}`}
                  type="number"
                  min={min}
                  max={max}
                  required
                  className="min-h-11 w-full text-base sm:text-sm"
                  value={Number.isFinite(draft[name]) ? draft[name] : ""}
                  onChange={(event) => setDraft({ ...draft, [name]: event.target.valueAsNumber })}
                />
              </div>
            ))}
          </div>
        </details>
      )}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="outline"
          className="min-h-11"
          data-testid="idle-compaction-save"
          disabled={saving}
        >
          {saving ? "Saving…" : "Save idle compaction"}
        </Button>
        {feedback && (
          <p
            role="status"
            data-testid="idle-compaction-saved"
            className="text-sm text-muted-foreground"
          >
            {feedback}
          </p>
        )}
      </div>
    </form>
  );
}
