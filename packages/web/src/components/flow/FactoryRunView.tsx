import type { FactoryRun, FactoryStep } from "@orcai/core/factory";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ApiError, api } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useProject } from "@/hooks/useProjects";
import {
  formatDuration,
  formatUnixTime,
  routableOutcomes,
  toFlowDefinition,
} from "@/lib/flow-graph";
import { cn } from "@/lib/utils";
import { FlowGraph, type GraphState } from "./FlowGraph";

import { LoopProgress } from "./LoopProgress";
import { RunProgress } from "./RunProgress";

const live = new Set(["running", "queued", "waiting", "uncertain"]);
export function activeStages(run: FactoryRun) {
  return run.status === "running" ? run.steps.filter((step) => live.has(step.status)) : [];
}

function stateMap(run: FactoryRun) {
  const states: Record<string, GraphState> = Object.create(null);
  for (const step of run.steps) {
    const previous = states[step.node_id];
    const count =
      (previous?.count ?? 0) + (live.has(step.status) && run.status === "running" ? 1 : 0);
    if (previous?.count) {
      previous.count = count;
      previous.visits = Math.max(previous.visits, step.attempt);
      continue;
    }
    states[step.node_id] = {
      status: step.status,
      visits: Math.max(previous?.visits ?? 0, step.attempt),
      outcome: step.outcome,
      count,
    };
  }
  return states;
}

export function runPath(id: string) {
  return `/flows/runs/${encodeURIComponent(id)}`;
}

export function FactoryRunView({ runId, inline = false }: { runId: string; inline?: boolean }) {
  const [params] = useSearchParams();
  const stepId = inline ? null : params.get("step");
  const query = useQuery({
    queryKey: ["factory-run", runId],
    queryFn: () => api.factory.run(runId),
    retry: false,
  });
  if (query.isPending) return <p role="status">Loading run…</p>;
  if (!query.data)
    return (
      <p className="text-error" role="alert">
        {query.error instanceof ApiError && query.error.status === 404
          ? `No Assistant factory run ${runId}.${inline ? " Use taskId to preview a task flow run." : ""}`
          : `Factory run unavailable. ${query.error?.message ?? ""}`}
      </p>
    );
  return (
    <>
      {query.error && (
        <p role="alert" className="text-error">
          Unable to refresh this run. {query.error.message}
        </p>
      )}
      {inline ? (
        <RunProgress run={query.data} />
      ) : (
        <RunDetails
          key={`${runId}:${stepId}`}
          run={query.data}
          stepId={stepId}
          stale={!!query.error}
        />
      )}
    </>
  );
}

