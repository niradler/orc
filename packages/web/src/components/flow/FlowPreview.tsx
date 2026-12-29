import type { FactoryDraft } from "@orcai/core/factory";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTaskFlow } from "@/hooks/useFlows";
import { useProject } from "@/hooks/useProjects";
import {
  describeCondition,
  type FlowGraphDefinition,
  routableOutcomes,
  toFlowDefinition,
} from "@/lib/flow-graph";
import { FactoryRunView } from "./FactoryRunView";
import { FlowGraph } from "./FlowGraph";
import { LoopEstimate, LoopSummary, SampleInputs, sampleInputs } from "./LoopPreview";
import { RunProgress } from "./RunProgress";

export function TaskProgress({ taskId, row }: { taskId: string; row?: boolean }) {
  const query = useTaskFlow(taskId);
  if (query.isPending) return <p role="status">Loading flow…</p>;
  if (!query.data)
    return (
      <p role="alert">
        Task flow unavailable. {query.error?.message ?? `No run for task ${taskId}.`}
      </p>
    );
  return <RunProgress run={query.data} row={row} />;
}

export default function FlowPreview({
  draftId,
  runId,
  taskId,
}: {
  draftId?: string;
  runId?: string;
  taskId?: string;
}) {
  if (taskId) return <TaskProgress taskId={taskId} />;
  if (runId) return <FactoryRunView runId={runId} inline />;
  return draftId ? <DraftPreview id={draftId} /> : null;
}

function DraftPreview({ id }: { id: string }) {
  const query = useQuery({
    queryKey: ["factory-draft", id],
    queryFn: () => api.factory.draft(id),
    retry: false,
  });
  if (query.isPending) return <p role="status">Loading draft…</p>;
  if (query.isError)
    return (
      <p role="alert" className="text-error">
        Draft unavailable. {query.error.message}
      </p>
    );
  return <DraftReview draft={query.data} />;
}

