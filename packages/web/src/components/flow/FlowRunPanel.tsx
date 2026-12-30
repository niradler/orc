import { ArrowUpRight, CircleStop, GitBranch, UserCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import type { FlowNodeRun, FlowRun } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { FlowDetailSheet } from "@/components/flow/FlowDetailSheet";
import { FlowGraph } from "@/components/flow/FlowGraph";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useHaltFlow, useResumeFlow, useTaskFlow } from "@/hooks/useFlows";
import {
  awaitingHumanRun,
  describeCondition,
  type FlowGraphDefinition,
  formatDuration,
  formatUnixTime,
  isLive,
  nodeLedgerStates,
  routableOutcomes,
  toFlowDefinition,
} from "@/lib/flow-graph";
import { sessionHomeSearch } from "@/lib/session-home";
import { LoopProgress } from "./LoopProgress";

/** Vars the runner injects into every run - not worth showing as flow state. */
const RESERVED_VARS = new Set([
  "task_id",
  "task_title",
  "project_id",
  "skill_name",
  "required_review",
  "max_review_rounds",
]);

const RUN_STATUS_COLORS: Record<string, string> = {
  running: "bg-primary/15 text-primary border-primary/40",
  completed: "bg-secondary/15 text-secondary border-secondary/40",
  halted: "bg-error/15 text-error border-error/40",
  cancelled: "bg-surface-highest text-outline border-outline-variant",
};

const NODE_STATUS_COLORS: Record<string, string> = {
  pending: "text-primary",
  running: "text-primary",
  awaiting_human: "text-tertiary",
  succeeded: "text-secondary",
  failed: "text-error",
  cancelled: "text-outline",
  skipped: "text-outline",
};

