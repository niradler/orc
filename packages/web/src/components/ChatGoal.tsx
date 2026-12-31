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
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Clock3,
  Pause,
  Pencil,
  Play,
  SlidersHorizontal,
  Target,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { AgentModelPicker } from "@/components/AgentModelPicker";
import { HelpPopover } from "@/components/HelpPopover";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useEnabledAgents } from "@/hooks/useAgents";
import { useChat } from "@/hooks/useChat";
import { useNow } from "@/hooks/useNow";
import { formatDuration } from "@/lib/chat-activity";

const field =
  "min-h-11 sm:min-h-8 w-full rounded-md border border-control-border bg-background px-2 text-base sm:text-sm";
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
  const { thread, config, changePreference, streaming, sendGoal, ready } = useChat();
  const initial = thread?.supervision?.request ?? "";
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
  const [error, setError] = useState(false);
  const dirty =
    JSON.stringify(draft) !==
    JSON.stringify(SupervisorOptionsSchema.parse(config.supervisorOptions ?? {}));
  const budget = goalBudget(draft);
  const agent = draft.agent ?? config.agent;
  const provider = config.agent === "claude" ? "Claude" : "Codex";
  const native = draft.driver === "provider";
  const agents = [...new Set([agent, ...useEnabledAgents()])].filter(
    (a) => a === "claude" || a === "codex",
  );
  const models = agent === "claude" ? ["haiku"] : ["terra", "luna", "mini", "nano"];
  const unchanged = !!thread?.supervision && goal === initial;
  return (
    <>
      <DialogTitle>{initial ? "Edit goal" : "New goal"}</DialogTitle>
      <DialogDescription className={streaming ? "" : "sr-only"}>
        {streaming
          ? "The current reply continues. A new goal waits in the queue."
          : "Describe the outcome and choose who checks it."}
      </DialogDescription>
      <div className="min-h-0 overflow-y-auto space-y-3 px-1">
        <label className="block">
          Done when
          <textarea
            placeholder="Describe the outcome and how to verify it"
            data-testid="goal-condition"
            className={`${field} mt-1 min-h-28 sm:min-h-24 py-2`}
            maxLength={3000}
            value={condition}
            onChange={(e) => setCondition(e.target.value)}
          />
        </label>
        <fieldset>
          <legend>Checked by</legend>
          <div className="mt-1 grid grid-cols-2 gap-1 rounded-md border border-control-border p-1">
            {(["orc", "provider"] as const).map((driver) => (
              <label
                key={driver}
                className="flex min-h-11 sm:min-h-8 cursor-pointer items-center justify-center rounded px-2 text-sm text-muted-foreground has-checked:bg-surface-highest has-checked:text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring"
              >
                <input
                  type="radio"
                  name="goal-driver"
                  data-testid={`goal-driver-${driver}`}
                  className="sr-only"
                  checked={(draft.driver ?? "orc") === driver}
                  onChange={() => setDraft({ ...draft, driver })}
                />
                {driver === "orc" ? "ORC supervisor" : `${provider} goal`}
              </label>
            ))}
          </div>
        </fieldset>
        {native ? (
          <p data-testid="goal-driver-note" className="text-xs text-muted-foreground">
            {provider} keeps working and decides when the goal is met. ORC limits and review rules
            do not apply. Pause stops the current reply.
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center">
                Supervisor
                <HelpPopover label="About the supervisor" testId="goal-help">
                  When chat is idle, the supervisor checks your goal and can send follow-ups. It
                  receives chat excerpts and evidence. Both models can incur costs.
                </HelpPopover>
              </div>
              <AgentModelPicker
                composer
                showAgent
                testIdPrefix="goal"
                agent={agent}
                agents={agents}
                choices={new Map(models.map((m) => [m, m[0]?.toUpperCase() + m.slice(1)]))}
                selectedModel={draft.model === "auto" ? "" : draft.model}
                defaultModelLabel="Auto"
                allowCustomModel={false}
                onAgent={(next) => {
                  if (next === "claude" || next === "codex")
                    setDraft({ ...draft, agent: next, model: "auto" });
                  return false;
                }}
                onModel={(model) =>
                  setDraft({
                    ...draft,
                    model: SupervisorOptionsSchema.shape.model.parse(model || "auto"),
                  })
                }
              />
            </div>
            {agent !== config.agent && (
              <p className="text-xs text-warning">
                Goal reviews share chat excerpts and evidence with{" "}
                {agent === "claude" ? "Claude" : "Codex"}.
              </p>
            )}
            <button
              type="button"
              aria-expanded={optionsOpen}
              data-testid="goal-options"
              onClick={() => setOptionsOpen(!optionsOpen)}
              className="flex min-h-11 w-full items-center gap-2 text-sm hover:text-foreground"
            >
              <SlidersHorizontal size={15} /> Advanced
              <span className="ml-auto" />
              <ChevronDown size={15} className={optionsOpen ? "rotate-180" : ""} />
            </button>
            {optionsOpen && (
              <div className="space-y-2 text-sm">
                <div className="flex items-center gap-1 border-t border-border pt-1 font-medium">
                  Limits and review rules
                  <HelpPopover label="Goal limits" testId="goal-limits-help">
                    Each automatic prompt counts as one message. A new stop counts when the prior
                    gap is resolved and another needs work. Goal stops early for completion, a
                    blocker or stalled progress. Only the worker can run commands.
                  </HelpPopover>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block col-span-2">
                    Review profile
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
                    Saved total limit · {budget.messagesPerStop || "Until done"}. Changing either
                    limit switches to per-stop limits.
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
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-error">
            Could not save the goal settings. Try again.
          </p>
        )}
        {goal.startsWith("/") && (
          <p role="alert" className="text-error">
            Enter a goal without a slash command.
          </p>
        )}
      </div>
      <div className="flex items-center justify-end gap-3 border-t border-border pt-3">
        <button type="button" className={action} onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          data-testid="goal-start"
          className={primary}
          disabled={!ready || !goal || goal.startsWith("/") || saving || (unchanged && !dirty)}
          onClick={async () => {
            setSaving(true);
            setError(false);
            try {
              if (
                dirty &&
                !(await changePreference({
                  supervisorOptions: SupervisorOptionsSchema.parse(draft),
                }))
              ) {
                setError(true);
                return;
              }
              if (!unchanged) await sendGoal(goal);
              close();
            } finally {
              setSaving(false);
            }
          }}
        >
          {unchanged
            ? "Save settings"
            : streaming
              ? "Queue goal"
              : initial
                ? "Update goal"
                : "Start goal"}
        </button>
      </div>
    </>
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
    <div data-testid="goal-checklist" className="my-1">
      <div className="flex justify-between text-xs font-medium">
        Plan{" "}
        <span>
          {met}/{total} met
        </span>
      </div>
      {items.map((item) => (
        <div key={item.requirement} className="flex gap-2 py-1.5">
          {item.status === "met" ? (
            <CircleCheck size={15} className="mt-0.5 shrink-0 text-secondary" />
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
    </div>
  );
}

const action =
  "inline-flex min-h-11 sm:min-h-8 pointer-coarse:min-h-11 items-center justify-center gap-2 rounded-md px-3 text-sm hover:bg-surface-highest disabled:opacity-50";
const primary = `${action} bg-primary text-primary-foreground hover:bg-primary/90`;

function elapsed(state: SupervisorState, now: number) {
  if (state.startedAt === undefined) return null;
  const ms = (state.endedAt ?? now) - state.startedAt;
  return ms < 1000 ? "<1s" : formatDuration(ms);
}

export function GoalReceipt({ state, open }: { state: SupervisorState; open: () => void }) {
  const items = state.checklist?.filter((item) => item.status !== "excluded") ?? [];
  return (
    <button
      type="button"
      data-testid="goal-receipt"
      onClick={open}
      className="mt-2 flex w-full min-h-11 items-center gap-2 border-t border-border hover:text-foreground"
    >
      <CircleCheck size={16} className="text-secondary" />
      <span className="text-sm font-medium text-foreground">Goal complete</span>
      {items.length > 0 && (
        <span>
          {items.filter((item) => item.status === "met").length}/{items.length} met
        </span>
      )}
      {state.endedAt && <span>· {elapsed(state, state.endedAt)}</span>}
      <ChevronRight size={15} className="ml-auto" />
    </button>
  );
}

type View = "edit" | "details" | null;
type GoalProps = { view: View; onView: (view: View) => void };

function GoalStatus({ state, view, onView }: GoalProps & { state: SupervisorState }) {
  const { config, changePreference, streaming, activity, sendGoal, ready } = useChat();
  const [confirming, setConfirming] = useState(false);
  const [full, setFull] = useState(false);
  const long = state.request.length > 140 || state.request.split("\n").length > 3;
  const [saving, setSaving] = useState(false);
  const now = useNow(state.endedAt ? 60000 : 1000);
  const count = state.followUps ?? state.questions.length;
  const budget = goalBudget(config.supervisorOptions);
  const stops = state.stops ?? (count ? 1 : 0);
  const messages = state.stopMessages ?? count;
  const last = activity[activity.length - 1];
  const phase = last?.type === "status" ? last.text : "";
  const done = state.status === "accept";
  const native = state.driver === "provider";
  const provider = config.agent === "claude" ? "Claude" : "Codex";
  const paused = !config.supervisor || state.status === "paused";
  const active = state.status === "monitoring" && !paused;
  const status = paused
    ? "Paused"
    : active && streaming
      ? phase.startsWith("Reviewing the goal")
        ? "Reviewing"
        : phase.startsWith("Preparing the goal")
          ? "Preparing"
          : "Working"
      : {
          monitoring: "Checking",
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
          unavailable: native ? "Goal unavailable" : "Review unavailable",
        }[state.status];
  const attention =
    !paused && ["blocked", "stalled", "limit", "unavailable"].includes(state.status);
  const Icon = done
    ? CircleCheck
    : attention
      ? CircleAlert
      : paused
        ? Pause
        : state.status === "waiting"
          ? Clock3
          : Target;
  const color = done
    ? "text-secondary"
    : attention
      ? "text-warning"
      : paused
        ? "text-muted-foreground"
        : "text-progress";
  const checklist = state.checklist ?? [];
  const items = checklist.filter((item) => item.status !== "excluded");
  const met = items.filter((item) => item.status === "met").length;
  const duration = elapsed(state, now);
  const reason =
    state.remaining ||
    checklist.find((item) => item.status === "blocked")?.evidence ||
    (state.status === "unavailable"
      ? native
        ? `${provider} could not run its goal. Check that it is up to date, or choose ORC supervisor.`
        : "Check the supervisor model, provider and project configuration."
      : state.status === "limit"
        ? native
          ? `${provider} reached its usage limit.`
          : "The automatic follow-up limit was reached."
        : state.status === "stalled"
          ? "The worker stopped making progress."
          : undefined);
  const budgetText = budget.legacy
    ? budget.messagesPerStop
      ? `${count}/${budget.messagesPerStop} prompts`
      : `${count} prompts`
    : `${stops}/${budget.maxStops} stops · ${messages}/${budget.messagesPerStop} messages`;
  const canResume =
    paused ||
    state.status === "stalled" ||
    state.status === "unavailable" ||
    state.status === "limit";
  return (
    <>
      {!done && (
        <button
          type="button"
          data-testid="goal-status"
          aria-haspopup="dialog"
          aria-expanded={view === "details"}
          onClick={() => onView("details")}
          className="mx-auto flex w-full min-h-11 max-w-(--chat-width) items-center gap-2 border-t border-border py-2 text-left text-sm hover:bg-surface"
        >
          <Icon size={16} aria-hidden className={`${color} shrink-0 self-start mt-0.5`} />
          <span className="min-w-0 flex-1">
            <span className="sr-only">Goal </span>
            <span className="block truncate font-medium">{state.request}</span>
            <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums">
              {items.length > 0 && (
                <>
                  <span aria-hidden className="flex gap-0.5">
                    {items.map((item) => (
                      <span
                        key={item.requirement}
                        className={
                          "h-1 w-3 rounded-sm " +
                          (item.status === "met"
                            ? "bg-secondary"
                            : item.status === "blocked"
                              ? "bg-warning"
                              : "bg-control-border")
                        }
                      />
                    ))}
                  </span>
                  <span>
                    {met}/{items.length} met
                  </span>
                  <span>·</span>
                </>
              )}
              <span aria-live="polite" className={attention ? "text-warning" : ""}>
                {status}
              </span>
              {duration && (
                <>
                  <span>·</span>
                  <span data-testid="goal-elapsed">{duration}</span>
                </>
              )}
            </span>
            {attention && reason && (
              <span data-testid="goal-summary" className="line-clamp-2 text-xs wrap-anywhere">
                {reason}
              </span>
            )}
          </span>
          <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
        </button>
      )}
      {view === "details" && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !saving) {
              setConfirming(false);
              onView(null);
            }
          }}
        >
          <DialogContent className={sheet} closeDisabled={saving}>
            <DialogTitle>Goal</DialogTitle>
            <DialogDescription className="sr-only">
              Current outcome, evidence and controls
            </DialogDescription>
            <div
              data-testid="goal-details"
              className="min-h-0 overflow-auto overscroll-contain text-sm text-muted-foreground wrap-anywhere [&_summary]:cursor-pointer [&_summary]:py-3 sm:[&_summary]:py-2"
            >
              <div
                data-testid="goal-request"
                className={`whitespace-pre-wrap text-base font-medium text-foreground ${long && !full ? "line-clamp-3" : ""}`}
              >
                {state.request}
              </div>
              {long && (
                <button
                  type="button"
                  data-testid="goal-more"
                  aria-expanded={full}
                  onClick={() => setFull(!full)}
                  className="min-h-11 sm:min-h-8 text-sm hover:text-foreground"
                >
                  {full ? "Show less" : "Show more"}
                </button>
              )}
              <div className="flex items-center gap-2 my-3">
                <Icon size={16} className={color} />
                <span className={color}>{status}</span>
                {duration && <span className="text-xs tabular-nums">{duration} elapsed</span>}
              </div>
              {reason && !done && (
                <p className="mb-2">
                  <span className="text-foreground">
                    {attention ? "Why it stopped" : "Remaining"} ·{" "}
                  </span>
                  {reason}
                </p>
              )}
              {state.progress && !checklist.some((item) => item.evidence === state.progress) && (
                <p className="mb-2">{state.progress}</p>
              )}
              {checklist.length > 0 && (
                <div className="border-t border-border pt-2">
                  <GoalPlan items={checklist} met={met} total={items.length} />
                </div>
              )}
              {state.work && <LinkedWork work={state.work} />}
              {state.links?.map((link) => (
                <p key={link}>{link}</p>
              ))}
              {native ? (
                <p data-testid="goal-driver" className="border-t border-border pt-2 text-xs">
                  Checked by {provider} goal
                </p>
              ) : (
                <>
                  <details className="border-t border-border" data-testid="goal-history">
                    <summary className="text-foreground">
                      Review history ({state.history?.length ?? 0})
                    </summary>
                    <p className="capitalize">
                      {config.supervisorOptions?.agent ?? config.agent} ·{" "}
                      {config.supervisorOptions?.model ?? "Auto"}
                    </p>
                    {state.guidance && <p>Guidance · {state.guidance}</p>}
                    {state.history
                      ?.slice()
                      .reverse()
                      .map((entry) => (
                        <div
                          key={entry.messageId ?? entry.answer}
                          className="my-2 border-l border-border pl-2"
                        >
                          {entry.question && (
                            <p className="text-foreground">Goal review · {entry.question}</p>
                          )}
                          <p>{entry.answer}</p>
                          <p className="text-xs capitalize">
                            {entry.decision}
                            {entry.remaining && ` · ${entry.remaining}`}
                          </p>
                        </div>
                      ))}
                    <p className="text-xs">
                      {state.calls} model calls ·{" "}
                      {state.unpriced ? "Cost unavailable" : `~$${state.costUsd.toFixed(4)}`}
                    </p>
                  </details>
                  <p data-testid="goal-budget" className="text-xs tabular-nums">
                    {budgetText}
                  </p>
                </>
              )}
            </div>
            <div className="border-t border-border pt-2">
              {confirming && (
                <p className="mb-2 text-sm">
                  Delete the goal and its plan? Chat messages will stay.
                </p>
              )}
              <div className="flex items-center gap-2">
                {confirming ? (
                  <>
                    <button
                      type="button"
                      className={`${action} ml-auto`}
                      onClick={() => setConfirming(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={`${action} text-destructive`}
                      disabled={saving || streaming}
                      data-testid="goal-delete"
                      onClick={async () => {
                        setSaving(true);
                        try {
                          if (await changePreference({ clearGoal: true })) onView(null);
                        } finally {
                          setSaving(false);
                          setConfirming(false);
                        }
                      }}
                    >
                      Delete goal
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      data-testid="goal-clear"
                      disabled={streaming || saving}
                      aria-label="Delete goal"
                      title={streaming ? "Wait for the reply to finish" : "Delete goal"}
                      className={`${action} min-w-11 mr-auto text-muted-foreground hover:text-destructive`}
                      onClick={() => setConfirming(true)}
                    >
                      <Trash2 size={16} />
                    </button>
                    <button
                      type="button"
                      className={`${action} border border-border`}
                      data-testid="goal-settings"
                      onClick={() => onView("edit")}
                    >
                      <Pencil size={14} />
                      Edit
                    </button>
                    {!done && (
                      <button
                        type="button"
                        className={`${action} border border-border`}
                        data-testid={canResume ? "goal-resume" : "goal-pause"}
                        disabled={saving || (canResume && (!ready || streaming))}
                        onClick={async () => {
                          setSaving(true);
                          try {
                            if (canResume) await sendGoal("resume");
                            else if (!(await changePreference({ supervisor: false }))) return;
                            onView(null);
                          } finally {
                            setSaving(false);
                          }
                        }}
                      >
                        {canResume ? (
                          <>
                            <Play size={14} />
                            Resume
                          </>
                        ) : (
                          <>
                            <Pause size={14} />
                            Pause
                          </>
                        )}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

const sheet =
  "flex flex-col gap-3 w-full min-w-0 max-h-[min(88dvh,var(--app-height,100dvh))] overflow-hidden p-4 sm:p-5 sm:max-w-lg max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:rounded-t-2xl max-sm:[&>button]:size-11";

export function ChatGoal({ view, onView }: GoalProps) {
  const { thread } = useChat();
  return (
    <>
      {thread?.supervision && <GoalStatus state={thread.supervision} view={view} onView={onView} />}
      <Dialog open={view === "edit"} onOpenChange={(open) => onView(open ? "edit" : null)}>
        <DialogContent className={sheet}>
          <GoalEditor close={() => onView(null)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
