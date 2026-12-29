import type {
  FlowCondition,
  FlowDefinition,
  FlowNode,
  LoopPosition,
  NumericComparator,
  NumericOperand,
} from "./flow.js";
import { managesItems } from "./flow.js";
import type { TaskStatus } from "./types.js";

// ---------------------------------------------------------------------------
// A deterministic graph interpreter. Everything here is pure: the same state
// plus the same node result always yields the same next state and the same
// actions. Nothing in this file touches the DB, the clock, or an agent — the
// caller supplies `now` and applies the actions. That is what makes loops,
// fan-out, joins and every termination rail testable without spawning an LLM.
// ---------------------------------------------------------------------------

type Item = { gate: string; index: number; retry: number };
export type ActiveNode = { nodeId: string; attempt: number; scope?: string[]; item?: Item };
type Collected = {
  index: number;
  attempts: number;
  outcome: string;
  vars: Record<string, unknown>;
};
type LoopFrame = {
  next: number;
  parents?: string[];
  output?: string;
  source?: string;
  rows?: unknown[];
  inputs?: Record<string, unknown>;
  results?: Record<number, Collected>;
  pending?: Record<number, Record<string, unknown>>;
};

export type FlowRunStatus = "running" | "completed" | "halted";

/**
 * A branch arriving at a join, stamped with the source node's visit count at
 * arrival time. The stamp is what stops a stale arrival from a previous loop
 * iteration satisfying the join in a later one.
 */
export type JoinArrival = { outcome: string; gen: number };

export type FlowState = {
  status: FlowRunStatus;
  active: ActiveNode[];
  loops?: Record<string, LoopFrame>;
  visits: Record<string, number>;
  executions: number;
  vars: Record<string, unknown>;
  /** joinNodeId → (sourceNodeId → its arrival) */
  joins: Record<string, Record<string, JoinArrival>>;
  started_at: number;
  /** Seconds spent waiting for human input, excluded from the execution timeout. */
  paused_secs?: number;
  halt_reason?: string;
  task_status?: TaskStatus;
};

export type NodeResult = {
  nodeId: string;
  attempt: number;
  outcome?: string | undefined;
  vars?: Record<string, unknown> | undefined;
  error?: string | undefined;
};

export type FlowAction =
  | { kind: "spawn"; nodeId: string; attempt: number; resume: boolean }
  | { kind: "cancel"; nodeId: string; attempt: number; reason: string }
  | { kind: "complete"; nodeId: string; task_status: TaskStatus }
  | { kind: "halt"; reason: string; task_status: TaskStatus };

export type FlowStep = {
  state: FlowState;
  actions: FlowAction[];
  loopVisits?: {
    nodeId: string;
    attempt: number;
    index: number;
    execution: number;
    total: number | null;
    outcome: "body" | "done" | "invalid";
  }[];
};

export function gateOutcome(step: FlowStep, nodeId: string, attempt: number) {
  return gateVisit(step, nodeId, attempt).outcome;
}

export function gateVisit(step: FlowStep, nodeId: string, attempt: number) {
  const visit = step.loopVisits?.find((v) => v.nodeId === nodeId && v.attempt === attempt);
  const position: LoopPosition | null = visit
    ? {
        gate: nodeId,
        first_visit: attempt - visit.index,
        index: visit.index,
        retry: 0,
        total: visit.total,
      }
    : null;
  return { outcome: visit?.outcome ?? "entered", position };
}

// Capture assignment before completion removes the loop frame. Never copy item values.
export function workerPosition(
  state: FlowState,
  nodeId: string,
  attempt: number,
): LoopPosition | null {
  const active = state.active.find((v) => v.nodeId === nodeId && v.attempt === attempt);
  const gate = active?.item?.gate ?? active?.scope?.[active.scope.length - 1];
  const frame = gate ? state.loops?.[gate] : undefined;
  if (!gate || !frame) return null;
  return {
    gate,
    first_visit: (state.visits[gate] ?? 0) - frame.next + 1,
    index: active?.item?.index ?? frame.next - 1,
    retry: active?.item?.retry ?? 0,
    total: frame.rows?.length ?? null,
  };
}

