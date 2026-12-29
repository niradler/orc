import { z } from "zod";
import { type FlowDefinition, type FlowNode, type LoopPosition, managesItems } from "./flow.js";
import { advanceFlow, startFlow } from "./flow-engine.js";

const id = z.string().trim().min(1).max(128);
const data = z
  .record(z.string().min(1).max(256), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 65536, "Input exceeds 64 KiB");
export const factoryBudget = z.strictObject({
  seconds: z.number().int().min(1).max(604800).optional(),
  tokens: z.number().int().min(1).max(100000000).optional(),
});
export const factoryStart = z.strictObject({
  flow_id: id,
  project_id: id,
  key: z.string().min(1).max(512),
  input: data.optional(),
  task_id: id.optional(),
  budget: factoryBudget.optional(),
  revision: z.number().int().min(1).optional(),
});
export const factoryDraft = z.strictObject({
  project_id: id,
  definition: z.record(z.string(), z.unknown()),
  flow_id: id.optional(),
  revision: z.number().int().min(1).optional(),
  copy_from: id.optional(),
});
export const factorySignal = z.strictObject({
  project_id: id,
  flow_id: id,
  event: id,
  correlation: z.string().min(1).max(512),
  key: z.string().min(1).max(512),
  payload: data.optional(),
});
export const factoryAnswer = z.strictObject({
  step_id: id,
  outcome: id,
  summary: z.string().max(4000).optional(),
});
export const factorySimulation = z.strictObject({
  outcomes: z.record(id, z.array(id).max(500)),
  input: data.optional(),
});
export type FactoryFlow = {
  id: string;
  project_id: string;
  revision: number;
  definition: FlowDefinition;
};
export type FactoryDraft = FactoryFlow & { flow_id: string; errors: string[]; changes: string[] };
export const factoryTrace = z.object({
  status: z.string(),
  path: z.array(z.string()),
  reason: z.string().nullable(),
  executions: z.number(),
  loops: z.array(
    z.object({
      gate: id,
      total: z.number().nullable(),
      parallel: z.number(),
      base: z.number().nullable(),
      retries: z.number(),
      remaining: z.number(),
    }),
  ),
});
export type FactoryTrace = z.infer<typeof factoryTrace>;
export type FactoryStep = {
  loop?: LoopPosition;
  id: string;
  node_id: string;
  attempt: number;
  status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "uncertain";
  session_id: string | null;
  activity_at: number | null;
  phase: string | null;
  diagnostic: string | null;
  child_id: string | null;
  job_run_id: string | null;
  due: number | null;
  summary: string | null;
  outcome: string | null;
  reason: string | null;
  evidence: string[];
  tokens: number;
  started_at: number | null;
  ended_at: number | null;
  task_id: string | null;
};
export type FactoryRun = FactoryFlow & {
  flow_id: string;
  task_id: string | null;
  task_ids: string[];
  parent_id: string | null;
  status: "running" | "completed" | "halted" | "cancelled";
  reason: string | null;
  steps: FactoryStep[];
  tokens: number;
  started_at: number;
  ended_at: number | null;
  elapsed_secs: number;
};
export type FactoryResult = {
  outcome: string;
  vars?: Record<string, unknown> | undefined;
  summary?: string | undefined;
  evidence?: string[] | undefined;
};
export type FactoryContext = {
  run_id: string;
  step_id: string;
  node_id: string;
  project_id: string;
  task_id: string | null;
  node: FlowNode;
  attempt: number;
  vars: Record<string, unknown>;
  history: FactoryStep[];
  cwd: string;
  signal: AbortSignal;
  token_limit: number | null;
  bindSession: (id: string) => void;
  usage: (tokens: number) => void;
};

export function simulateFactory(
  def: FlowDefinition,
  input: z.output<typeof factorySimulation>,
): FactoryTrace {
  let step = startFlow(def, { now: 0, vars: input.input });
  const path: string[] = [];
  const loops: FactoryTrace["loops"] = [];
  for (;;) {
    for (const visit of step.loopVisits ?? []) {
      if (visit.index !== 0 || visit.outcome === "invalid") continue;
      const gate = visit.nodeId;
      const loop = def.nodes[gate]?.loop;
      if (!loop) continue;
      const managed = managesItems(loop);
      const body = def.edges.find(
        (edge) =>
          edge.from === gate && edge.when && "outcome" in edge.when && edge.when.outcome === "body",
      )?.to;
      const direct =
        !!body &&
        def.nodes[body]?.kind !== "terminal" &&
        def.edges.filter((edge) => edge.from === body).every((edge) => edge.to === gate);
      const total = visit.total;
      // Estimate this invocation only. A child flow consumes its own execution budget.
      const base =
        total !== null && (direct || total === 0) && Number.isSafeInteger(total * 2 + 1)
          ? total * 2 + 1
          : null;
      loops.push({
        gate,
        total,
        parallel: managed ? Math.min(loop.max_parallel ?? 1, def.limits.max_parallel) : 1,
        base,
        retries: managed && total !== null ? total * (loop.max_retries ?? 0) : 0,
        remaining: def.limits.max_node_executions - (visit.execution - 1),
      });
    }
    if (step.state.status !== "running") break;
    const active = step.state.active[0];
    if (!active) break;
    path.push(active.nodeId);
    const outcome = input.outcomes[active.nodeId]?.[active.attempt - 1];
    if (!outcome)
      return {
        path,
        status: "waiting",
        reason: active.nodeId,
        executions: step.state.executions,
        loops,
      };
    step = advanceFlow(def, step.state, { ...active, outcome }, { now: 0 });
  }
  for (const a of step.actions) if (a.kind === "complete") path.push(a.nodeId);
  return {
    path,
    status: step.state.status,
    reason: step.state.halt_reason ?? null,
    executions: step.state.executions,
    loops,
  };
}
