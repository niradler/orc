import {
  SUPERVISOR_PROFILE,
  type SupervisorOptions,
  SupervisorOptionsSchema,
} from "@orcai/core/chat";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, Check, ChevronDown, ListPlus, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { HelpPopover } from "@/components/HelpPopover";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useChat } from "@/hooks/useChat";
import { useNow } from "@/hooks/useNow";

const row =
  "flex w-full min-h-11 sm:min-h-9 items-center gap-2 rounded-md px-2 text-sm hover:bg-surface-high focus-visible:outline-2 focus-visible:outline-focus";
const field =
  "min-h-11 sm:min-h-8 w-full rounded-md border border-control-border bg-background px-2 text-base sm:text-sm";
function useSupervisor() {
  const { thread, workspace, config, changePreference, streaming, activity } = useChat();
  const supported =
    !(thread ? thread.host : workspace?.host) &&
    !thread?.spawnedBy &&
    !thread?.assistant &&
    ["codex", "claude"].includes(config.agent);
  return { thread, config, changePreference, streaming, activity, supported };
}

export function SendControl({
  label,
  modes,
  disabled,
}: {
  label: string;
  modes: boolean;
  disabled: boolean;
}) {
  const { config, supported, changePreference } = useSupervisor();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  const mode = config.supervisor ? "supervisor" : config.sendWhileRunning;
  const select = async (next: "queue" | "steer" | "supervisor") => {
    setSaving(true);
    const ok = await changePreference(
      next === "supervisor"
        ? { supervisor: true }
        : { sendWhileRunning: next, ...(config.supervisor ? { supervisor: false } : {}) },
    );
    setSaving(false);
    if (ok) setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the wrapper receives holds even when Send is disabled. Keyboard actions are on Send. */}
        <span
          className="inline-flex select-none touch-manipulation"
          onContextMenu={(e) => {
            if (modes) {
              e.preventDefault();
              clear();
              setOpen(true);
            }
          }}
          onPointerDown={(e) => {
            held.current = false;
            if (!modes || e.button !== 0) return;
            clear();
            timer.current = setTimeout(() => {
              held.current = true;
              setOpen(true);
            }, 500);
          }}
          onPointerLeave={clear}
          onPointerUp={clear}
          onPointerCancel={clear}
          onClickCapture={(e) => {
            if (held.current) {
              held.current = false;
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <ActionHelp
            label={label}
            touchHelp={!modes}
            description={modes ? `${label} · Hold or right-click for send options` : label}
          >
            <button
              type="submit"
              data-testid="chat-send-button"
              aria-label={label}
              aria-haspopup={modes ? "dialog" : undefined}
              aria-expanded={modes ? open : undefined}
              onKeyDown={(e) => {
                held.current = false;
                if (
                  modes &&
                  (e.key === "ArrowDown" ||
                    e.key === "ContextMenu" ||
                    (e.shiftKey && e.key === "F10"))
                ) {
                  e.preventDefault();
                  setOpen(true);
                }
              }}
              disabled={disabled || saving}
              className="chat-send-button inline-flex min-h-8 min-w-8 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40 disabled:pointer-events-none"
            >
              {modes && mode === "supervisor" ? (
                <ShieldCheck size={18} />
              ) : modes && mode === "queue" ? (
                <ListPlus size={18} />
              ) : (
                <ArrowUp size={18} />
              )}
            </button>
          </ActionHelp>
        </span>
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="end"
        aria-label="Send options"
        data-testid="chat-send-options"
        className="w-60 p-1"
      >
        {(["steer", "queue", "supervisor"] as const).map((choice) => {
          if (choice === "supervisor" && !supported) return null;
          const Icon =
            choice === "supervisor" ? ShieldCheck : choice === "queue" ? ListPlus : ArrowUp;
          return (
            <button
              type="button"
              className={row}
              data-testid={`chat-mode-${choice}`}
              key={choice}
              aria-pressed={mode === choice}
              disabled={saving}
              onClick={() => void select(choice)}
            >
              <Icon size={16} />
              {{ steer: "Steer", queue: "Queue", supervisor: "Supervisor" }[choice]}
              {choice === mode && <Check className="ml-auto" size={15} />}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

function SupervisorEditor() {
  const { config, changePreference } = useSupervisor();
  const profiles = useQuery({ queryKey: ["agents"], queryFn: api.agents.list });
  const [draft, setDraft] = useState<SupervisorOptions>(() =>
    SupervisorOptionsSchema.parse(config.supervisorOptions ?? {}),
  );
  const [saving, setSaving] = useState(false);
  const dirty =
    JSON.stringify(draft) !==
    JSON.stringify(SupervisorOptionsSchema.parse(config.supervisorOptions ?? {}));
  const models =
    config.agent === "claude" ? ["auto", "haiku"] : ["auto", "terra", "luna", "mini", "nano"];
  return (
    <div className="space-y-2 py-2">
      <label className="block">
        Profile
        <select
          className={field}
          data-testid="supervisor-profile"
          value={draft.profile}
          onChange={(e) => setDraft({ ...draft, profile: e.target.value })}
        >
          <option value={SUPERVISOR_PROFILE}>Supervisor</option>
          {profiles.data?.agents
            .filter((item) => item.source === "user")
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label>
          Reviewer model
          <select
            data-testid="supervisor-model"
            className={field}
            value={draft.model}
            onChange={(e) =>
              setDraft({ ...draft, model: e.target.value as SupervisorOptions["model"] })
            }
          >
            {models.map((m) => (
              <option value={m} key={m}>
                {m === "auto" ? "Auto · low cost" : m[0]?.toUpperCase() + m.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Max follow-ups
          <select
            className={field}
            data-testid="supervisor-limit"
            value={draft.limit}
            onChange={(e) => setDraft({ ...draft, limit: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((limit) => (
              <option key={limit}>{limit}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="block">
        Extra instructions
        <textarea
          data-testid="supervisor-instructions"
          className={`${field} py-2`}
          rows={3}
          maxLength={2000}
          placeholder="Require evidence for each failing test."
          value={draft.instructions}
          onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
        />
      </label>
      <label className="flex min-h-11 items-center gap-2">
        <input
          type="checkbox"
          data-testid="supervisor-watch"
          checked={!!draft.watchChecks}
          onChange={(event) => setDraft({ ...draft, watchChecks: event.target.checked })}
        />
        Resume after linked PR checks
      </label>
      <button
        type="button"
        className="min-h-11 sm:min-h-8 rounded-md bg-primary px-3 text-primary-foreground disabled:opacity-50"
        data-testid="supervisor-save"
        disabled={!dirty || saving}
        onClick={async () => {
          setSaving(true);
          await changePreference({ supervisorOptions: SupervisorOptionsSchema.parse(draft) });
          setSaving(false);
        }}
      >
        Save instructions and options
      </button>
    </div>
  );
}

export function SupervisorSettings() {
  const { config, changePreference, supported, thread } = useSupervisor();
  const state = thread?.supervision;
  const [pending, setPending] = useState<boolean | null>(null);
  if (!supported) return null;
  return (
    <div className="text-sm">
      <div className="flex items-center gap-1">
        <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-8">
          <input
            type="checkbox"
            data-testid="chat-supervisor"
            disabled={pending !== null}
            checked={pending ?? !!config.supervisor}
            onChange={async (event) => {
              const enabled = event.target.checked;
              setPending(enabled);
              await changePreference({ supervisor: enabled });
              setPending(null);
            }}
          />
          Supervisor
        </label>
        <HelpPopover label="Supervisor" testId="chat-supervisor-help">
          A low-cost model sees recent messages, tool excerpts and linked work. It can suggest
          guidance and send up to five follow-ups by default. The worker keeps its permissions. Both
          models can incur costs. Stop ends this loop.
        </HelpPopover>
      </div>
      {state && (
        <p data-testid="supervisor-cost" className="text-xs text-muted-foreground">
          {state.calls} model calls ·{" "}
          {state.unpriced ? "Cost unavailable" : `~$${state.costUsd.toFixed(4)}`}
        </p>
      )}
      {config.supervisor && <SupervisorEditor />}
    </div>
  );
}

export function SupervisorStatus({ onSettings }: { onSettings: () => void }) {
  const { thread, config, changePreference, streaming, activity } = useSupervisor();
  const [expanded, setExpanded] = useState(false);
  const state = thread?.supervision;
  const now = useNow(30000);
  const last = activity[activity.length - 1];
  const phase = last?.type === "status" ? last.text : "";
  const status = streaming
    ? phase.startsWith("Supervisor is checking")
      ? "Reviewing"
      : phase.startsWith("Supervisor is preparing")
        ? "Preparing"
        : "Monitoring"
    : !state
      ? "Ready"
      : {
          monitoring: "Monitoring",
          accept: "Complete",
          blocked: "Needs input",
          waiting: state.watch
            ? (state.watch.expiresAt ?? 0) > now
              ? "Watching CI"
              : "Watch expired"
            : "Waiting",
          limit: "Limit reached",
          stalled: "No progress",
          paused: "Paused",
          unavailable: "Unavailable",
        }[state.status];
  return (
    <div className="mx-auto w-full max-w-(--chat-width) px-1 text-xs text-muted-foreground">
      <button
        className="flex min-h-11 sm:min-h-8 items-center gap-1.5 hover:text-foreground"
        type="button"
        data-testid="supervisor-status"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <ShieldCheck size={15} className="text-success" aria-hidden />
          Supervisor on
        </span>
        <span>
          · {status} · {state?.questions.length ?? 0}/{config.supervisorOptions?.limit ?? 5}
        </span>
        <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
      </button>
      {expanded && (
        <div
          className="max-h-48 overflow-y-auto pb-1 wrap-break-word"
          data-testid="supervisor-details"
        >
          {state && (
            <>
              <p className="line-clamp-3 text-foreground">{state.request}</p>
              {state.guidance && <p>Guidance · {state.guidance}</p>}
              {state.progress && <p>Progress · {state.progress}</p>}
              {state.remaining && <p>Remaining · {state.remaining}</p>}
              {state.links?.map((link) => (
                <p key={link}>{link}</p>
              ))}
              <p>
                {state.calls} model calls ·{" "}
                {state.unpriced ? "Cost unavailable" : `~$${state.costUsd.toFixed(4)}`}
              </p>
            </>
          )}
          <div className="flex gap-4 text-foreground">
            <button
              className="min-h-11 sm:min-h-8"
              type="button"
              onClick={onSettings}
              data-testid="supervisor-settings"
            >
              Customize
            </button>
            <button
              className="min-h-11 sm:min-h-8"
              type="button"
              data-testid="supervisor-pause"
              onClick={() => void changePreference({ supervisor: false })}
            >
              Pause Supervisor
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
