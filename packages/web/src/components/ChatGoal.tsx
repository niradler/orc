import type { SupervisorState } from "@orcai/core/chat";
import {
  goalBudget,
  SUPERVISOR_PROFILE,
  type SupervisorOptions,
  SupervisorOptionsSchema,
} from "@orcai/core/chat";
import { githubIssueWebUrl, githubPullReference } from "@orcai/core/github-sync";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  Clock3,
  Shield,
  SlidersHorizontal,
  Target,
} from "lucide-react";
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
    <details data-testid="goal-work">
      <summary className="cursor-pointer text-foreground">
        Linked work ({work.tasks.length + work.pulls.length + work.issues.length})
      </summary>
      <p className="text-xs">
        Checked at{" "}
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
    </details>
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

  const [optionsOpen, setOptionsOpen] = useState(false);
  const profiles = useQuery({
    enabled: optionsOpen,
    queryKey: ["agents"],
    queryFn: api.agents.list,
  });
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
          placeholder="Describe the outcome and how to verify it"
          data-testid="goal-condition"
          className={`${field} mt-1 min-h-20 py-1`}
          maxLength={3000}
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
        />
      </label>
      <button
        type="button"
        aria-expanded={optionsOpen}
        data-testid="goal-options"
        onClick={() => setOptionsOpen(!optionsOpen)}
        className="flex min-h-11 w-full items-center gap-2 text-sm hover:text-foreground"
      >
        <SlidersHorizontal size={15} /> Supervisor settings
        <span className="ml-auto text-muted-foreground capitalize">{draft.model}</span>
        <ChevronDown size={15} className={optionsOpen ? "rotate-180" : ""} />
      </button>
      {optionsOpen && (
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-1 border-t border-border pt-1 font-medium">
            Limits and model
            <HelpPopover label="Goal limits" testId="goal-limits-help">
              Each automatic prompt counts as one message. A new stop counts when the prior gap is
              resolved and another needs work. Goal stops early for completion, a blocker or stalled
              progress. Only the worker can run commands.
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
            className="min-h-11 sm:min-h-8 rounded-md border border-border px-3 text-foreground disabled:opacity-50"
            data-testid="goal-save"
            disabled={!dirty || saving}
            onClick={async () => {
              setSaving(true);
              await changePreference({ supervisorOptions: SupervisorOptionsSchema.parse(draft) });
              setSaving(false);
            }}
          >
            Save settings only
          </button>
        </div>
      )}
      <div className="flex flex-row-reverse items-center justify-between border-t border-border pt-3">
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
            className="text-muted-foreground hover:text-destructive min-h-11 sm:min-h-8"
            onClick={async () => {
              if (await changePreference({ clearGoal: true })) close();
            }}
          >
            Clear goal
          </button>
        )}
      </div>
    </div>
  );
}

