import type { SupervisorState } from "@orcai/core/chat";
import {
  goalBudget,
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
function EnableGoal({ edit }: { edit: () => void }) {
  const { changePreference, thread, streaming } = useChat();
  const [busy, setBusy] = useState(false);
  return (
    <div className="mx-auto flex w-full max-w-(--chat-width) items-center gap-1 px-1 text-xs text-muted-foreground">
      <button
        type="button"
        data-testid="goal-enable"
        disabled={busy}
        className="flex items-center gap-1 min-h-11 sm:min-h-8 hover:text-foreground"
        onClick={async () => {
          if (streaming || thread?.supervision) {
            edit();
            return;
          }
          setBusy(true);
          try {
            await changePreference({ supervisor: true });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Shield size={15} aria-hidden />
        {thread?.supervision ? "Goal paused · Resume or edit" : "Set goal"}
      </button>
      <HelpPopover label="About goals" testId="goal-enable-help">
        Use your next message as the goal or send /goal with a condition. A supervisor checks
        progress until done or stuck. Both models can incur costs. Edit goal sets a limit.
      </HelpPopover>
    </div>
  );
}

function LinkedWork({ work }: { work: NonNullable<SupervisorState["work"]> }) {
  if (!work.tasks.length && !work.pulls.length && !work.issues.length) return null;
  return (
    <div data-testid="goal-work" className="my-1 border-y border-border py-1">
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

function GoalEditor({ close }: { close: () => void }) {
  const {
    thread,
    config,
    changePreference,
    draft: message,
    streaming,
    sendGoal,
    ready,
    files,
    setDraft: setMessage,
  } = useChat();
  const initial =
    thread?.supervision?.request ??
    (files.length ? "" : message.trim().replace(/^\/goal(?:\s+|$)/, ""));
  const [condition, setCondition] = useState(initial);
  const goal = condition.trim();

  const profiles = useQuery({ queryKey: ["agents"], queryFn: api.agents.list });
  const [draft, setDraft] = useState<SupervisorOptions>(() =>
    SupervisorOptionsSchema.parse(config.supervisorOptions ?? {}),
  );
  const [saving, setSaving] = useState(false);
  const dirty =
    JSON.stringify(draft) !==
    JSON.stringify(SupervisorOptionsSchema.parse(config.supervisorOptions ?? {}));
  const budget = goalBudget(draft);
  const models =
    config.agent === "claude" ? ["auto", "haiku"] : ["auto", "terra", "luna", "mini", "nano"];
  return (
    <div className="space-y-2 py-2">
      <label className="block">
        Done when
        <textarea
          data-testid="goal-condition"
          className={`${field} mt-1 min-h-20 py-1`}
          maxLength={3000}
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
        />
      </label>
      <button
        type="button"
        data-testid="goal-start"
        className="min-h-11 sm:min-h-8 rounded-md bg-primary px-3 text-primary-foreground disabled:opacity-50"
        disabled={!ready || !goal || goal.startsWith("/") || goal.length > 3000 || saving}
        onClick={async () => {
          setSaving(true);
          if (
            dirty &&
            !(await changePreference({ supervisorOptions: SupervisorOptionsSchema.parse(draft) }))
          ) {
            setSaving(false);
            return;
          }
          await sendGoal(
            thread?.supervision && !config.supervisor && goal === initial ? "resume" : goal,
          );
          if (!thread?.supervision && !files.length && goal === initial)
            setMessage((current) => (current === message ? "" : current));
          close();
        }}
      >
        {streaming
          ? "Queue goal"
          : thread?.supervision && !config.supervisor && goal === initial
            ? "Resume goal"
            : "Send goal"}
      </button>
      {thread?.supervision && !config.supervisor && !streaming && (
        <button
          type="button"
          className="ml-3 min-h-11 sm:min-h-8"
          onClick={async () => {
            if (await changePreference({ clearGoal: true })) close();
          }}
        >
          Clear goal
        </button>
      )}
      <div className="flex items-center gap-1 border-t border-border pt-1 font-medium">
        Review options
        <HelpPopover label="Goal limits" testId="goal-limits-help">
          Each automatic prompt counts as one message. A new stop counts when the prior gap is
          resolved and another needs work. Goal stops early for completion, a blocker or stalled
          progress.
        </HelpPopover>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          Profile
          <select
            className={field}
            data-testid="goal-profile"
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
        <label>
          Supervisor model
          <select
            data-testid="goal-model"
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
        {(["messagesPerStop", "maxStops"] as const).map((key) => (
          <label key={key}>
            {key === "messagesPerStop" ? "Messages per stop" : "Stops per goal"}
            <select
              className={field}
              data-testid={key === "messagesPerStop" ? "goal-limit" : "goal-stops"}
              value={budget[key]}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  limit: undefined,
                  messagesPerStop: budget.messagesPerStop || goalBudget().messagesPerStop,
                  maxStops: budget.maxStops,
                  [key]: Number(e.target.value),
                })
              }
            >
              {!budget[key] && <option value={0}>Until done</option>}
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {budget.legacy && (
        <p className="text-xs text-muted-foreground">
          Saved total limit · {budget.messagesPerStop || "Until done"}. Changing either limit
          switches to per-stop limits.
        </p>
      )}
      <label className="block">
        Custom review prompt
        <textarea
          data-testid="goal-instructions"
          className={`${field} py-2`}
          rows={3}
          maxLength={2000}
          placeholder="Require evidence for each failing test."
          value={draft.instructions}
          onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Supervisor tools · Off. ORC provides linked work and tool outcomes. Only the worker can run
        commands.
      </p>
      <label className="flex min-h-11 items-center gap-2">
        <input
          type="checkbox"
          data-testid="goal-watch"
          checked={!!draft.watchChecks}
          onChange={(event) => setDraft({ ...draft, watchChecks: event.target.checked })}
        />
        Resume after linked PR checks
      </label>
      <button
        type="button"
        className="min-h-11 sm:min-h-8 rounded-md bg-primary px-3 text-primary-foreground disabled:opacity-50"
        data-testid="goal-save"
        disabled={!dirty || saving}
        onClick={async () => {
          setSaving(true);
          await changePreference({ supervisorOptions: SupervisorOptionsSchema.parse(draft) });
          setSaving(false);
        }}
      >
        Save review options
      </button>
    </div>
  );
}

function GoalStatus({ edit }: { edit: () => void }) {
  const { thread, config, changePreference, streaming, activity } = useChat();
  const [expanded, setExpanded] = useState(false);
  const state = thread?.supervision;
  const now = useNow(30000);
  const work = state?.work;
  const count = state?.followUps ?? state?.questions.length ?? 0;
  const budget = goalBudget(config.supervisorOptions);
  const stops = state?.stops ?? (count ? 1 : 0);
  const messages = state?.stopMessages ?? count;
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
  const status = !state
    ? "Ready for next message"
    : streaming
      ? phase.startsWith("Reviewing the goal")
        ? "Reviewing"
        : phase.startsWith("Preparing the goal")
          ? "Preparing"
          : "Worker running"
      : {
          monitoring: "Awaiting result",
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
          data-testid="goal-status"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <ShieldCheck size={15} className="text-success" aria-hidden />
            Goal
          </span>
          <span>
            · {status} ·{" "}
            {budget.legacy
              ? budget.messagesPerStop
                ? `${count}/${budget.messagesPerStop} prompts`
                : `${count} prompts`
              : `${stops}/${budget.maxStops} stops · ${messages}/${budget.messagesPerStop} msgs`}
          </span>
          <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
        </button>
        <button
          type="button"
          className="min-h-11 sm:min-h-8 shrink-0 hover:text-foreground"
          onClick={edit}
          data-testid="goal-settings"
        >
          Edit goal
        </button>
      </div>
      {!expanded && state && (
        <p data-testid="goal-summary" className="truncate pb-1">
          {state.remaining || state.request}
        </p>
      )}
      {counts && !expanded && <p className="pb-1">{counts}</p>}
      {expanded && (
        <div data-testid="goal-details">
          <div className="max-h-[min(35dvh,16rem)] overflow-y-auto pb-1 wrap-break-word">
            {state && (
              <>
                <p className="text-foreground">{state.request}</p>
                {state.questions.length > 0 && (
                  <p>Last follow-up · {state.questions[state.questions.length - 1]}</p>
                )}
                {streaming && state.status === "monitoring" && (
                  <p>The supervisor checks the result when the worker finishes.</p>
                )}
                {state.guidance && <p>Guidance · {state.guidance}</p>}
                {state.progress && <p>Progress · {state.progress}</p>}
                {state.remaining && <p>Remaining · {state.remaining}</p>}
                {!!state.checklist?.length && (
                  <details data-testid="goal-checklist" className="my-1">
                    <summary className="cursor-pointer text-foreground">
                      Plan · {state.checklist.filter((item) => item.status === "met").length}/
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
                  <details data-testid="goal-history">
                    <summary className="cursor-pointer">
                      Review history ({state.history.length})
                    </summary>
                    {state.history.map((entry) => (
                      <div key={entry.messageId ?? entry.question ?? entry.answer} className="py-1">
                        {entry.question && <p>Goal review · {entry.question}</p>}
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
              data-testid="goal-pause"
              onClick={() => void changePreference({ supervisor: false })}
            >
              Pause goal
            </button>
            {state && !streaming && (
              <button
                type="button"
                className="min-h-11 sm:min-h-8"
                data-testid="goal-clear"
                onClick={() => void changePreference({ clearGoal: true })}
              >
                Clear goal
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ChatGoal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { config, streaming } = useChat();
  const edit = () => onOpenChange(true);
  return (
    <>
      {config.supervisor ? <GoalStatus edit={edit} /> : <EnableGoal edit={edit} />}
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto w-[calc(100%-1rem)] min-w-0 grid-cols-[minmax(0,1fr)] sm:max-w-md">
          <DialogTitle>Edit goal</DialogTitle>
          <DialogDescription>
            {streaming
              ? "Queue a goal for the next turn. The current reply continues."
              : "Sending replaces the current goal. Saving options alone keeps it."}
          </DialogDescription>
          <GoalEditor close={() => onOpenChange(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