export type ConditionContext = {
  outcome: string;
  visits: Record<string, number>;
  executions: number;
  vars: Record<string, unknown>;
  elapsed_secs: number;
  self: string;
};

// A gate chain longer than this is a definition bug (mutually routing gates),
// not a legitimate flow. Bail loudly rather than spin.
const GATE_CHAIN_LIMIT = 64;

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

/**
 * Resolve a comparator operand. A `{ var }` operand that is missing or not a
 * number resolves to null and the comparison fails — fail closed, so a typo'd
 * budget var can never be what opens an unbounded loop.
 */
function resolveOperand(
  operand: NumericOperand | undefined,
  vars: Record<string, unknown>,
): number | null | undefined {
  if (operand === undefined) return undefined;
  if (typeof operand === "number") return operand;
  const value = vars[operand.var];
  return typeof value === "number" ? value : null;
}

function compareNumber(
  value: number,
  cmp: NumericComparator,
  vars: Record<string, unknown>,
): boolean {
  const eq = resolveOperand(cmp.eq, vars);
  const ne = resolveOperand(cmp.ne, vars);
  const lt = resolveOperand(cmp.lt, vars);
  const lte = resolveOperand(cmp.lte, vars);
  const gt = resolveOperand(cmp.gt, vars);
  const gte = resolveOperand(cmp.gte, vars);

  if (eq === null || ne === null || lt === null || lte === null || gt === null || gte === null) {
    return false;
  }
  if (eq !== undefined && value !== eq) return false;
  if (ne !== undefined && value === ne) return false;
  if (lt !== undefined && !(value < lt)) return false;
  if (lte !== undefined && !(value <= lte)) return false;
  if (gt !== undefined && !(value > gt)) return false;
  if (gte !== undefined && !(value >= gte)) return false;
  return true;
}