function GoalPlan({
  items,
  met,
  total,
}: {
  items: NonNullable<SupervisorState["checklist"]>;
  met: number;
  total: number;
}) {
  return (
    <details data-testid="goal-checklist" className="my-1">
      <summary className="cursor-pointer text-foreground">
        Plan · {met}/{total} met
      </summary>
      {items.map((item) => (
        <div key={item.requirement} className="flex gap-2 py-1.5">
          {item.status === "met" ? (
            <CircleCheck size={15} className="mt-0.5 shrink-0 text-success" />
          ) : item.status === "blocked" ? (
            <CircleAlert size={15} className="mt-0.5 shrink-0 text-warning" />
          ) : (
            <Circle size={15} className="mt-0.5 shrink-0" />
          )}
          <div className="min-w-0">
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
        </div>
      ))}
    </details>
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
  const done = !streaming && state?.status === "accept";
  const attention =
    !streaming && state && ["blocked", "stalled", "limit", "unavailable"].includes(state.status);
  const Icon = done
    ? CircleCheck
    : attention
      ? CircleAlert
      : state?.status === "waiting"
        ? Clock3
        : Target;
  const checklist = state?.checklist ?? [];
  const total = checklist.filter((item) => item.status !== "excluded").length;
  const met = checklist.filter((item) => item.status === "met").length;
  const question = state?.questions[state.questions.length - 1];
  const reason = state?.remaining || checklist.find((item) => item.status === "blocked")?.evidence;
  const summary = attention
    ? reason ||
      (state.status === "unavailable"
        ? "Check the supervisor model and provider."
        : state.status === "limit"
          ? "The follow-up budget is exhausted."
          : "The worker made no further progress.")
    : done
      ? state?.progress || state?.request
      : question || reason || state?.request;
  const budgetText = budget.legacy
    ? budget.messagesPerStop
      ? `${count}/${budget.messagesPerStop} prompts`
      : `${count} prompts`
    : `${stops}/${budget.maxStops} stops · ${messages}/${budget.messagesPerStop} messages`;
  return (
    <div className="mx-auto w-full max-w-(--chat-width) px-1 text-xs text-muted-foreground">
      <div className="flex items-center justify-between gap-2">
        <button
          className="flex min-h-11 sm:min-h-8 min-w-0 items-center gap-2 hover:text-foreground"
          type="button"
          data-testid="goal-status"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon
            size={16}
            aria-hidden
            className={done ? "text-success" : attention ? "text-warning" : "text-foreground"}
          />
          <span className="font-medium text-foreground">Goal</span>
          <span
            aria-live="polite"
            className={attention ? "text-warning" : done ? "text-success" : ""}
          >
            {status}
          </span>
          {total > 0 && (
            <span className="tabular-nums">
              {met}/{total} met
            </span>
          )}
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
      {!expanded && summary && (
        <p
          data-testid="goal-summary"
          className={
            attention ? "line-clamp-3 pb-1 text-foreground wrap-anywhere" : "truncate pb-1"
          }
        >
          {question && !attention && !done && (
            <span className="text-foreground">Last follow-up · </span>
          )}
          {summary}
        </p>
      )}
      {expanded && (
        <div data-testid="goal-details" className="border-t border-border">
          <div
            data-testid="goal-scroll"
            className="max-h-[min(35dvh,18rem)] overflow-y-auto overscroll-contain py-2 pr-1 space-y-2 text-sm wrap-anywhere [&_summary]:py-2 sm:[&_summary]:py-1"
          >
            {state && (
              <>
                {reason && !done && (
                  <p>
                    <span
                      aria-live="polite"
                      className={attention ? "text-warning" : "text-foreground"}
                    >
                      {attention ? "Why it stopped" : "Remaining"} ·{" "}
                    </span>
                    {reason}
                  </p>
                )}
                {state.progress && (
                  <p>
                    <span className="text-foreground">Progress · </span>
                    {state.progress}
                  </p>
                )}
                {question && (
                  <p>
                    <span className="text-foreground">Last follow-up · </span>
                    {question}
                  </p>
                )}
                <details data-testid="goal-request">
                  <summary className="cursor-pointer text-foreground">Assignment</summary>
                  <p className="whitespace-pre-wrap py-1">{state.request}</p>
                  {state.guidance && <p>Guidance · {state.guidance}</p>}
                </details>
                {checklist.length > 0 && <GoalPlan items={checklist} met={met} total={total} />}
                {work && <LinkedWork work={work} />}
                {!!state.history?.length && (
                  <details data-testid="goal-history">
                    <summary className="cursor-pointer text-foreground">
                      Review history ({state.history.length})
                    </summary>
                    {state.history
                      .slice()
                      .reverse()
                      .map((entry) => (
                        <div
                          key={entry.messageId ?? entry.question ?? entry.answer}
                          className="border-l border-border pl-2 my-2"
                        >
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
                <p className="text-xs">
                  {state.calls} model calls ·{" "}
                  {state.unpriced ? "Cost unavailable" : `~$${state.costUsd.toFixed(4)}`}
                </p>
              </>
            )}
          </div>
          <div className="flex items-center gap-3 border-t border-border text-foreground">
            <span className="mr-auto text-muted-foreground tabular-nums" data-testid="goal-budget">
              {budgetText}
            </span>
            <button
              className="min-h-11 sm:min-h-8 shrink-0"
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
