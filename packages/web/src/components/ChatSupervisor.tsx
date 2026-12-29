import type { SupervisorState } from "@orcai/core/chat";
import {
  SUPERVISOR_PROFILE,
  type SupervisorOptions,
  SupervisorOptionsSchema,
} from "@orcai/core/chat";
import { githubIssueWebUrl, githubPullReference } from "@orcai/core/github-sync";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Shield, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

import { useChat } from "@/hooks/useChat";
import { useNow } from "@/hooks/useNow";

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

export function EnableSupervisor() {
  const { supported, changePreference } = useSupervisor();
  const [busy, setBusy] = useState(false);
  if (!supported) return null;
  return (
    <div className="mx-auto flex w-full max-w-(--chat-width) items-center gap-1 px-1 text-xs text-muted-foreground">
      <button
        type="button"
        data-testid="supervisor-enable"
        disabled={busy}
        className="flex items-center gap-1 min-h-11 sm:min-h-8 hover:text-foreground"
        onClick={async () => {
          setBusy(true);
          try {
            await changePreference({ supervisor: true });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Shield size={15} aria-hidden />
        Enable Supervisor
      </button>
      <HelpPopover label="About Supervisor" testId="supervisor-enable-help">
        Supervisor follows up while work advances. By default there is no fixed turn limit. Both
        models can incur costs. Edit prompt sets a limit.
      </HelpPopover>
    </div>
  );
}

function LinkedWork({ work }: { work: NonNullable<SupervisorState["work"]> }) {
  if (!work.tasks.length && !work.pulls.length && !work.issues.length) return null;
  return (
    <div data-testid="supervisor-work" className="my-1 border-y border-border py-1">
      <p>
        Linked work ·{" "}
        {new Date(work.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </p>
      {work.tasks.map((task) => (
        <div key={task.id}>
          <Link
            className="text-foreground hover:underline"
            to={`/tasks/${encodeURIComponent(task.id)}`}
          >
            {task.title}
          </Link>{" "}
          · {task.status} · {task.progress}%
          {work.goals
            .filter((g) => g.taskId === task.id)
            .map((g) => (
              <p key={g.id}>
                Goal · {g.objective} · {g.status} · {g.iteration}/{g.limit} iterations
                {g.lastExit !== null &&
                  (g.lastExit === 0 ? " · Check passed" : ` · Check exited ${g.lastExit}`)}
                {g.haltReason && ` · ${g.haltReason}`}
              </p>
            ))}
        </div>
      ))}
      {work.pulls.map((p) => {
        const ref = githubPullReference(p.url);
        return (
          ref && (
            <p key={ref.url}>
              <a
                href={ref.url}
                target="_blank"
                rel="noreferrer"
                className="text-foreground hover:underline"
              >
                {ref.repo}#{ref.number}
                {p.title && ` · ${p.title}`}
              </a>{" "}
              · {p.state}
              {p.ci && ` · CI ${p.ci}`}
              {p.decision && ` · ${p.decision.toLowerCase().replace(/_/g, " ")}`}
              {!!p.feedbackCount && " · Review feedback"}
            </p>
          )
        );
      })}
      {work.issues.map((issue) => (
        <p key={issue}>
          <a
            className="text-foreground hover:underline"
            href={githubIssueWebUrl(issue)}
            target="_blank"
            rel="noreferrer"
          >
            {issue}
          </a>
        </p>
      ))}
    </div>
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
            <option value={0}>Until done</option>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((limit) => (
              <option key={limit}>{limit}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="block">
        Custom Supervisor prompt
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
      <p className="text-xs text-muted-foreground">
        Reviewer tools · Off. ORC provides linked work and tool outcomes. Only the worker can run
        commands.
      </p>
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
          A low-cost model sees recent messages, tool outcomes and linked work. It can suggest
          guidance and follow up until done or stuck. Edit prompt sets a limit. Both models can
          incur costs. Stop ends this loop.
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

export function SupervisorStatus() {
  const [editing, setEditing] = useState(false);
  const { thread, config, changePreference, streaming, activity } = useSupervisor();
  const [expanded, setExpanded] = useState(false);
  const state = thread?.supervision;
  const now = useNow(30000);
  const work = state?.work;
  const count = state?.followUps ?? state?.questions.length ?? 0;
  const limit = config.supervisorOptions?.limit;
  const counts = work
    ? [
        [work.tasks.length, "task"],
        [work.goals.length, "goal"],
        [work.pulls.length, "PR"],
        [work.issues.length, "issue"],
      ]
        .filter(([n]) => n)
        .map(([n, label]) => `${n} ${label}${n === 1 ? "" : "s"}`)
        .join(" · ")
    : "";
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
      <div className="flex items-center justify-between gap-2">
        <button
          className="flex min-h-11 sm:min-h-8 items-center flex-wrap gap-x-1.5 hover:text-foreground"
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
            · {status} ·{" "}
            {limit
              ? `${count}/${limit}`
              : count
                ? `${count} follow-up${count === 1 ? "" : "s"}`
                : "Until done"}
          </span>
          <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
        </button>
        <button
          type="button"
          className="min-h-11 sm:min-h-8 shrink-0 hover:text-foreground"
          onClick={() => setEditing(true)}
          data-testid="supervisor-settings"
        >
          Edit prompt
        </button>
      </div>
      {counts && !expanded && <p className="pb-1">{counts}</p>}
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="w-[calc(100%-1rem)] min-w-0 grid-cols-[minmax(0,1fr)] sm:max-w-md">
          <DialogTitle>Supervisor</DialogTitle>
          <DialogDescription>Instructions apply to reviews in this session.</DialogDescription>
          <SupervisorEditor />
        </DialogContent>
      </Dialog>
      {expanded && (
        <div data-testid="supervisor-details">
          <div className="max-h-[min(35dvh,16rem)] overflow-y-auto pb-1 wrap-break-word">
            {state && (
              <>
                <p className="line-clamp-3 text-foreground">{state.request}</p>
                {state.guidance && <p>Guidance · {state.guidance}</p>}
                {state.progress && <p>Progress · {state.progress}</p>}
                {state.remaining && <p>Remaining · {state.remaining}</p>}
                {!!state.checklist?.length && (
                  <details data-testid="supervisor-checklist" className="my-1">
                    <summary className="cursor-pointer text-foreground">
                      Checklist · {state.checklist.filter((item) => item.status === "met").length}/
                      {state.checklist.filter((item) => item.status !== "excluded").length} met
                    </summary>
                    {state.checklist.map((item) => (
                      <div key={item.requirement} className="py-1">
                        <p className="text-foreground">{item.requirement}</p>
                        <p>
                          {
                            {
                              met: "Met",
                              open: "Open",
                              blocked: "Blocked",
                              excluded: "Out of scope",
                            }[item.status]
                          }{" "}
                          · {item.evidence}
                        </p>
                      </div>
                    ))}
                  </details>
                )}
                {work && <LinkedWork work={work} />}
                {!!state.history?.length && (
                  <details data-testid="supervisor-history">
                    <summary className="cursor-pointer">
                      Review history ({state.history.length})
                    </summary>
                    {state.history.map((entry) => (
                      <div key={entry.messageId ?? entry.question ?? entry.answer} className="py-1">
                        {entry.question && <p>Supervisor · {entry.question}</p>}
                        <p>Reply · {entry.answer}</p>
                        <p>
                          Decision · {entry.decision}
                          {entry.remaining && ` · ${entry.remaining}`}
                        </p>
                      </div>
                    ))}
                  </details>
                )}
                {state.links?.map((link) => (
                  <p key={link}>{link}</p>
                ))}
                <p>
                  {state.calls} model calls ·{" "}
                  {state.unpriced ? "Cost unavailable" : `~$${state.costUsd.toFixed(4)}`}
                </p>
              </>
            )}
          </div>
          <div className="flex gap-4 text-foreground">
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