function RunDetails({
  run,
  stale,
  stepId,
}: {
  run: FactoryRun;
  stale: boolean;
  stepId: string | null;
}) {
  const { data: project } = useProject(run.project_id);
  const graph = useMemo(() => toFlowDefinition(run.definition), [run.definition]);
  const [chosen, select] = useState<string>();
  const [visitId, selectVisit] = useState(stepId);
  const visit = run.steps.find((step) => step.id === visitId);
  const stages = activeStages(run);
  const selected =
    visit?.node_id ??
    chosen ??
    stages[0]?.node_id ??
    (run.status === "completed"
      ? run.steps
          .slice()
          .reverse()
          .find((s) => run.definition.nodes[s.node_id]?.kind === "agent" || s.summary)?.node_id
      : undefined) ??
    run.steps[run.steps.length - 1]?.node_id;
  const visits = run.steps.filter((step) => step.node_id === selected).reverse();
  const focus = visit ?? stages.find((s) => s.node_id === selected);
  if (focus) visits.unshift(...visits.splice(visits.indexOf(focus), 1));
  const tasks = [...new Set([...(run.task_id ? [run.task_id] : []), ...run.task_ids])];
  if (!graph) return <p className="text-error">Run definition unavailable.</p>;
  const limit = run.definition.limits;
  return (
    <section
      data-testid="factory-run"
      className="min-w-0 space-y-3 py-2 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex items-start justify-between gap-1">
        <div>
          <div className="flex flex-wrap items-center gap-x-3">
            <h2 className="font-medium text-base">
              {graph.name}{" "}
              <span className="text-xs font-normal text-muted-foreground">v{run.revision}</span>
            </h2>
            <span
              data-testid="factory-status"
              className={cn(
                "text-sm",
                run.status === "completed"
                  ? "text-secondary"
                  : run.status === "running"
                    ? "text-primary"
                    : "text-error",
              )}
            >
              {run.status}
            </span>
            {run.status === "completed" &&
              run.steps
                .filter((s) => run.definition.nodes[s.node_id]?.kind === "terminal")
                .map((s) => (
                  <span key={s.id} className="text-sm font-medium">
                    {s.node_id.replace(/_/g, " ")}
                  </span>
                ))}
          </div>
          <div className="text-xs text-muted-foreground">
            {project?.name ?? run.project_id} · Run {run.id} · {formatUnixTime(run.started_at)}
          </div>
        </div>
        <div className="shrink-0">
          {!stale && run.status === "running" && <CancelRun run={run} />}
        </div>
      </div>
      <div
        data-testid="factory-budget"
        className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums"
      >
        <span>
          Active time {formatDuration(0, run.elapsed_secs)} /{" "}
          {formatDuration(0, limit.execution_timeout_secs)}
        </span>
        <span>
          {run.tokens.toLocaleString()}
          {limit.max_tokens ? ` / ${limit.max_tokens.toLocaleString()}` : ""} tokens
        </span>
        <span>
          {stages.length} active · {run.steps.length} {run.steps.length === 1 ? "visit" : "visits"}
        </span>
      </div>
      {run.reason && <p className="text-sm text-error">{run.reason}</p>}
      {(tasks.length > 0 || run.parent_id) && (
        <div className="flex flex-wrap gap-x-4 text-sm">
          {run.parent_id && (
            <Link
              className="inline-flex items-center underline max-sm:min-h-11"
              to={runPath(run.parent_id)}
            >
              Parent run {run.parent_id}
            </Link>
          )}
          {tasks.map((id) => (
            <TaskLink key={id} id={id} />
          ))}
        </div>
      )}
      <FlowGraph
        progress={
          <LoopProgress
            graph={graph}
            steps={run.steps}
            running={run.status === "running"}
            selected={visits[0]?.id}
            select={selectVisit}
          />
        }
        log={
          <div className="divide-y divide-border" data-testid="factory-log">
            {run.steps.length === 0 && <p className="p-3">No visits yet</p>}
            {run.steps.map((step) => (
              <button
                key={step.id}
                data-testid="factory-log-entry"
                type="button"
                aria-pressed={visits[0]?.id === step.id}
                onClick={() => selectVisit(step.id)}
                className="block w-full min-h-11 px-4 py-2 text-left hover:bg-surface-low aria-pressed:bg-surface-highest"
              >
                <span className="flex flex-wrap items-baseline gap-x-3">
                  <strong className="font-medium">{step.node_id}</strong>
                  <span className="text-xs text-muted-foreground">Visit {step.attempt}</span>
                  <span>
                    {step.status}
                    {step.outcome && ` → ${step.outcome}`}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {formatUnixTime(step.started_at)}
                  </span>
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {step.summary || step.reason || step.phase}
                </span>
              </button>
            ))}
          </div>
        }
        inspector={
          selected && (
            <div>
              <strong>{selected}</strong> · {graph.nodeById[selected]?.kind}
              <p>{graph.nodeById[selected]?.description}</p>
              {visits[0] ? (
                <Visit key={visits[0].id} step={visits[0]} run={run} outcomes={[]} stale />
              ) : (
                <p>No visits yet</p>
              )}
            </div>
          )
        }
        definition={graph}
        states={stateMap(run)}
        selectedNodeId={selected}
        onSelectNode={(id) => {
          selectVisit(null);
          select(id);
        }}
      />
      {(stages.length > 1 || (stages.length === 1 && visits[0]?.id !== stages[0].id)) && (
        <div data-testid="factory-active-stages" className="flex gap-1 flex-wrap">
          {stages.map((s) => (
            <Button
              key={s.id}
              type="button"
              variant={s.id === visits[0]?.id ? "outline" : "ghost"}
              size="sm"
              aria-pressed={s.id === visits[0]?.id}
              className="max-w-full whitespace-normal h-auto min-h-8 max-sm:min-h-11"
              onClick={() => selectVisit(s.id)}
              data-testid="factory-stage"
            >
              {s.node_id} · {s.status} · visit {s.attempt}
            </Button>
          ))}
        </div>
      )}
      {selected && (
        <section
          aria-label={`${selected} visits`}
          data-testid="factory-stage-detail"
          className="space-y-2"
        >
          <h3 className="font-medium text-sm">
            {selected}{" "}
            <span className="text-muted-foreground font-normal">
              · {graph.nodeById[selected]?.kind}
            </span>
          </h3>
          {graph.nodeById[selected]?.description && <p>{graph.nodeById[selected].description}</p>}
          {visits[0] ? (
            <Visit
              run={run}
              step={visits[0]}
              key={visits[0].id}
              outcomes={routableOutcomes(graph, selected)}
              stale={stale}
            />
          ) : (
            <p className="text-muted-foreground">No visits yet</p>
          )}
          {visits.length > 1 && (
            <details className="text-sm" key={selected}>
              <summary className="cursor-pointer py-2 max-sm:min-h-11">
                Other visits ({visits.length - 1})
              </summary>
              <div className="divide-y divide-border">
                {visits.slice(1).map((step) => (
                  <Visit
                    key={step.id}
                    step={step}
                    run={run}
                    stale={stale}
                    outcomes={routableOutcomes(graph, selected)}
                  />
                ))}
              </div>
            </details>
          )}
        </section>
      )}
    </section>
  );
}