export function evaluateCondition(cond: FlowCondition, ctx: ConditionContext): boolean {
  if ("always" in cond) return true;

  if ("outcome" in cond) {
    return Array.isArray(cond.outcome)
      ? cond.outcome.includes(ctx.outcome)
      : cond.outcome === ctx.outcome;
  }

  if ("visits" in cond) {
    const nodeId = cond.visits.node ?? ctx.self;
    return compareNumber(ctx.visits[nodeId] ?? 0, cond.visits, ctx.vars);
  }

  if ("executions" in cond) return compareNumber(ctx.executions, cond.executions, ctx.vars);

  if ("elapsed_secs" in cond) return compareNumber(ctx.elapsed_secs, cond.elapsed_secs, ctx.vars);

  if ("var" in cond) {
    const value = ctx.vars[cond.var];
    if (cond.exists !== undefined) {
      const present = value !== undefined && value !== null;
      if (present !== cond.exists) return false;
    }
    if (cond.eq !== undefined && value !== cond.eq) return false;
    if (cond.ne !== undefined && value === cond.ne) return false;
    if (cond.contains !== undefined) {
      if (typeof value === "string") {
        if (!value.includes(cond.contains)) return false;
      } else if (Array.isArray(value)) {
        if (!value.includes(cond.contains)) return false;
      } else {
        return false;
      }
    }
    const numeric = { lt: cond.lt, lte: cond.lte, gt: cond.gt, gte: cond.gte };
    const hasNumeric = Object.values(numeric).some((v) => v !== undefined);
    if (hasNumeric) {
      if (typeof value !== "number") return false;
      if (!compareNumber(value, numeric, ctx.vars)) return false;
    }
    return true;
  }

  if ("all" in cond) return cond.all.every((c) => evaluateCondition(c, ctx));
  if ("any" in cond) return cond.any.some((c) => evaluateCondition(c, ctx));
  if ("not" in cond) return !evaluateCondition(cond.not, ctx);

  return false;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type Target = {
  depth?: number;
  to: string;
  from: string | null;
  outcome: string;
  scope?: string[];
  item?: Item;
  refill?: boolean;
};
type RouteResult = { ok: true; targets: Target[] } | { ok: false; halt: string };

function cloneState(state: FlowState): FlowState {
  const next: FlowState = {
    status: state.status,
    active: state.active.map((a) => ({ ...a })),
    visits: { ...state.visits },
    executions: state.executions,
    vars: { ...state.vars },
    joins: Object.fromEntries(
      Object.entries(state.joins).map(([k, v]) => [
        k,
        Object.fromEntries(Object.entries(v).map(([from, arrival]) => [from, { ...arrival }])),
      ]),
    ),
    started_at: state.started_at,
  };
  if (state.loops)
    next.loops = Object.fromEntries(
      Object.entries(state.loops).map(([id, frame]) => [
        id,
        {
          ...frame,
          ...(frame.results ? { results: { ...frame.results } } : {}),
          ...(frame.pending ? { pending: { ...frame.pending } } : {}),
        },
      ]),
    );
  if (state.paused_secs !== undefined) next.paused_secs = state.paused_secs;
  if (state.halt_reason !== undefined) next.halt_reason = state.halt_reason;
  if (state.task_status !== undefined) next.task_status = state.task_status;
  return next;
}

/** Wall-clock the run is accountable for, excluding time spent awaiting a human. */
function elapsedSecs(state: FlowState, now: number): number {
  return Math.max(0, now - state.started_at - (state.paused_secs ?? 0));
}

function routeFrom(
  def: FlowDefinition,
  state: FlowState,
  now: number,
  fromNode: string,
  outcome: string,
): RouteResult {
  const node = def.nodes[fromNode];
  if (!node) return { ok: false, halt: `unknown_node:${fromNode}` };

  const ctx: ConditionContext = {
    outcome,
    visits: state.visits,
    executions: state.executions,
    vars: state.vars,
    elapsed_secs: elapsedSecs(state, now),
    self: fromNode,
  };

  const matches = def.edges.filter(
    (e) => e.from === fromNode && (e.when === undefined || evaluateCondition(e.when, ctx)),
  );
  if (matches.length === 0) return { ok: false, halt: `no_matching_edge:${fromNode}:${outcome}` };

  const chosen = node.routing === "all" ? matches : matches.slice(0, 1);
  return {
    ok: true,
    targets: chosen.map((e) => ({ to: e.to, from: fromNode, outcome })),
  };
}

/**
 * Stop the run. Any node that was going to be spawned in this same step has its
 * spawn action dropped rather than being spawned and immediately cancelled;
 * anything already running gets a cancel so the caller can kill the process.
 */
function haltRun(
  def: FlowDefinition,
  state: FlowState,
  actions: FlowAction[],
  reason: string,
): void {
  for (const node of state.active) {
    const spawnIdx = actions.findIndex(
      (a) => a.kind === "spawn" && a.nodeId === node.nodeId && a.attempt === node.attempt,
    );
    if (spawnIdx !== -1) {
      actions.splice(spawnIdx, 1);
      continue;
    }
    actions.push({
      kind: "cancel",
      nodeId: node.nodeId,
      attempt: node.attempt,
      reason,
    });
  }
  state.active = [];
  state.status = "halted";
  state.halt_reason = reason;
  state.task_status = def.limits.halt_task_status;
  actions.push({
    kind: "halt",
    reason,
    task_status: def.limits.halt_task_status,
  });
}

function cancelActive(
  state: FlowState,
  actions: FlowAction[],
  predicate: (nodeId: string) => boolean,
  reason: string,
): void {
  const keep: ActiveNode[] = [];
  for (const node of state.active) {
    if (!predicate(node.nodeId)) {
      keep.push(node);
      continue;
    }
    const spawnIdx = actions.findIndex(
      (a) => a.kind === "spawn" && a.nodeId === node.nodeId && a.attempt === node.attempt,
    );
    if (spawnIdx !== -1) {
      actions.splice(spawnIdx, 1);
      continue;
    }
    actions.push({
      kind: "cancel",
      nodeId: node.nodeId,
      attempt: node.attempt,
      reason,
    });
  }
  state.active = keep;
}

// Visit counters enforce the run-wide budget. A loop cursor, in contrast,
// belongs to one invocation and is discarded when the done edge is taken.
function checkLoop(
  loop: NonNullable<FlowNode["loop"]>,
  target: Target,
  state: FlowState,
  now: number,
) {
  const key = target.to;
  const vars = state.vars;
  state.loops ??= {};
  const frame: LoopFrame = state.loops[key] ?? { next: 0, parents: target.scope ?? [] };
  const index = frame.next;
  delete vars[`${key}_index`];
  let more: boolean;
  if ("for_each" in loop) {
    delete vars[`${key}_item`];
    if (!frame.rows) {
      let rows = vars[loop.for_each];
      if (typeof rows === "string") {
        try {
          rows = JSON.parse(rows);
        } catch {
          return "invalid";
        }
      }
      if (!Array.isArray(rows)) return "invalid";
      frame.rows = rows;
      frame.source = loop.for_each;
      if (managesItems(loop)) {
        frame.output = loop.collect ?? `${key}_results`;
        delete vars[frame.output];
        frame.inputs = { ...vars };
        delete frame.inputs[loop.for_each];
        frame.results = {};
      }
    }
    more = index < frame.rows.length;
    if (more && !frame.results) vars[`${key}_item`] = frame.rows[index];
    if (!more && frame.results) {
      if (Object.keys(frame.results).length !== frame.rows.length) return "invalid";
      vars[loop.collect ?? `${key}_results`] = frame.rows.map((_, i) => frame.results?.[i]);
    }
  } else if ("count" in loop) {
    const count = resolveOperand(loop.count, vars);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return "invalid";
    more = index < count;
  } else {
    more = evaluateCondition(loop.while, {
      outcome: target.outcome,
      visits: state.visits,
      executions: state.executions,
      vars,
      elapsed_secs: elapsedSecs(state, now),
      self: key,
    });
  }
  if (!more) {
    delete state.loops[key];
    return "done";
  }
  if (!frame.results) vars[`${key}_index`] = index;
  frame.next++;
  state.loops[key] = frame;
  return "body";
}

export function loopWriteError(state: FlowState, updates: Record<string, unknown> | undefined) {
  if (!updates) return;
  const keys = new Set(Object.keys(updates));
  for (const [gate, frame] of Object.entries(state.loops ?? {})) {
    const names = [
      `${gate}_index`,
      `${gate}_item`,
      frame.results ? `${gate}_retry` : undefined,
      frame.source,
      frame.output,
    ];
    for (const name of names) if (name && keys.has(name)) return `protected_loop_input:${name}`;
  }
}

export function itemForVisit(state: FlowState, nodeId: string, attempt: number) {
  return state.active.find((a) => a.nodeId === nodeId && a.attempt === attempt)?.item;
}

export function varsForVisit(state: FlowState, nodeId: string, attempt: number, node: FlowNode) {
  const item = itemForVisit(state, nodeId, attempt);
  if (!item) return state.vars;
  const { gate, index, retry } = item;
  const frame = state.loops?.[gate];
  if (!frame?.inputs || !frame.rows || index >= frame.rows.length)
    throw new Error("Missing collection input");
  return {
    ...frame.inputs,
    ...node.vars,
    [`${gate}_index`]: index,
    [`${gate}_item`]: frame.rows[index],
    [`${gate}_retry`]: retry,
  };
}

function activate(def: FlowDefinition, now: number, targets: Target[], step: FlowStep) {
  const { state, actions } = step;
  const queue: Target[] = [...targets];

  while (queue.length > 0) {
    const target = queue.shift() as Target;
    const node = def.nodes[target.to];
    if (node?.kind === "gate" && (target.depth ?? 0) >= GATE_CHAIN_LIMIT) {
      haltRun(def, state, actions, "gate_chain_limit");
      return;
    }
    if (!node) {
      haltRun(def, state, actions, `unknown_node:${target.to}`);
      return;
    }

    // Returning directly to an enclosing loop abandons the inner cursors.
    const scope = target.scope ?? [];
    const depth = scope.indexOf(target.to);
    if (depth >= 0) {
      for (const gate of scope.slice(depth + 1)) {
        if (state.loops?.[gate]?.results)
          return haltRun(def, state, actions, "incomplete_collection");
        delete state.loops?.[gate];
        delete state.vars[`${gate}_item`];
        delete state.vars[`${gate}_index`];
      }
      target.scope = scope.slice(0, depth);
    }
    // Join nodes park each arriving branch until the join is satisfied.
    if (node.join) {
      const arrivals = { ...(state.joins[target.to] ?? {}) };
      if (target.from) {
        arrivals[target.from] = {
          outcome: target.outcome,
          gen: state.visits[target.from] ?? 1,
        };
      }
      // An arrival is only live while its source has not been re-entered since.
      // Without this, a branch that loops back past the join leaves an arrival
      // behind that satisfies the join on the next round, cancelling siblings
      // whose work was never read.
      const isLive = (from: string, arrival: JoinArrival): boolean =>
        arrival.gen === (state.visits[from] ?? arrival.gen);
      for (const [from, arrival] of Object.entries(arrivals)) {
        if (!isLive(from, arrival)) delete arrivals[from];
      }
      const satisfied =
        node.join.mode === "any"
          ? Object.keys(arrivals).length > 0
          : node.join.from.every((f) => f in arrivals);
      if (!satisfied) {
        state.joins[target.to] = arrivals;
        continue;
      }
      // Reset arrivals so the join works again on the next loop iteration.
      delete state.joins[target.to];
      if (node.join.mode === "any" && (node.join.cancel_siblings ?? true)) {
        const siblings = new Set(node.join.from);
        cancelActive(state, actions, (id) => siblings.has(id), `join_won:${target.to}`);
      }
    }

    if (node.kind === "terminal") {
      if (Object.values(state.loops ?? {}).some((frame) => frame.results))
        return haltRun(def, state, actions, "incomplete_collection");
      // A terminal ends the whole graph, including branches still in flight.
      cancelActive(state, actions, () => true, `terminal:${target.to}`);
      const taskStatus = node.task_status ?? "done";
      state.status = "completed";
      state.task_status = taskStatus;
      actions.push({
        kind: "complete",
        nodeId: target.to,
        task_status: taskStatus,
      });
      return;
    }

    // Converging on a non-join node while it is still running would put two
    // copies of it in `active`, and a reporting agent has no way to say which
    // copy it is. A join is the construct for fan-in; refuse the alternative
    // instead of silently cross-writing the two attempts' rows.
    if (
      state.active.some(
        (a) => a.nodeId === target.to && (!target.item || a.item?.gate !== target.item.gate),
      ) ||
      (state.loops?.[target.to]?.results && !target.refill)
    ) {
      haltRun(def, state, actions, `concurrent_reentry:${target.to}`);
      return;
    }

    // Budget rails apply to every executed node, gates included, so no shape of
    // cycle can run unbounded.
    const visits = (state.visits[target.to] ?? 0) + 1;
    if (node.max_visits !== undefined && visits > node.max_visits) {
      haltRun(def, state, actions, `max_visits:${target.to}`);
      return;
    }
    if (state.executions + 1 > def.limits.max_node_executions) {
      haltRun(def, state, actions, "max_node_executions");
      return;
    }
    state.visits[target.to] = visits;
    state.executions += 1;

    // Entry vars are how a loopback clears stale state: re-entering `build`
    // resets the per-branch verdicts its reviewers set last time around.
    if (node.vars && !target.item && !(node.loop && state.loops?.[target.to])) {
      const error = loopWriteError(state, node.vars);
      if (error) return haltRun(def, state, actions, error);
      state.vars = { ...state.vars, ...node.vars };
    }

    if (node.kind === "gate") {
      if (node.loop && !state.loops?.[target.to]) {
        const keys = [`${target.to}_index`];
        if ("for_each" in node.loop)
          keys.push(`${target.to}_item`, `${target.to}_retry`, node.loop.for_each);
        if (managesItems(node.loop)) keys.push(node.loop.collect ?? `${target.to}_results`);
        const collision = loopWriteError(state, Object.fromEntries(keys.map((k) => [k, true])));
        if (collision) return haltRun(def, state, actions, collision);
      }
      const index = state.loops?.[target.to]?.next ?? 0;
      const outcome = node.loop ? checkLoop(node.loop, target, state, now) : "entered";
      if (outcome !== "entered") {
        step.loopVisits ??= [];
        const total =
          node.loop && "count" in node.loop
            ? resolveOperand(node.loop.count, state.vars)
            : node.loop && "for_each" in node.loop
              ? (state.loops?.[target.to]?.rows?.length ?? index)
              : null;
        step.loopVisits.push({
          nodeId: target.to,
          attempt: visits,
          index,
          execution: state.executions,
          total: outcome === "invalid" ? null : (total ?? null),
          outcome,
        });
        if (outcome === "invalid") {
          haltRun(def, state, actions, `invalid_loop_input:${target.to}`);
          return;
        }
      }
      const routed = routeFrom(def, state, now, target.to, outcome);
      if (!routed.ok) {
        haltRun(def, state, actions, routed.halt);
        return;
      }
      for (const next of routed.targets) next.depth = (target.depth ?? 0) + 1;
      if (outcome === "body" && node.loop && managesItems(node.loop)) {
        const frame = state.loops?.[target.to];
        const body = routed.targets[0];
        if (!frame?.rows || !body) return haltRun(def, state, actions, "missing_loop_body");
        body.item = { gate: target.to, index: frame.next - 1, retry: 0 };
        const width = Math.min(node.loop.max_parallel ?? 1, def.limits.max_parallel);
        const running = state.active.filter((a) => a.item?.gate === target.to).length;
        queue.push(body);
        if (frame.next < frame.rows.length && running + 1 < width)
          queue.push({ ...target, refill: true });
      } else {
        const parents = target.scope ?? [];
        const nextScope = outcome === "body" ? [...parents, target.to] : parents;
        for (const next of routed.targets) if (nextScope.length) next.scope = nextScope;
        queue.push(...routed.targets);
      }
      continue;
    }

    const resetOnRevisit = node.reset_on_revisit ?? def.limits.reset_on_revisit;
    state.active.push({
      nodeId: target.to,
      attempt: visits,
      ...(target.scope?.length ? { scope: target.scope } : {}),
      ...(target.item ? { item: target.item } : {}),
    });
    actions.push({
      kind: "spawn",
      nodeId: target.to,
      attempt: visits,
      resume: !target.item && !resetOnRevisit && visits > 1,
    });
  }
}

function advanceItem(
  def: FlowDefinition,
  step: FlowStep,
  item: Item,
  result: NodeResult,
  now: number,
) {
  const { state, actions } = step;
  const { gate, index, retry } = item;
  const loop = def.nodes[gate]?.loop;
  const frame = state.loops?.[gate];
  if (!loop || !managesItems(loop) || !frame?.results || !frame.rows || frame.results[index])
    return haltRun(def, state, actions, `invalid_loop_item:${gate}:${index}`);
  const vars = result.vars ?? frame.pending?.[result.attempt] ?? {};
  if (frame.pending) delete frame.pending[result.attempt];
  const outcome = result.outcome ?? "failed";
  if (!result.outcome || ["failed", "timeout", ...(loop.retry_on ?? [])].includes(outcome)) {
    if (retry >= (loop.max_retries ?? 0))
      return haltRun(def, state, actions, `item_failed:${gate}:${index}:${outcome}`);
    activate(
      def,
      now,
      [{ to: result.nodeId, from: gate, outcome: "body", item: { ...item, retry: retry + 1 } }],
      step,
    );
    return;
  }
  const scoped = {
    ...frame.inputs,
    ...def.nodes[result.nodeId]?.vars,
    ...vars,
    [`${gate}_item`]: frame.rows[index],
    [`${gate}_index`]: index,
    [`${gate}_retry`]: retry,
  };
  const routed = routeFrom(def, { ...state, vars: scoped }, now, result.nodeId, outcome);
  if (!routed.ok) return haltRun(def, state, actions, routed.halt);
  frame.results[index] = { index, attempts: retry + 1, outcome, vars };
  if (frame.next < frame.rows.length || !state.active.some((a) => a.item?.gate === gate))
    activate(
      def,
      now,
      [{ to: gate, from: result.nodeId, outcome, scope: frame.parents ?? [], refill: true }],
      step,
    );
}

function detectStall(def: FlowDefinition, state: FlowState, actions: FlowAction[]): void {
  if (state.status !== "running" || state.active.length > 0) return;
  const parked = Object.keys(state.joins).length > 0;
  haltRun(def, state, actions, parked ? "join_deadlock" : "stalled");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function startFlow(
  def: FlowDefinition,
  opts: { now: number; vars?: Record<string, unknown> | undefined },
): FlowStep {
  const state: FlowState = {
    status: "running",
    active: [],
    visits: {},
    executions: 0,
    vars: { ...(opts.vars ?? {}) },
    joins: {},
    started_at: opts.now,
  };
  const actions: FlowAction[] = [];
  const step: FlowStep = { state, actions };
  activate(def, opts.now, [{ to: def.entry, from: null, outcome: "start" }], step);
  detectStall(def, state, actions);
  return step;
}

export function advanceFlow(
  def: FlowDefinition,
  current: FlowState,
  result: NodeResult,
  opts: { now: number },
): FlowStep {
  if (current.status !== "running") return { state: current, actions: [] };

  const idx = current.active.findIndex(
    (a) => a.nodeId === result.nodeId && a.attempt === result.attempt,
  );
  // Not active: a duplicate report, or a node that was cancelled out from under
  // the agent. Either way the graph has already moved on.
  if (idx === -1) return { state: current, actions: [] };

  const state = cloneState(current);
  const scope = state.active[idx]?.scope;
  const item = state.active[idx]?.item;
  state.active.splice(idx, 1);
  const actions: FlowAction[] = [];
  const step: FlowStep = { state, actions };

  if (elapsedSecs(state, opts.now) > def.limits.execution_timeout_secs) {
    haltRun(def, state, actions, "execution_timeout");
    return { state, actions };
  }

  const node = def.nodes[result.nodeId];
  if (item) {
    advanceItem(def, step, item, result, opts.now);
    detectStall(def, state, actions);
    return step;
  }
  const error = loopWriteError(state, result.vars);
  if (error) {
    haltRun(def, state, actions, error);
    return step;
  }
  if (result.vars) state.vars = { ...state.vars, ...result.vars };
  // A verdict the node actually reported wins over a failure that arrived
  // afterwards — an agent that finished the work and then ran out of turns has
  // still decided. Callers rely on this too, but keeping it here means a future
  // caller cannot reintroduce the silent-verdict-loss bug.
  let outcome = result.outcome;
  if (result.error && !outcome) {
    if (!node?.on_error) {
      haltRun(def, state, actions, `node_error:${result.nodeId}:${result.error}`);
      return { state, actions };
    }
    outcome = node.on_error;
  }
  if (!outcome) {
    haltRun(def, state, actions, `no_outcome:${result.nodeId}`);
    return { state, actions };
  }

  const routed = routeFrom(def, state, opts.now, result.nodeId, outcome);
  if (!routed.ok) {
    haltRun(def, state, actions, routed.halt);
    return { state, actions };
  }

  if (scope) for (const next of routed.targets) next.scope = scope;
  activate(def, opts.now, routed.targets, step);
  detectStall(def, state, actions);
  return step;
}

/**
 * Wall-clock rail, for the caller's periodic sweep. A flow whose nodes are all
 * hung would never reach advanceFlow, so the timeout has to be checkable from
 * outside the graph too.
 */
export function checkFlowTimeout(
  def: FlowDefinition,
  current: FlowState,
  now: number,
): FlowStep | null {
  if (current.status !== "running") return null;
  if (elapsedSecs(current, now) <= def.limits.execution_timeout_secs) return null;
  const state = cloneState(current);
  const actions: FlowAction[] = [];
  haltRun(def, state, actions, "execution_timeout");
  return { state, actions };
}

export function exhaustTokenBudget(
  def: FlowDefinition,
  current: FlowState,
  missing: boolean,
): FlowStep {
  const state = cloneState(current);
  const actions: FlowAction[] = [];
  haltRun(def, state, actions, missing ? "token_usage_unavailable" : "token_budget");
  return { state, actions };
}

/** An interrupted command can have irreversible effects even without a stored verdict. */
export function interruptCommand(
  def: FlowDefinition,
  current: FlowState,
  nodeId: string,
): FlowStep {
  const state = cloneState(current);
  const actions: FlowAction[] = [];
  haltRun(
    { ...def, limits: { ...def.limits, halt_task_status: "paused" } },
    state,
    actions,
    `command_interrupted:${nodeId}`,
  );
  return { state, actions };
}

/** Human-readable one-liner for ledger comments and `orc flow status`. */
export function describeHalt(reason: string): string {
  const [kind, ...rest] = reason.split(":");
  const detail = rest.join(":");
  switch (kind) {
    case "incomplete_collection":
      return "the flow exited before all collection items finished";
    case "protected_loop_input":
      return `cannot overwrite "${detail}" while the loop is active`;
    case "item_failed":
      return `loop "${rest[0]}" exhausted retries at index ${rest[1]} (${rest.slice(2).join(":")})`;
    case "invalid_loop_input":
      return `loop "${detail}" needs a nonnegative integer count or an array for for_each`;
    case "max_visits":
      return `node "${detail}" hit its max_visits cap`;
    case "max_node_executions":
      return "flow hit its max_node_executions budget";
    case "execution_timeout":
      return "flow exceeded its execution_timeout_secs";
    case "command_interrupted":
      return `command "${detail}" was interrupted. Check its effects before restarting`;
    case "no_matching_edge":
      return `no edge matched after ${detail} — nothing to route to`;
    case "node_error":
      return `node failed with no on_error route: ${detail}`;
    case "no_outcome":
      return `node "${detail}" ended without reporting an outcome`;
    case "join_deadlock":
      return "every branch is parked at a join that can no longer be satisfied";
    case "stalled":
      return "no active nodes and nowhere left to go";
    case "gate_chain_limit":
      return "gate nodes routed into each other without reaching real work";
    case "concurrent_reentry":
      return `two branches reached "${detail}" at once — fan-in needs a join node`;
    case "unknown_node":
      return `edge pointed at undefined node "${detail}"`;
    default:
      return reason;
  }
}
