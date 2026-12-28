import type { FactoryFlow, FactoryRun } from "@orcai/core/factory";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSavedFlows, type useTaskFactoryRuns } from "@/hooks/useFlows";
import { activeStages, runPath } from "./FactoryRunView";
import { FlowRunPanel } from "./FlowRunPanel";

export function TaskFactoryRuns({
  taskId,
  projectId,
  query,
}: {
  taskId: string;
  projectId?: string | null;
  query: ReturnType<typeof useTaskFactoryRuns>;
}) {
  const runs = query.data?.runs ?? [];
  const current = runs.filter((run) => run.status === "running");
  const history = runs.filter((run) => run.status !== "running");
  return (
    <>
      {query.error && (
        <p role="alert" className="text-error text-sm">
          Unable to load saved flow runs. {query.error.message}
        </p>
      )}
      {current.map((run) => (
        <TaskRun key={run.id} run={run} />
      ))}
      {history.length > 0 && (
        <details data-testid="task-factory-history">
          <summary className="cursor-pointer text-sm max-sm:min-h-11">
            Past runs ({history.length})
          </summary>
          {history.map((run) => (
            <TaskRun key={run.id} run={run} />
          ))}
        </details>
      )}
      {projectId && !current.length && <StartSavedFlow taskId={taskId} projectId={projectId} />}
      <FlowRunPanel taskId={taskId} projectId={projectId} hideEmpty={runs.length > 0} />
    </>
  );
}

function TaskRun({ run }: { run: FactoryRun }) {
  return (
    <Link
      data-testid="task-factory-run"
      className="block py-2 text-sm hover:underline min-h-11 [overflow-wrap:anywhere]"
      to={runPath(run.id)}
    >
      <span className="font-medium">
        {run.definition.name} · {run.id}
      </span>{" "}
      · {run.status}
      <span className="block text-xs text-muted-foreground">
        {activeStages(run)
          .map((step) => `${step.node_id} · ${step.status} · visit ${step.attempt}`)
          .join(" / ") || run.reason}
      </span>
    </Link>
  );
}

function StartSavedFlow({ taskId, projectId }: { taskId: string; projectId: string }) {
  const [id, setId] = useState("");
  const { data, error } = useSavedFlows(projectId);
  const selected = data?.flows?.find((flow) => flow.id === id);
  if (error)
    return <p className="text-error text-sm">Unable to load saved flows. {error.message}</p>;
  if (!data?.flows?.length) return null;
  return (
    <details className="space-y-2 text-sm" data-testid="task-launch">
      <summary className="cursor-pointer max-sm:min-h-11">Run a saved flow</summary>
      <label className="block">
        Project flow
        <select
          value={selected?.id ?? ""}
          data-testid="task-factory-select"
          className="mt-1 w-full px-2 min-h-11 sm:min-h-9 rounded-md bg-background border border-control-border text-base sm:text-sm"
          onChange={(e) => setId(e.target.value)}
        >
          <option value="">Choose flow</option>
          {data.flows.map((flow) => (
            <option key={flow.id} value={flow.id}>
              {flow.definition.name} · v{flow.revision}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <StartRun key={`${selected.id}-${selected.revision}`} flow={selected} taskId={taskId} />
      )}
    </details>
  );
}

function StartRun({ flow, taskId }: { flow: FactoryFlow; taskId: string }) {
  const qc = useQueryClient();
  const id = useId();
  const [seconds, setSeconds] = useState(String(flow.definition.limits.execution_timeout_secs));
  const [tokens, setTokens] = useState(String(flow.definition.limits.max_tokens ?? ""));
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [confirm, setConfirm] = useState(false);
  const start = useMutation({
    mutationFn: () =>
      api.factory.start({
        flow_id: flow.id,
        revision: flow.revision,
        project_id: flow.project_id,
        task_id: taskId,
        key,
        budget: { seconds: Number(seconds), ...(tokens ? { tokens: Number(tokens) } : {}) },
      }),
    onSuccess: (run) => {
      qc.setQueryData(["factory-run", run.id], run);
      qc.invalidateQueries({ queryKey: ["task-factory-runs", taskId] });
      qc.invalidateQueries({ queryKey: ["task", taskId] });
    },
    onSettled: () => setConfirm(false),
  });
  const validTime =
    Number.isInteger(Number(seconds)) && Number(seconds) >= 1 && Number(seconds) <= 604800;
  const validTokens =
    !tokens ||
    (Number.isInteger(Number(tokens)) && Number(tokens) >= 1 && Number(tokens) <= 100000000);
  if (start.data)
    return (
      <Link
        className="inline-flex items-center underline min-h-11"
        data-testid="task-started"
        to={runPath(start.data.id)}
      >
        Open run {start.data.id}
      </Link>
    );
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <span>Run budget</span>
        <HelpPopover label="Run budget" testId="task-budget-help">
          These limits apply only to this run. The saved definition stays unchanged. Leave tokens
          empty to inherit the saved limit.
        </HelpPopover>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-seconds`}>
          Time (seconds)
          <Input
            id={`${id}-seconds`}
            type="number"
            min={1}
            max={604800}
            step={1}
            inputMode="numeric"
            data-testid="task-budget-time"
            value={seconds}
            disabled={start.isPending}
            onChange={(e) => {
              setSeconds(e.target.value);
              setKey(crypto.randomUUID());
            }}
          />
        </label>
        <label htmlFor={`${id}-tokens`}>
          Tokens
          <Input
            id={`${id}-tokens`}
            type="number"
            min={1}
            max={100000000}
            step={1}
            inputMode="numeric"
            placeholder={flow.definition.limits.max_tokens?.toString() ?? "No cap"}
            data-testid="task-budget-tokens"
            value={tokens}
            disabled={start.isPending}
            onChange={(e) => {
              setTokens(e.target.value);
              setKey(crypto.randomUUID());
            }}
          />
        </label>
      </div>
      {!validTime && (
        <p role="alert" className="text-error">
          Enter 1 to 604,800 whole seconds.
        </p>
      )}
      {!validTokens && (
        <p role="alert" className="text-error">
          Enter 1 to 100,000,000 whole tokens.
        </p>
      )}
      {start.error && (
        <p role="alert" className="text-error">
          {start.error.message}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        className="max-sm:min-h-11"
        disabled={!validTime || !validTokens || start.isPending}
        data-testid="task-factory-start"
        onClick={() => setConfirm(true)}
      >
        Start flow
      </Button>
      <ConfirmDialog
        title="Start this flow?"
        description={`${flow.definition.name} v${flow.revision} on task ${taskId} · ${seconds} seconds · ${tokens || flow.definition.limits.max_tokens || "No cap on"} tokens`}
        confirmLabel="Start flow"
        open={confirm}
        variant="warning"
        isPending={start.isPending}
        onCancel={() => setConfirm(false)}
        onConfirm={() => start.mutate()}
      />
    </div>
  );
}