function CancelRun({ run }: { run: FactoryRun }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const cancel = useMutation({
    mutationFn: () => api.factory.cancel(run.id),
    onSuccess: (result) => {
      qc.setQueryData(["factory-run", run.id], result);
      qc.invalidateQueries({ queryKey: ["task-factory-runs"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
    },
    onSettled: () => {
      setConfirm(false);
      qc.invalidateQueries({ queryKey: ["factory-run", run.id] });
    },
  });
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-testid="factory-cancel"
        className="max-sm:min-h-11 text-error"
        onClick={() => setConfirm(true)}
      >
        Cancel run
      </Button>
      <ConfirmDialog
        open={confirm}
        onCancel={() => setConfirm(false)}
        onConfirm={() => cancel.mutate()}
        isPending={cancel.isPending}
        title="Cancel this run?"
        description={`Stop ${run.definition.name} (${run.id}) and its active child runs. External actions may still finish.`}
        confirmLabel="Cancel run"
      />
      {cancel.error && (
        <p role="alert" className="text-error">
          {cancel.error.message}
        </p>
      )}
    </>
  );
}

function TaskLink({ id }: { id: string }) {
  return (
    <Link
      className="underline inline-flex items-center max-sm:min-h-11"
      to={`/tasks/${encodeURIComponent(id)}`}
    >
      Task {id}
    </Link>
  );
}

function Visit({
  run,
  step,
  outcomes,
  stale,
}: {
  run: FactoryRun;
  step: FactoryStep;
  outcomes: string[];
  stale: boolean;
}) {
  const node = run.definition.nodes[step.node_id];
  const human = step.status === "waiting" && node?.kind === "human";
  const child = node?.kind === "subflow" ? step.child_id : null;
  const job = node?.kind === "job" ? node.job_id : null;
  const pending = run.status === "running" && live.has(step.status);
  const linkedTask =
    step.task_id && step.task_id !== run.task_id && !run.task_ids.includes(step.task_id)
      ? step.task_id
      : null;
  return (
    <div data-testid="factory-visit" className="py-1 space-y-1">
      <div className="flex gap-x-3 flex-wrap text-xs text-muted-foreground">
        <span>
          Visit {step.attempt} · {step.status}
          {step.outcome && ` → ${step.outcome}`}
        </span>
        {step.started_at && <span>{formatDuration(step.started_at, step.ended_at)}</span>}
        <span>{step.tokens.toLocaleString()} tokens</span>
      </div>
      {(linkedTask || step.session_id || child || (step.job_run_id && job)) && (
        <div className="flex flex-wrap gap-x-4">
          {linkedTask && <TaskLink id={linkedTask} />}
          {child && (
            <Link
              className="inline-flex items-center underline max-sm:min-h-11"
              data-testid="factory-child"
              to={runPath(child)}
            >
              Child run {child}
            </Link>
          )}
          {step.job_run_id && job && (
            <Link
              className="inline-flex items-center underline max-sm:min-h-11"
              data-testid="factory-job-run"
              to={`/jobs/${encodeURIComponent(job)}?run=${encodeURIComponent(step.job_run_id)}`}
            >
              Job run {step.job_run_id}
            </Link>
          )}
          {step.session_id && (
            <Link
              data-testid="factory-session"
              className="inline-flex items-center font-medium text-primary underline underline-offset-4 max-sm:min-h-11"
              to={`/chat?sessionLive=${encodeURIComponent(step.session_id)}`}
            >
              Open session
            </Link>
          )}
        </div>
      )}
      {pending && (step.phase || step.due || step.activity_at) && (
        <div
          data-testid="factory-health"
          className="flex flex-wrap gap-x-3 text-xs text-muted-foreground"
        >
          {step.phase && <span>Agent · {step.phase}</span>}
          {step.activity_at && <span>Last activity {formatUnixTime(step.activity_at)}</span>}
          {step.due && (
            <span>
              {node?.kind === "timer" ? "Resumes" : "Due"} {formatUnixTime(step.due)}
            </span>
          )}
        </div>
      )}
      {human && <p className="mt-2 whitespace-pre-wrap">{node?.prompt}</p>}
      {step.reason && step.reason !== "human" && (
        <p
          className={
            step.status === "failed" || step.status === "uncertain"
              ? "text-error"
              : "text-muted-foreground"
          }
        >
          {step.reason}
        </p>
      )}
      {node?.kind === "agent" && step.status === "succeeded" && !step.summary?.trim() && (
        <p role="status">This agent returned no summary.</p>
      )}
      {step.summary && (
        <p className="whitespace-pre-wrap max-h-40 overflow-y-auto">{step.summary}</p>
      )}
      {step.diagnostic && step.diagnostic !== step.reason && (
        <details data-testid="factory-diagnostic">
          <summary className="cursor-pointer py-2 max-sm:min-h-11">Recovery notes</summary>
          <p className="whitespace-pre-wrap max-h-40 overflow-y-auto">{step.diagnostic}</p>
        </details>
      )}
      {step.evidence.length > 0 && (
        <details data-testid="factory-evidence">
          <summary className="cursor-pointer py-2 max-sm:min-h-11">
            Evidence ({step.evidence.length})
          </summary>
          <ul className="space-y-1">
            {[...new Set(step.evidence)].map((item) => (
              <li key={item} className="whitespace-pre-wrap text-xs font-mono">
                <Evidence item={item} jobId={run.definition.nodes[step.node_id]?.job_id} />
              </li>
            ))}
          </ul>
        </details>
      )}
      {!stale && run.status === "running" && (human || step.status === "uncertain") && (
        <Decision
          run={run}
          step={step}
          choices={human ? [...new Set(outcomes)] : ["passed", "failed"]}
        />
      )}
    </div>
  );
}

function Evidence({ item, jobId }: { item: string; jobId: string | undefined }) {
  if (/^\/flows\/runs\/[a-zA-Z0-9_-]+$/.test(item))
    return (
      <Link className="underline inline-flex items-center max-sm:min-h-11" to={item}>
        Child run {item.slice("/flows/runs/".length)}
      </Link>
    );
  const jobRun = /^job_run:([a-zA-Z0-9_-]+)$/.exec(item);
  if (jobRun && jobId)
    return (
      <Link
        className="underline inline-flex items-center max-sm:min-h-11"
        to={`/jobs/${encodeURIComponent(jobId)}?run=${jobRun[1]}`}
      >
        Job run {jobRun[1]}
      </Link>
    );
  return item;
}

function Decision({
  run,
  step,
  choices,
}: {
  run: FactoryRun;
  step: FactoryStep;
  choices: string[];
}) {
  const qc = useQueryClient();
  const id = useId();
  const [outcome, setOutcome] = useState("");
  const [summary, setSummary] = useState("");
  const [confirm, setConfirm] = useState(false);
  const uncertain = step.status === "uncertain";
  const answer = useMutation({
    mutationFn: () =>
      api.factory.answer(run.id, {
        step_id: step.id,
        outcome: outcome.trim(),
        summary: summary.trim() || undefined,
      }),
    onSuccess: (result) => {
      qc.setQueryData(["factory-run", run.id], result);
      qc.invalidateQueries({ queryKey: ["task-factory-runs"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
    },
    onSettled: () => {
      setConfirm(false);
      qc.invalidateQueries({ queryKey: ["factory-run", run.id] });
    },
  });
  return (
    <div className="space-y-2 pt-1 max-w-xl" data-testid="factory-decision">
      {uncertain && (
        <p className="text-error">
          Check the external result before continuing. Record what you verified.
        </p>
      )}
      <label className="block text-sm" htmlFor={`${id}-outcome`}>
        Outcome
        {choices.length ? (
          <select
            id={`${id}-outcome`}
            data-testid="factory-outcome"
            className="block w-full mt-1 bg-background border border-control-border rounded-md px-2 min-h-11 sm:min-h-9 text-base sm:text-sm"
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
          >
            <option value="">Choose outcome</option>
            {choices.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        ) : (
          <Input
            id={`${id}-outcome`}
            data-testid="factory-outcome"
            value={outcome}
            maxLength={128}
            onChange={(e) => setOutcome(e.target.value)}
          />
        )}
      </label>
      <label className="block text-sm" htmlFor={`${id}-summary`}>
        {uncertain ? "Verification notes" : "Feedback (optional)"}
        <Textarea
          id={`${id}-summary`}
          data-testid="factory-summary"
          className="mt-1 text-base sm:text-sm"
          rows={2}
          value={summary}
          maxLength={4000}
          onChange={(e) => setSummary(e.target.value)}
        />
      </label>
      {answer.error && (
        <p role="alert" className="text-error">
          {answer.error.message}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        className="max-sm:min-h-11"
        data-testid="factory-answer"
        disabled={!outcome.trim() || (uncertain && !summary.trim()) || answer.isPending}
        onClick={() => setConfirm(true)}
      >
        {uncertain ? "Record result" : "Submit decision"}
      </Button>
      <ConfirmDialog
        open={confirm}
        onCancel={() => setConfirm(false)}
        onConfirm={() => answer.mutate()}
        title={uncertain ? "Record verified result?" : "Submit decision?"}
        description={`${run.definition.name} · ${step.node_id} · Visit ${step.attempt}. Submitting “${outcome}” can start the next step.`}
        confirmLabel="Submit"
        variant="warning"
        isPending={answer.isPending}
      />
    </div>
  );
}