export function DraftReview({
  draft,
  onSaved,
}: {
  draft: FactoryDraft;
  onSaved?: (saved: { id: string; revision: number }) => void;
}) {
  const qc = useQueryClient();
  const { data: project } = useProject(draft.project_id);
  const save = useMutation({
    mutationFn: () => api.factory.save(draft.id),
    onSuccess: async (saved) => {
      await qc.invalidateQueries({ queryKey: ["factory-flows", draft.project_id] });
      onSaved?.(saved);
    },
  });
  const graph = useMemo(() => toFlowDefinition(draft.definition), [draft.definition]);
  const [chosen, choose] = useState<string>();
  const [simulating, simulate] = useState(false);
  const selected = graph?.nodeById[chosen ?? graph.entry];
  const valid = !!graph && draft.errors.length === 0;
  return (
    <section
      className="min-w-0 space-y-3 py-2 text-sm [overflow-wrap:anywhere]"
      data-testid="flow-preview"
    >
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <h3 className="font-medium text-base">{graph?.name ?? "Flow draft"}</h3>
          <span className="text-xs text-muted-foreground">
            {project?.name ?? draft.project_id} ·{" "}
            {draft.revision ? `Edit v${draft.revision}` : "New flow"}
          </span>
        </div>
        <HelpPopover label="Flow draft" testId="flow-draft-help">
          Select a step to inspect its settings and routes. Ask the Assistant to revise the draft.
          Saving stores this version without starting work or enabling a trigger.
        </HelpPopover>
      </div>
      {graph?.description && <p>{graph.description}</p>}
      {draft.errors.length > 0 && (
        <ul role="alert" data-testid="flow-draft-errors" className="text-error">
          {[...new Set(draft.errors)].map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      )}
      {!graph && (
        <p role="alert" className="text-error">
          This draft has no readable graph.
        </p>
      )}
      {graph && (
        <>
          <div className="text-xs text-muted-foreground">
            {graph.nodes.length} steps · {graph.limits.execution_timeout_secs?.toLocaleString()}{" "}
            seconds ·{" "}
            {graph.limits.max_tokens
              ? `${graph.limits.max_tokens.toLocaleString()} tokens`
              : "No token cap"}
          </div>
          <FlowGraph definition={graph} selectedNodeId={selected?.id} onSelectNode={choose} />
          {selected && (
            <div data-testid="flow-inspect-step" className="space-y-1">
              <div className="font-medium">
                {selected.id}{" "}
                <span className="font-normal text-muted-foreground">· {selected.kind}</span>
              </div>
              {valid && <LoopSummary definition={draft.definition} gate={selected.id} />}
              {selected.description && <p>{selected.description}</p>}
              {selected.kind === "human" && selected.prompt && <p>{selected.prompt}</p>}
              {graph.edges
                .filter((edge) => edge.from === selected.id)
                .map((edge) => (
                  <div
                    className="hidden sm:block text-sm text-muted-foreground"
                    key={JSON.stringify(edge)}
                  >
                    {describeCondition(edge.when)} → {edge.to}
                  </div>
                ))}
              <details key={selected.id}>
                <summary className="cursor-pointer py-2 max-sm:min-h-11 text-xs">
                  Step settings
                </summary>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
                  {JSON.stringify(draft.definition.nodes[selected.id], null, 2)}
                </pre>
              </details>
            </div>
          )}
        </>
      )}
      {draft.changes.length > 0 && (
        <details data-testid="flow-changes">
          <summary className="cursor-pointer py-2 max-sm:min-h-11">
            Changes ({draft.changes.length})
          </summary>
          <ul className="divide-y divide-border">
            {[...new Set(draft.changes)].map((change) => (
              <li className="py-1" key={change}>
                {change}
              </li>
            ))}
          </ul>
        </details>
      )}
      {simulating && graph && (
        <Simulation key={draft.id} draft={draft} graph={graph} choose={choose} />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-sm:min-h-11"
          data-testid="flow-simulate"
          disabled={!valid}
          onClick={() => simulate(!simulating)}
        >
          {simulating ? "End simulation" : "Simulate"}
        </Button>
        {save.data ? (
          <span role="status" data-testid="flow-saved" className="text-sm">
            Saved v{save.data.revision} · No run started
          </span>
        ) : (
          <Button
            type="button"
            size="sm"
            className="max-sm:min-h-11"
            data-testid="flow-save"
            disabled={!valid || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving…" : "Save flow"}
          </Button>
        )}
      </div>
      {save.error && (
        <p role="alert" className="text-error">
          {save.error.message}
        </p>
      )}
    </section>
  );
}

function Simulation({
  draft,
  graph,
  choose,
}: {
  draft: FactoryDraft;
  graph: FlowGraphDefinition;
  choose: (node: string) => void;
}) {
  const { id, definition } = draft;
  const hasLoops = Object.values(definition.nodes).some((n) => n.loop);
  const [input, setInput] = useState(() => (hasLoops ? sampleInputs(definition) : undefined));
  const [outcomes, setOutcomes] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState("");
  const result = useQuery({
    queryKey: ["factory-simulation", id, outcomes, input],
    queryFn: () => api.factory.simulate(id, outcomes, input),
    staleTime: Infinity,
    retry: false,
  });
  const node = result.data?.status === "waiting" ? result.data.reason : null;
  useEffect(() => {
    if (node) choose(node);
  }, [node, choose]);
  const choices = node ? routableOutcomes(graph, node) : [];
  function answer(value: string) {
    if (!node || !value.trim()) return;
    const prior = Array.isArray(outcomes[node]) ? outcomes[node] : [];
    setOutcomes({ ...outcomes, [node]: [...prior, value.trim()] });
    setOther("");
  }
  return (
    <section className="space-y-2 border-y border-border py-2" data-testid="flow-simulation">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm">Simulation · No actions run</span>
        <Button
          size="sm"
          variant="ghost"
          className="max-sm:min-h-11"
          type="button"
          onClick={() => {
            setOutcomes({});
            setOther("");
            choose(graph.entry);
          }}
          data-testid="flow-simulation-reset"
        >
          Restart
        </Button>
      </div>
      {input && (
        <SampleInputs
          initial={input}
          apply={(value) => {
            setInput(value);
            setOutcomes({});
            setOther("");
            choose(graph.entry);
          }}
        />
      )}
      {result.error && (
        <p role="alert" className="text-error">
          {result.error.message}
        </p>
      )}
      {result.data && (
        <>
          {hasLoops && (
            <LoopEstimate trace={result.data} limit={definition.limits.max_node_executions} />
          )}
          <p className="text-xs text-muted-foreground" data-testid="flow-simulation-path">
            {result.data.path.join(" → ")}
          </p>
          {node ? (
            <>
              <p>
                Outcome for{" "}
                <button
                  className="underline max-sm:min-h-11"
                  type="button"
                  onClick={() => choose(node)}
                >
                  {node}
                </button>
              </p>
              <div className="flex flex-wrap gap-2">
                {choices.length ? (
                  [...new Set(choices)].map((outcome) => (
                    <Button
                      type="button"
                      key={outcome}
                      size="sm"
                      variant="outline"
                      className="max-w-full whitespace-normal h-auto max-sm:min-h-11"
                      data-testid="flow-simulate-outcome"
                      onClick={() => answer(outcome)}
                    >
                      {outcome}
                    </Button>
                  ))
                ) : (
                  <>
                    <Input
                      aria-label="Outcome"
                      maxLength={128}
                      value={other}
                      onChange={(e) => setOther(e.target.value)}
                    />
                    <Button type="button" disabled={!other.trim()} onClick={() => answer(other)}>
                      Continue
                    </Button>
                  </>
                )}
              </div>
            </>
          ) : (
            <p role="status" data-testid="flow-simulation-result">
              {result.data.status}
              {result.data.reason && ` · ${result.data.reason}`}
            </p>
          )}
        </>
      )}
      {result.isPending && <p role="status">Simulating…</p>}
    </section>
  );
}
