import type { FactoryRun } from "@orcai/core/factory";
import { ArrowUpRight, Check, Circle, CircleAlert, CircleX, Pause, Workflow } from "lucide-react";
import { Link } from "react-router-dom";
import type { FlowRun } from "@/api/client";
import { isLive } from "@/lib/flow-graph";
import { cn } from "@/lib/utils";

export function flowRunPath(id: string, taskId?: string | null) {
  const path = taskId ? `/tasks/${encodeURIComponent(taskId)}` : "";
  return `/flows${path}/runs/${encodeURIComponent(id)}`;
}

function approvalDecision(outcome: string | null) {
  switch (outcome?.trim().toLowerCase()) {
    case "reject":
    case "rejected":
    case "deny":
    case "denied":
    case "decline":
    case "declined":
      return "Rejected";
    case "request_changes":
    case "changes_requested":
      return "Changes requested";
    default:
      return null;
  }
}

export function RunProgress({ run, row = false }: { run: FlowRun | FactoryRun; row?: boolean }) {
  const task = "nodes" in run;
  const name = task ? run.flow_name : run.definition.name;
  const visits = task ? run.nodes : run.steps;
  const active = (status: string) =>
    run.status === "running" &&
    (isLive(status) || ["queued", "waiting", "uncertain"].includes(status));
  const current = visits.filter((visit) => active(visit.status));
  const recent = visits.filter((visit) => !active(visit.status)).slice(-6);
  const visible = [...recent, ...current].slice(-6);
  const summary = [...visits].reverse().find((visit) => visit.summary)?.summary;
  const href = flowRunPath(run.id, task ? run.task_id : null);
  if (row)
    return (
      <Link
        to={href}
        className="flex min-h-9 items-center gap-2 rounded px-2 text-xs hover:bg-surface-high max-sm:min-h-11"
      >
        <Workflow size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 py-1">
          <span
            data-testid="inspector-flow-name"
            className="block font-medium [overflow-wrap:anywhere]"
          >
            {name}
          </span>
          <span className="block truncate text-muted-foreground">
            {current[0]?.node_id.replace(/_/g, " ") ?? run.status}
          </span>
        </span>
        <ArrowUpRight size={14} className="shrink-0" />
      </Link>
    );
  return (
    <div
      data-testid={task ? "task-run-progress" : "factory-run"}
      data-flow-status={run.status}
      className="min-w-0 max-w-xl space-y-2 rounded-xl border border-border bg-surface p-3 text-sm"
    >
      <div className="flex items-center gap-2">
        <Workflow size={16} className="shrink-0 text-primary" />
        <strong className="min-w-0 truncate font-medium">{name}</strong>
        {!task && <span className="text-xs text-muted-foreground">v{run.revision}</span>}
        <Link
          to={href}
          data-testid={task ? "task-open-run" : "factory-open-run"}
          className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-primary hover:underline max-sm:min-h-11"
        >
          View flow <ArrowUpRight size={14} />
        </Link>
      </div>
      <div aria-live="polite" className="space-y-2">
        <ol aria-label="Recent steps" className="flex flex-wrap items-center gap-y-1.5">
          {visible.map((step, index) => {
            const live = active(step.status);
            const waiting = ["waiting", "awaiting_human", "uncertain"].includes(step.status);
            const failed = step.status === "failed";
            const kind =
              "node_kind" in step
                ? step.node_kind
                : !task && run.definition.nodes[step.node_id]?.kind;
            const decision =
              step.status === "succeeded" && kind === "human"
                ? approvalDecision(step.outcome)
                : null;
            const Icon = decision
              ? CircleX
              : failed
                ? CircleAlert
                : waiting
                  ? Pause
                  : step.status === "succeeded"
                    ? Check
                    : Circle;
            return (
              <li
                key={"id" in step ? step.id : `${step.node_id}-${step.attempt}-${step.retry}`}
                className="flex min-w-0 max-w-full items-center"
              >
                {index > 0 && <span className="h-px w-2 shrink-0 bg-border" />}
                <span
                  data-testid="flow-progress-step"
                  data-node-id={step.node_id}
                  data-node-status={step.status}
                  aria-current={live ? "step" : undefined}
                  className={cn(
                    "flex min-w-0 items-center gap-1 rounded-full border border-border px-2 py-1 text-xs",
                    live && "border-primary bg-primary/10 text-primary",
                    (failed || decision) && "text-error",
                  )}
                >
                  <Icon
                    size={12}
                    aria-hidden
                    className={cn(
                      "shrink-0",
                      live && "motion-safe:animate-pulse",
                      !decision && step.status === "succeeded" && "text-secondary",
                    )}
                  />
                  <span className="truncate">{step.node_id.replace(/_/g, " ")}</span>
                  {decision ? (
                    <span className="shrink-0 font-medium">{decision}</span>
                  ) : (
                    <span className="sr-only">{step.status}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
        <p className="line-clamp-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            {current.some((step) => step.status === "awaiting_human")
              ? "Awaiting approval"
              : run.status}
          </span>
          {summary && ` · ${summary}`}
        </p>
      </div>
    </div>
  );
}