function Chip({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex px-2 py-0.5 font-label text-xs rounded-md border ${
        className ?? "bg-surface-highest border-surface-highest text-on-surface-variant"
      }`}
    >
      {children}
    </span>
  );
}

interface FlowRunPanelProps {
  taskId: string;
  projectId?: string | null | undefined;
  runId?: string;
  hideEmpty?: boolean;
  inline?: boolean;
}

export function FlowRunPanel({
  taskId,
  projectId,
  runId,
  hideEmpty,
  inline = false,
}: FlowRunPanelProps) {
  const { data: run, isLoading, error } = useTaskFlow(taskId, runId);

  if (isLoading) {
    return <div className="font-body text-sm text-outline">Loading flow…</div>;
  }
  if (!run) {
    if (error)
      return (
        <p role="alert" className="text-error">
          Task flow unavailable. {error.message}
        </p>
      );
    if (hideEmpty) return null;
    return (
      <div className="font-body text-sm text-outline" data-testid="flow-run-empty">
        {runId
          ? `Flow run ${runId} is unavailable.`
          : inline
            ? `No flow run for task ${taskId}.`
            : "No flow has run on this task yet."}
      </div>
    );
  }

  return (
    <FlowRunBody key={run.id} inline={inline} run={run} taskId={taskId} projectId={projectId} />
  );
}

function FlowRunBody({
  inline,
  run,
  taskId,
  projectId,
}: {
  inline: boolean;
  run: FlowRun;
  taskId: string;
  projectId?: string | null | undefined;
}) {
  const [selection, setSelection] = useState<{ nodeId: string; visit?: string } | null>(null);
  const selectedNodeId = selection?.nodeId ?? null;
  const definition = useMemo(() => toFlowDefinition(run.definition), [run.definition]);
  const states = useMemo(() => nodeLedgerStates(run), [run]);
  const { search } = useLocation();
  const selectedVisit = selectedNodeId
    ? (states[selectedNodeId]?.runs.find((row) => visitKey(row) === selection?.visit) ??
      states[selectedNodeId]?.focus)
    : undefined;
  const inspector = definition && selectedNodeId && (
    <div className="space-y-2 [overflow-wrap:anywhere]" data-testid="flow-step-inspector">
      {selectedVisit && (
        <div className="text-sm">
          <div className="flex flex-wrap gap-x-3 items-center">
            <span>
              Visit {selectedVisit.attempt}
              {selectedVisit.retry ? `, retry ${selectedVisit.retry}` : ""} ·{" "}
              {selectedVisit.status.replace(/_/g, " ")}{" "}
              {selectedVisit.outcome && `→ ${selectedVisit.outcome}`}
            </span>
            {selectedVisit.gateway_session_id && (
              <Link
                data-testid="flow-step-session"
                className="inline-flex items-center underline underline-offset-4 max-md:min-h-11"
                to={`/chat${sessionHomeSearch(search, { viewId: selectedVisit.gateway_session_id })}`}
              >
                Open session
              </Link>
            )}
          </div>
          {selectedVisit.summary && <p className="whitespace-pre-wrap">{selectedVisit.summary}</p>}
          {selectedVisit.error && <p className="text-error">{selectedVisit.error}</p>}
        </div>
      )}
      <NodeDetail definition={definition} nodeId={selectedNodeId} />
    </div>
  );
  const waiting = useMemo(() => awaitingHumanRun(run), [run]);
  const halt = useHaltFlow();
  const [halting, setHalting] = useState(false);
  const [viewingFlow, setViewingFlow] = useState(false);

  const ledger = (
    <Ledger
      run={run}
      definition={definition}
      selectedVisit={selection?.visit}
      onSelectVisit={(nodeId, visit) =>
        setSelection(selection?.visit === visit ? null : { nodeId, visit })
      }
    />
  );
  const flowVars = Object.entries(run.vars).filter(([k]) => !RESERVED_VARS.has(k));
  const metricVars = new Set(run.nodes.map((node) => `${node.node_id}_metric`));
  const metrics = flowVars.filter(
    ([key, value]) => metricVars.has(key) && typeof value === "number",
  );

  return (
    <div className="min-w-0 space-y-4" data-testid="flow-run-panel" data-flow-status={run.status}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {/* An inline (flow_source "task") definition has no named flow to open;
              its graph is the one drawn below. */}
          {inline || run.flow_source === "task" ? (
            <span
              className="font-body text-sm text-on-surface truncate"
              data-testid="flow-run-name"
            >
              {run.flow_name}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setViewingFlow(true)}
              className="font-body text-sm text-primary hover:underline truncate"
              data-testid="flow-run-name"
            >
              {run.flow_name}
            </button>
          )}
          <Chip>{run.flow_source}</Chip>
          <Chip className={RUN_STATUS_COLORS[run.status]}>{run.status}</Chip>
        </div>
        {inline && (
          <Link to={`/tasks/${taskId}`} className="text-xs text-primary hover:underline">
            Open task
          </Link>
        )}
        {!inline && run.status === "running" && (
          <Button
            variant="ghost"
            data-testid="flow-halt-button"
            size="sm"
            onClick={() => setHalting(true)}
            className="font-label text-xs bg-error/10 text-error border border-error/30 hover:bg-error/20 min-h-11 sm:min-h-9 px-3"
          >
            <CircleStop size={11} className="mr-1" />
            Halt
          </Button>
        )}
      </div>

      {run.halt_reason && (
        <div
          className="p-2 rounded-lg border border-border bg-transparent space-y-0.5"
          data-testid="flow-halt-reason"
          data-halt-reason={run.halt_reason}
        >
          <div className="font-label text-xs font-medium text-error">
            Halted: {run.halt_reason.replace(/_/g, " ")}
          </div>
          {run.halt_description && (
            <div className="font-body text-sm text-on-surface-variant">{run.halt_description}</div>
          )}
        </div>
      )}

      {definition ? (
        <div>
          <FlowGraph
            progress={
              <LoopProgress
                graph={definition}
                steps={run.nodes.map((node) => ({ ...node, id: visitKey(node) }))}
                running={run.status === "running"}
                selected={selection?.visit}
                select={(visit, nodeId) => setSelection({ nodeId, visit })}
              />
            }
            definition={definition}
            states={states}
            inspector={inspector}
            fullLog={<div className="p-2">{ledger}</div>}
            selectedNodeId={selectedNodeId}
            onSelectNode={(nodeId) => setSelection({ nodeId })}
          />
        </div>
      ) : (
        <div className="font-body text-sm text-outline">
          This run did not record a readable definition, so its graph cannot be drawn.
        </div>
      )}

      {inspector}
      {!inline && waiting && (
        <HumanGateForm
          taskId={taskId}
          nodeRun={waiting}
          definition={definition}
          isHalting={halt.isPending}
        />
      )}

      {ledger}
      {inline && metrics.length > 0 && (
        <div className="space-y-1" data-testid="flow-run-metrics">
          <div className="font-label text-xs font-medium text-outline">Latest recorded metrics</div>
          <div className="flex flex-wrap gap-1">
            {metrics.map(([key, value]) => (
              <Chip key={key}>
                {key.slice(0, -"_metric".length)} {JSON.stringify(value)}
              </Chip>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-x-4 gap-y-1">
        <RunFact label="Executions">
          {run.node_executions}
          {definition?.limits.max_node_executions
            ? ` / ${definition.limits.max_node_executions}`
            : ""}
        </RunFact>
        <RunFact label="Elapsed">{formatDuration(run.started_at, run.ended_at)}</RunFact>
        <RunFact label="Started">{formatUnixTime(run.started_at)}</RunFact>
        <RunFact label="Ended">{formatUnixTime(run.ended_at)}</RunFact>
      </div>

      {!inline && flowVars.length > 0 && (
        <div className="space-y-1" data-testid="flow-run-vars">
          <div className="font-label text-xs font-medium text-outline">Run vars</div>
          <div className="flex flex-wrap gap-1">
            {flowVars.map(([key, value]) => (
              <Chip key={key}>
                {key}={JSON.stringify(value)}
              </Chip>
            ))}
          </div>
        </div>
      )}

      <FlowDetailSheet
        flowName={viewingFlow ? run.flow_name : null}
        projectId={projectId ?? undefined}
        open={viewingFlow}
        onClose={() => setViewingFlow(false)}
      />

      <ConfirmDialog
        open={halting}
        title="Halt Flow"
        description={`Stop flow "${run.flow_name}" and kill any live agent sessions for this task? The task keeps its current status.`}
        confirmLabel="Halt"
        variant="destructive"
        isPending={halt.isPending}
        onConfirm={() =>
          halt.mutate(
            { taskId, reason: "halted from the web dashboard" },
            { onSuccess: () => setHalting(false) },
          )
        }
        onCancel={() => setHalting(false)}
      />
    </div>
  );
}

function RunFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-0.5">
      <div className="font-label text-xs font-medium text-outline">{label}</div>
      <div className="font-body text-sm text-on-surface-variant">{children}</div>
    </div>
  );
}

function HumanGateForm({
  taskId,
  nodeRun,
  definition,
  isHalting,
}: {
  taskId: string;
  nodeRun: FlowNodeRun;
  definition: FlowGraphDefinition | null;
  isHalting: boolean;
}) {
  // Exactly the verdicts this node's own edges can route - the same list the API
  // validates against. Empty means the node has only a catch-all edge, and the
  // API will accept whatever it is given, so ask for it instead of guessing.
  const outcomes = useMemo(
    () => (definition ? routableOutcomes(definition, nodeRun.node_id) : []),
    [definition, nodeRun.node_id],
  );
  const resume = useResumeFlow();
  const [outcome, setOutcome] = useState<string>(outcomes[0] ?? "");
  const [comment, setComment] = useState("");

  const chosen = outcome.trim();

  return (
    <div
      className="p-3 rounded-lg border border-border bg-transparent space-y-3"
      data-testid="flow-gate-form"
      data-gate-node={nodeRun.node_id}
    >
      <div className="flex items-center gap-1.5 font-label text-xs font-medium text-tertiary">
        <UserCheck size={12} />
        Waiting for you at “{nodeRun.node_id}”
      </div>
      {definition?.nodeById[nodeRun.node_id]?.prompt && (
        <div className="font-body text-sm text-on-surface whitespace-pre-wrap">
          {definition.nodeById[nodeRun.node_id]?.prompt}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label className="font-label text-xs font-medium text-outline">Outcome</Label>
          {outcomes.length === 0 && (
            <HelpPopover label="Outcome" testId="flow-gate-outcome-help">
              This node routes everything through a catch-all edge, so any outcome continues the
              flow.
            </HelpPopover>
          )}
        </div>
        {outcomes.length > 0 ? (
          <Select value={outcome} onValueChange={setOutcome}>
            <SelectTrigger
              aria-label="Outcome"
              data-testid="flow-gate-outcome"
              className="bg-background border-control-border text-on-surface font-label text-sm min-h-11 sm:min-h-9"
            >
              <SelectValue placeholder="Pick an outcome" />
            </SelectTrigger>
            <SelectContent className="bg-surface-highest border-surface-highest">
              {outcomes.map((o) => (
                <SelectItem key={o} value={o} className="font-label text-xs">
                  {o}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            aria-label="Outcome"
            data-testid="flow-gate-outcome-input"
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            placeholder="e.g. approved"
            className="bg-background border-control-border text-on-surface font-body text-sm min-h-11 sm:min-h-9"
          />
        )}
      </div>

      <div className="space-y-1.5">
        <Label className="font-label text-xs font-medium text-outline">
          Comment (posted on the task)
        </Label>
        <Textarea
          aria-label="Comment posted on the task"
          data-testid="flow-gate-comment"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Why this outcome…"
          className="bg-background border-control-border text-on-surface font-body text-sm resize-none"
          rows={2}
        />
      </div>

      {resume.error && (
        <div className="font-body text-sm text-error" data-testid="flow-gate-error">
          {(resume.error as Error).message}
        </div>
      )}

      <div className="flex justify-end">
        <Button
          data-testid="flow-gate-submit"
          size="sm"
          disabled={resume.isPending || isHalting || chosen.length === 0}
          onClick={() =>
            resume.mutate(
              {
                taskId,
                outcome: chosen,
                ...(comment.trim() ? { summary: comment.trim() } : {}),
                author: "human",
              },
              { onSuccess: () => setComment("") },
            )
          }
          className="font-label text-sm bg-primary text-primary-foreground hover:bg-primary/90 min-h-11 sm:min-h-9 px-3"
        >
          {resume.isPending ? "Resuming…" : "Resume flow"}
        </Button>
      </div>
    </div>
  );
}

function NodeDetail({ definition, nodeId }: { definition: FlowGraphDefinition; nodeId: string }) {
  const node = definition.nodeById[nodeId];
  if (!node) return null;
  // Keep each edge's position in the definition: it is the edge's only identity
  // (two edges may share from/to and differ only in `when`) and the order is
  // what decides which one wins.
  const outgoing = definition.edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => edge.from === nodeId);

  return (
    <div
      className="p-2 rounded-lg border border-surface-highest bg-surface-highest/30 space-y-2"
      data-testid="flow-node-detail"
      data-node-id={nodeId}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-body text-sm font-medium text-on-surface">{node.id}</span>
        <Chip>{node.kind}</Chip>
        {node.skill && <Chip>skill {node.skill}</Chip>}
        {node.role && <Chip>{node.role}</Chip>}
        {node.task_status && <Chip>sets {node.task_status}</Chip>}
        {node.max_visits !== undefined && <Chip>max {node.max_visits} visits</Chip>}
        {node.routing === "all" && <Chip>fan out</Chip>}
        {node.join && (
          <Chip>
            join {node.join.mode} of {node.join.from.join(", ")}
          </Chip>
        )}
        {node.on_error && <Chip>on error → {node.on_error}</Chip>}
      </div>
      {node.description && (
        <div className="font-body text-sm text-on-surface-variant">{node.description}</div>
      )}
      {outgoing.length > 0 && (
        <div className="space-y-0.5">
          <div className="font-label text-xs font-medium text-outline">
            Outgoing edges (first match wins)
          </div>
          {outgoing.map(({ edge, index }, i) => (
            <div
              key={index}
              className="font-mono text-xs text-on-surface-variant"
              data-testid="flow-node-detail-edge"
            >
              {i + 1}. → {edge.to}{" "}
              <span className="text-outline">when {describeCondition(edge.when)}</span>
              {edge.label && <span className="text-outline"> ({edge.label})</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function visitKey(row: FlowNodeRun) {
  return `${row.node_id}-${row.attempt}-${row.retry}`;
}

function Ledger({
  run,
  definition,
  selectedVisit,
  onSelectVisit,
}: {
  run: FlowRun;
  definition: FlowGraphDefinition | null;
  selectedVisit: string | undefined;
  onSelectVisit: (nodeId: string, visit: string) => void;
}) {
  const { search } = useLocation();
  return (
    <div className="space-y-1">
      <div className="font-label text-xs font-medium text-outline">
        Ledger ({run.nodes.length} {run.nodes.length === 1 ? "visit" : "visits"})
      </div>
      {run.nodes.length === 0 ? (
        <div className="font-body text-sm text-outline">Nothing has run yet.</div>
      ) : (
        <div className="space-y-1">
          {run.nodes.map((nodeRun, index) => {
            const { node_id, attempt, retry, gateway_session_id } = nodeRun;
            const visit = visitKey(nodeRun);
            const showReviewer =
              definition?.nodeById[node_id]?.role === "reviewer" &&
              node_id.toLowerCase() !== "reviewer";
            const context = `visit ${attempt}${retry ? `, retry ${retry}` : ""}`;
            return (
              <div
                key={visit}
                data-testid="flow-ledger-row"
                data-node-id={nodeRun.node_id}
                data-node-status={nodeRun.status}
                data-node-outcome={nodeRun.outcome ?? ""}
                className={`grid w-full grid-cols-[minmax(0,1fr)_auto] items-start rounded-lg border transition-colors [overflow-wrap:anywhere] ${
                  selectedVisit === visit
                    ? "border-primary/40 bg-primary/5"
                    : "border-surface-highest bg-surface-highest/40 hover:bg-surface-highest/70"
                }`}
              >
                <button
                  type="button"
                  data-testid="flow-ledger-select"
                  aria-pressed={selectedVisit === visit}
                  onClick={() => onSelectVisit(node_id, visit)}
                  className="min-h-11 min-w-0 rounded-lg p-2 text-left md:min-h-8"
                >
                  <span className="flex items-baseline gap-2">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="shrink-0 font-label text-xs text-outline">
                          {index + 1}
                        </span>
                        <span className="min-w-0 font-body text-sm text-on-surface">{node_id}</span>
                      </span>
                      {showReviewer && (
                        <span className="font-label text-xs text-outline">Reviewer</span>
                      )}
                      <span className="font-label text-xs text-outline">{context}</span>
                      <span
                        className={`font-label text-xs  ${
                          NODE_STATUS_COLORS[nodeRun.status] ?? "text-outline"
                        }`}
                      >
                        {nodeRun.status.replace(/_/g, " ")}
                      </span>
                      {nodeRun.outcome && (
                        <span className="font-label text-xs text-primary">→ {nodeRun.outcome}</span>
                      )}
                    </span>
                    {/* A queued or parked node has no started_at, so fall back to
                    when the row was written - the same COALESCE the runner uses
                    to decide how long a gate has been waiting. */}
                    <span className="ml-auto shrink-0 font-label text-xs text-outline">
                      {formatDuration(nodeRun.started_at ?? nodeRun.created_at, nodeRun.ended_at)}
                      {nodeRun.started_at === null && isLive(nodeRun.status) ? " waiting" : ""}
                    </span>
                  </span>
                  {nodeRun.summary && (
                    <span className="block font-body text-sm text-on-surface-variant mt-1 whitespace-pre-wrap">
                      {nodeRun.summary}
                    </span>
                  )}
                  {nodeRun.error && (
                    <span className="block font-body text-sm text-error mt-1 whitespace-pre-wrap">
                      {nodeRun.error}
                    </span>
                  )}
                </button>
                {gateway_session_id && (
                  <Button
                    asChild
                    variant="ghost"
                    size="icon"
                    aria-label={`Open session for ${node_id}, ${context}`}
                    className="size-11 text-on-surface-variant md:size-8 any-pointer-coarse:min-w-11"
                  >
                    <Link
                      to={`/chat${sessionHomeSearch(search, { viewId: gateway_session_id })}`}
                      data-testid="flow-ledger-session-link"
                    >
                      <ArrowUpRight aria-hidden="true" />
                    </Link>
                  </Button>
                )}
                {nodeRun.worktree_branch && (
                  <div
                    className="col-span-2 flex min-w-0 flex-wrap gap-x-2 px-2 pb-2 font-mono text-xs text-on-surface-variant"
                    data-testid="flow-ledger-worktree"
                  >
                    <span className="shrink-0">{nodeRun.worktree_branch}</span>
                    <span className="min-w-0 truncate" title={nodeRun.cwd ?? undefined}>
                      {nodeRun.cwd}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Header used by the task sheet so the section reads as one thing. */
export function FlowSectionHeading({ children }: { children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 font-label text-xs font-medium text-outline">
      <GitBranch size={12} />
      Flow
      {children}
    </div>
  );
}
