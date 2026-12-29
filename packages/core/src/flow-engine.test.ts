import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type FlowDefinition, parseFlowDefinition } from "./flow.js";
import {
  advanceFlow,
  checkFlowTimeout,
  evaluateCondition,
  type FlowAction,
  type FlowState,
  startFlow,
} from "./flow-engine.js";
import { BUILTIN_FLOW_SOURCES } from "./flows/builtin.js";

const NOW = 1_700_000_000;

function def(raw: unknown): FlowDefinition {
  const parsed = parseFlowDefinition(raw);
  if (!parsed.ok) throw new Error(`fixture is not a valid flow: ${parsed.errors.join("; ")}`);
  return parsed.definition;
}

function builtin(name: string): FlowDefinition {
  return def(
    BUILTIN_FLOW_SOURCES[name] ??
      JSON.parse(
        readFileSync(
          new URL("../../../tests/fixtures/flow-examples.json", import.meta.url),
          "utf8",
        ),
      )[name],
  );
}

function spawned(actions: FlowAction[]): string[] {
  return actions.filter((a) => a.kind === "spawn").map((a) => a.nodeId);
}

function cancelled(actions: FlowAction[]): string[] {
  return actions.filter((a) => a.kind === "cancel").map((a) => a.nodeId);
}

/** Resolve whichever node is active, using a scripted outcome per node visit. */
function drive(
  definition: FlowDefinition,
  script: (
    nodeId: string,
    attempt: number,
  ) => { outcome?: string; error?: string; vars?: Record<string, unknown> },
  opts?: { vars?: Record<string, unknown>; maxSteps?: number },
): { state: FlowState; trail: string[] } {
  const startOpts = opts?.vars ? { now: NOW, vars: opts.vars } : { now: NOW };
  let step = startFlow(definition, startOpts);
  const trail = spawned(step.actions);
  let guard = 0;

  while (step.state.status === "running" && step.state.active.length > 0) {
    if (++guard > (opts?.maxSteps ?? 100)) throw new Error("drive() did not converge");
    const node = step.state.active[0];
    if (!node) break;
    const result = script(node.nodeId, node.attempt);
    step = advanceFlow(definition, step.state, { ...node, ...result }, { now: NOW });
    trail.push(...spawned(step.actions));
  }
  return { state: step.state, trail };
}

describe("orc-review-only", () => {
  const flow = builtin("orc-review-only");
  for (const [outcome, status] of [
    ["approved", "done"],
    ["changes_requested", "changes_requested"],
    ["insufficient_evidence", "paused"],
  ] as const) {
    test(`routes ${outcome} without an unbounded retry`, () => {
      const result = drive(flow, () => ({ outcome }));
      expect(result.state.status).toBe("completed");
      expect(result.state.task_status).toBe(status);
      expect(result.trail).toEqual(["review"]);
    });
  }
  test("reviewer failure pauses rather than approving", () => {
    expect(drive(flow, () => ({ error: "Evaluator unavailable" })).state.task_status).toBe(
      "paused",
    );
  });
});

describe("human-sign-off SDLC", () => {
  const flow = builtin("orc-human-review");
  test("human rejection is bounded even when the task opts out of agent review", () => {
    const result = drive(
      flow,
      (node) => ({
        outcome:
          node === "build" ? "submitted" : node === "review" ? "approved" : "changes_requested",
      }),
      { vars: { required_review: false, max_review_rounds: 2 } },
    );
    expect(result.state.task_status).toBe("paused");
    expect(result.state.visits.build).toBe(2);
    expect(result.state.visits.review).toBe(2);
    expect(result.state.visits.signoff).toBe(2);
  });
  test("missing review evidence cannot reach human approval or done", () => {
    const result = drive(
      flow,
      (node) => ({ outcome: node === "build" ? "submitted" : "insufficient_evidence" }),
      { vars: { required_review: true, max_review_rounds: 3 } },
    );
    expect(result.state.task_status).toBe("paused");
    expect(result.state.visits.signoff).toBeUndefined();
    expect(result.state.visits.done).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

describe("evaluateCondition", () => {
  const ctx = {
    outcome: "fail",
    visits: { build: 2 },
    executions: 5,
    vars: { score: 7, label: "needs work", flag: true, budget: 4 },
    elapsed_secs: 30,
    self: "verify",
  };

  test("always matches", () => {
    expect(evaluateCondition({ always: true }, ctx)).toBe(true);
  });

  test("outcome matches a string or a list", () => {
    expect(evaluateCondition({ outcome: "fail" }, ctx)).toBe(true);
    expect(evaluateCondition({ outcome: "pass" }, ctx)).toBe(false);
    expect(evaluateCondition({ outcome: ["pass", "fail"] }, ctx)).toBe(true);
  });

  test("visits defaults to the node the edge leaves from", () => {
    expect(evaluateCondition({ visits: { lt: 1 } }, ctx)).toBe(true); // verify: 0 visits
    expect(evaluateCondition({ visits: { node: "build", eq: 2 } }, ctx)).toBe(true);
    expect(evaluateCondition({ visits: { node: "build", gte: 3 } }, ctx)).toBe(false);
  });

  test("comparators can reference a run var", () => {
    expect(evaluateCondition({ visits: { node: "build", lt: { var: "budget" } } }, ctx)).toBe(true);
    expect(evaluateCondition({ visits: { node: "build", gte: { var: "budget" } } }, ctx)).toBe(
      false,
    );
  });

  test("a missing or non-numeric var operand fails closed", () => {
    expect(evaluateCondition({ visits: { node: "build", lt: { var: "nope" } } }, ctx)).toBe(false);
    expect(evaluateCondition({ visits: { node: "build", lt: { var: "label" } } }, ctx)).toBe(false);
  });

  test("var comparisons cover equality, numbers, contains and existence", () => {
    expect(evaluateCondition({ var: "flag", eq: true }, ctx)).toBe(true);
    expect(evaluateCondition({ var: "score", gte: 7 }, ctx)).toBe(true);
    expect(evaluateCondition({ var: "score", gt: 7 }, ctx)).toBe(false);
    expect(evaluateCondition({ var: "label", contains: "needs" }, ctx)).toBe(true);
    expect(evaluateCondition({ var: "missing", exists: false }, ctx)).toBe(true);
    expect(evaluateCondition({ var: "score", exists: true }, ctx)).toBe(true);
    // A numeric comparison against a non-number is false, not a throw.
    expect(evaluateCondition({ var: "label", gt: 1 }, ctx)).toBe(false);
  });

  test("elapsed_secs and executions read run counters", () => {
    expect(evaluateCondition({ elapsed_secs: { gt: 10 } }, ctx)).toBe(true);
    expect(evaluateCondition({ executions: { lt: 5 } }, ctx)).toBe(false);
  });

  test("all/any/not compose", () => {
    expect(evaluateCondition({ all: [{ outcome: "fail" }, { var: "flag", eq: true }] }, ctx)).toBe(
      true,
    );
    expect(evaluateCondition({ all: [{ outcome: "fail" }, { var: "flag", eq: false }] }, ctx)).toBe(
      false,
    );
    expect(evaluateCondition({ any: [{ outcome: "pass" }, { outcome: "fail" }] }, ctx)).toBe(true);
    expect(evaluateCondition({ not: { outcome: "pass" } }, ctx)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// orc-default — the flow that replaced the hardcoded worker/reviewer pipeline
// ---------------------------------------------------------------------------

describe("orc-default", () => {
  const flow = builtin("orc-default");
  const vars = { required_review: true, max_review_rounds: 3 };

  test("build then approve completes the task", () => {
    const { state, trail } = drive(
      flow,
      (node) => ({ outcome: node === "build" ? "submitted" : "approved" }),
      { vars },
    );
    expect(trail).toEqual(["build", "review"]);
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("done");
  });

  test("changes_requested loops back to build within the task's budget, then escalates", () => {
    const { state, trail } = drive(
      flow,
      (node) => ({
        outcome: node === "build" ? "submitted" : "changes_requested",
      }),
      { vars },
    );
    // max_review_rounds 3 → build runs 3 times, matching the pre-flow
    // review_rounds behaviour, then hands back to a human. Escalation is a
    // terminal node, so the graph completed — it is the task that is paused.
    expect(trail.filter((n) => n === "build")).toHaveLength(3);
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("paused");
  });

  test("required_review=false skips the review node entirely", () => {
    const { state, trail } = drive(flow, () => ({ outcome: "submitted" }), {
      vars: { required_review: false, max_review_rounds: 3 },
    });
    expect(trail).toEqual(["build"]);
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("done");
  });

  test("a blocked build ends the flow with the task blocked", () => {
    const { state } = drive(flow, () => ({ outcome: "blocked" }), { vars });
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("blocked");
  });

  test("a crashed build routes through on_error instead of halting", () => {
    const { state } = drive(flow, () => ({ error: "agent crashed" }), { vars });
    // build.on_error = blocked → terminal blocked, not an opaque halt.
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("blocked");
  });

  test("a review error falls through to escalation", () => {
    const { state } = drive(
      flow,
      (node) => (node === "build" ? { outcome: "submitted" } : { error: "reviewer died" }),
      { vars },
    );
    expect(state.status).toBe("completed");
    expect(state.task_status).toBe("paused");
  });

  test("a missing max_review_rounds var cannot open an unbounded loop", () => {
    const { state, trail } = drive(
      flow,
      (node) => ({
        outcome: node === "build" ? "submitted" : "changes_requested",
      }),
      { vars: { required_review: true } },
    );
    // The loopback guard cannot resolve its budget, so it never fires: one
    // build, then straight to escalation.
    expect(trail.filter((n) => n === "build")).toHaveLength(1);
    expect(state.task_status).toBe("paused");
  });
});

// ---------------------------------------------------------------------------
// Termination rails
// ---------------------------------------------------------------------------

describe("termination rails", () => {
  const loopFlow = def({
    name: "loop",
    entry: "work",
    limits: { max_node_executions: 5, execution_timeout_secs: 100 },
    nodes: {
      work: { kind: "agent", skill: "s", max_visits: 3, outcomes: ["again"] },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "work", to: "work", when: { outcome: "again" } },
      { from: "work", to: "done", when: { always: true } },
    ],
  });

  test("max_visits stops a self-loop", () => {
    const { state, trail } = drive(loopFlow, () => ({ outcome: "again" }));
    expect(trail).toHaveLength(3);
    expect(state.status).toBe("halted");
    expect(state.halt_reason).toBe("max_visits:work");
    expect(state.task_status).toBe("paused");
  });

  test("max_node_executions stops a loop with no per-node cap", () => {
    const noCap = def({
      name: "nocap",
      entry: "work",
      limits: { max_node_executions: 4, execution_timeout_secs: 100 },
      nodes: {
        work: { kind: "agent", skill: "s", outcomes: ["again"] },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "work", to: "work", when: { outcome: "again" } },
        { from: "work", to: "done", when: { always: true } },
      ],
    });
    const { state, trail } = drive(noCap, () => ({ outcome: "again" }));
    expect(trail).toHaveLength(4);
    expect(state.halt_reason).toBe("max_node_executions");
  });

  test("the wall clock halts a flow that overran while a node was working", () => {
    const step = startFlow(loopFlow, { now: NOW });
    const node = step.state.active[0];
    if (!node) throw new Error("expected an active node");
    const late = advanceFlow(
      loopFlow,
      step.state,
      { ...node, outcome: "again" },
      { now: NOW + 101 },
    );
    expect(late.state.status).toBe("halted");
    expect(late.state.halt_reason).toBe("execution_timeout");
  });

  test("checkFlowTimeout catches a run whose nodes never report at all", () => {
    const step = startFlow(loopFlow, { now: NOW });
    expect(checkFlowTimeout(loopFlow, step.state, NOW + 50)).toBeNull();
    const timedOut = checkFlowTimeout(loopFlow, step.state, NOW + 101);
    expect(timedOut?.state.status).toBe("halted");
    expect(cancelled(timedOut?.actions ?? [])).toEqual(["work"]);
  });

  test("an unroutable outcome halts instead of hanging", () => {
    const { state } = drive(loopFlow, () => ({ outcome: "unexpected" }), {
      maxSteps: 5,
    });
    // The catch-all edge takes it to done; remove that and it must halt.
    expect(state.status).toBe("completed");

    const strict = def({
      name: "strict",
      entry: "work",
      nodes: {
        work: { kind: "agent", skill: "s", outcomes: ["ok"] },
        done: { kind: "terminal" },
      },
      edges: [{ from: "work", to: "done", when: { outcome: "ok" } }],
    });
    const { state: halted } = drive(strict, () => ({ outcome: "surprise" }));
    expect(halted.status).toBe("halted");
    expect(halted.halt_reason).toBe("no_matching_edge:work:surprise");
  });

  test("a node error with no on_error route halts with the error attached", () => {
    const strict = def({
      name: "strict2",
      entry: "work",
      nodes: {
        work: { kind: "agent", skill: "s", outcomes: ["ok"] },
        done: { kind: "terminal" },
      },
      edges: [{ from: "work", to: "done", when: { outcome: "ok" } }],
    });
    const { state } = drive(strict, () => ({ error: "boom" }));
    expect(state.status).toBe("halted");
    expect(state.halt_reason).toBe("node_error:work:boom");
  });

  test("a node that reports nothing at all halts rather than stalling", () => {
    const { state } = drive(loopFlow, () => ({}));
    expect(state.status).toBe("halted");
    expect(state.halt_reason).toBe("no_outcome:work");
  });

  test("mutually routing gates trip the gate chain limit", () => {
    // The exit edge is statically reachable (so the graph validates) but its
    // condition never holds at runtime, leaving the gates routing to each other.
    const gateLoop = def({
      name: "gateloop",
      entry: "a",
      limits: { max_node_executions: 500 },
      nodes: {
        a: { kind: "gate" },
        b: { kind: "gate" },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "a", to: "done", when: { var: "escape_hatch", eq: true } },
        { from: "a", to: "b", when: { always: true } },
        { from: "b", to: "a", when: { always: true } },
      ],
    });
    const step = startFlow(gateLoop, { now: NOW });
    expect(step.state.status).toBe("halted");
    expect(step.state.halt_reason).toBe("gate_chain_limit");
  });
});

// ---------------------------------------------------------------------------
// Fan-out and joins
// ---------------------------------------------------------------------------

describe("fan-out and joins", () => {
  const flow = builtin("orc-parallel-review");
  const vars = { max_review_rounds: 3 };

  test("one build fans out into three concurrent reviewers", () => {
    const step = startFlow(flow, { now: NOW, vars });
    const build = step.state.active[0];
    if (!build) throw new Error("expected build");
    const next = advanceFlow(flow, step.state, { ...build, outcome: "submitted" }, { now: NOW });
    expect(spawned(next.actions).sort()).toEqual([
      "review_correctness",
      "review_security",
      "review_tests",
    ]);
    expect(next.state.active).toHaveLength(3);
  });

  test("the join waits for every branch before the verdict routes", () => {
    let step = startFlow(flow, { now: NOW, vars });
    const build = step.state.active[0];
    if (!build) throw new Error("expected build");
    step = advanceFlow(flow, step.state, { ...build, outcome: "submitted" }, { now: NOW });

    const branches = [...step.state.active];
    const okVar: Record<string, string> = {
      review_correctness: "correctness_ok",
      review_security: "security_ok",
      review_tests: "tests_ok",
    };

    for (const [i, branch] of branches.entries()) {
      const varName = okVar[branch.nodeId] as string;
      step = advanceFlow(
        flow,
        step.state,
        { ...branch, outcome: "reviewed", vars: { [varName]: true } },
        { now: NOW },
      );
      if (i < branches.length - 1) {
        // Still parked at the join, nothing new spawned, flow still running.
        expect(step.state.status).toBe("running");
        expect(spawned(step.actions)).toEqual([]);
        expect(Object.keys(step.state.joins)).toEqual(["verdict"]);
      }
    }

    expect(step.state.status).toBe("completed");
    expect(step.state.task_status).toBe("done");
  });

  test("a failing branch sends the work back to build with verdict vars cleared", () => {
    let step = startFlow(flow, { now: NOW, vars });
    const build = step.state.active[0];
    if (!build) throw new Error("expected build");
    step = advanceFlow(flow, step.state, { ...build, outcome: "submitted" }, { now: NOW });

    const results: Record<string, boolean> = {
      review_correctness: true,
      review_security: false,
      review_tests: true,
    };
    const okVar: Record<string, string> = {
      review_correctness: "correctness_ok",
      review_security: "security_ok",
      review_tests: "tests_ok",
    };
    for (const branch of [...step.state.active]) {
      const varName = okVar[branch.nodeId] as string;
      step = advanceFlow(
        flow,
        step.state,
        {
          ...branch,
          outcome: "reviewed",
          vars: { [varName]: results[branch.nodeId] },
        },
        { now: NOW },
      );
    }

    expect(spawned(step.actions)).toEqual(["build"]);
    // Re-entering build resets the verdicts, so last round's passes cannot
    // carry over and wave the next round through.
    expect(step.state.vars.correctness_ok).toBeNull();
    expect(step.state.vars.security_ok).toBeNull();
    expect(step.state.vars.tests_ok).toBeNull();
  });

  test("an any-join takes the first arrival and cancels its siblings", () => {
    const raceFlow = def({
      name: "race",
      entry: "start",
      nodes: {
        start: { kind: "gate", routing: "all" },
        a: { kind: "agent", skill: "s", outcomes: ["ok"] },
        b: { kind: "agent", skill: "s", outcomes: ["ok"] },
        pick: { kind: "gate", join: { mode: "any", from: ["a", "b"] } },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "pick", when: { always: true } },
        { from: "b", to: "pick", when: { always: true } },
        { from: "pick", to: "done", when: { always: true } },
      ],
    });

    const step = startFlow(raceFlow, { now: NOW });
    expect(step.state.active).toHaveLength(2);
    const first = step.state.active[0];
    if (!first) throw new Error("expected a branch");
    const next = advanceFlow(raceFlow, step.state, { ...first, outcome: "ok" }, { now: NOW });
    expect(next.state.status).toBe("completed");
    expect(cancelled(next.actions)).toEqual(["b"]);
    expect(next.state.active).toHaveLength(0);
  });

  test("a terminal reached on one branch cancels the others", () => {
    const bailFlow = def({
      name: "bail",
      entry: "start",
      nodes: {
        start: { kind: "gate", routing: "all" },
        a: { kind: "agent", skill: "s", outcomes: ["abort", "ok"] },
        b: { kind: "agent", skill: "s", outcomes: ["ok"] },
        join: { kind: "gate", join: { mode: "all", from: ["a", "b"] } },
        stopped: { kind: "terminal", task_status: "blocked" },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "stopped", when: { outcome: "abort" } },
        { from: "a", to: "join", when: { always: true } },
        { from: "b", to: "join", when: { always: true } },
        { from: "join", to: "done", when: { always: true } },
      ],
    });

    const step = startFlow(bailFlow, { now: NOW });
    const a = step.state.active.find((n) => n.nodeId === "a");
    if (!a) throw new Error("expected a");
    const next = advanceFlow(bailFlow, step.state, { ...a, outcome: "abort" }, { now: NOW });
    expect(next.state.status).toBe("completed");
    expect(next.state.task_status).toBe("blocked");
    expect(cancelled(next.actions)).toEqual(["b"]);
  });

  test("an arrival from a previous round cannot satisfy a join in a later one", () => {
    // `r2` can bypass the join and loop back to `build`, leaving `r1`'s arrival
    // parked. Without generation stamps, that stale arrival satisfies the join
    // on the next round — completing the flow and cancelling `r1`'s second
    // review, whose findings were never read.
    const bypassFlow = def({
      name: "join-bypass",
      entry: "build",
      limits: { max_node_executions: 40 },
      nodes: {
        build: { kind: "gate", routing: "all" },
        r1: { kind: "agent", skill: "s", outcomes: ["ok"] },
        r2: { kind: "agent", skill: "s", outcomes: ["ok", "redo"] },
        verdict: { kind: "gate", join: { mode: "all", from: ["r1", "r2"] } },
        done: { kind: "terminal" },
        gave_up: { kind: "terminal", task_status: "paused" },
      },
      edges: [
        { from: "build", to: "r1" },
        { from: "build", to: "r2" },
        { from: "r1", to: "verdict", when: { always: true } },
        { from: "r2", to: "verdict", when: { outcome: "ok" } },
        { from: "r2", to: "build", when: { visits: { node: "build", lt: 3 } } },
        { from: "r2", to: "gave_up", when: { always: true } },
        { from: "verdict", to: "done", when: { always: true } },
      ],
    });

    let step = startFlow(bypassFlow, { now: NOW });
    expect(step.state.active.map((a) => a.nodeId).sort()).toEqual(["r1", "r2"]);

    // Round 1: r1 parks at the join, r2 loops back to build.
    const r1a = step.state.active.find((a) => a.nodeId === "r1");
    const r2a = step.state.active.find((a) => a.nodeId === "r2");
    if (!r1a || !r2a) throw new Error("expected both reviewers");
    step = advanceFlow(bypassFlow, step.state, { ...r1a, outcome: "ok" }, { now: NOW });
    expect(Object.keys(step.state.joins)).toEqual(["verdict"]);
    step = advanceFlow(bypassFlow, step.state, { ...r2a, outcome: "redo" }, { now: NOW });
    expect(spawned(step.actions).sort()).toEqual(["r1", "r2"]);

    // Round 2: r2 alone reports ok. The round-1 arrival is stale, so the join
    // must NOT fire and r1's second review must stay alive.
    const r2b = step.state.active.find((a) => a.nodeId === "r2");
    if (!r2b) throw new Error("expected r2 again");
    step = advanceFlow(bypassFlow, step.state, { ...r2b, outcome: "ok" }, { now: NOW });
    expect(step.state.status).toBe("running");
    expect(cancelled(step.actions)).toEqual([]);
    expect(step.state.active.map((a) => a.nodeId)).toEqual(["r1"]);

    // It fires once the live r1 arrives.
    const r1b = step.state.active.find((a) => a.nodeId === "r1");
    if (!r1b) throw new Error("expected r1 again");
    step = advanceFlow(bypassFlow, step.state, { ...r1b, outcome: "ok" }, { now: NOW });
    expect(step.state.status).toBe("completed");
  });

  test("two branches converging on a non-join node is refused, not silently doubled", () => {
    // Both copies would sit in `active` at once, and a reporting agent has no
    // way to say which one it is — so one attempt's verdict lands on the other's
    // row. A join is the construct for fan-in.
    const fanInFlow = def({
      name: "bad-fan-in",
      entry: "start",
      nodes: {
        start: { kind: "gate", routing: "all" },
        a: { kind: "agent", skill: "s", outcomes: ["ok"] },
        b: { kind: "agent", skill: "s", outcomes: ["ok"] },
        shared: { kind: "agent", skill: "s", outcomes: ["ok"] },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "shared", when: { always: true } },
        { from: "b", to: "shared", when: { always: true } },
        { from: "shared", to: "done", when: { always: true } },
      ],
    });

    let step = startFlow(fanInFlow, { now: NOW });
    const a = step.state.active.find((n) => n.nodeId === "a");
    const b = step.state.active.find((n) => n.nodeId === "b");
    if (!a || !b) throw new Error("expected both branches");
    step = advanceFlow(fanInFlow, step.state, { ...a, outcome: "ok" }, { now: NOW });
    expect(step.state.active.map((n) => n.nodeId)).toContain("shared");
    step = advanceFlow(fanInFlow, step.state, { ...b, outcome: "ok" }, { now: NOW });
    expect(step.state.status).toBe("halted");
    expect(step.state.halt_reason).toBe("concurrent_reentry:shared");
  });

  test("branches parked at a join that can never complete are a detected deadlock", () => {
    const deadFlow = def({
      name: "dead",
      entry: "start",
      nodes: {
        start: { kind: "gate" },
        a: { kind: "agent", skill: "s", outcomes: ["ok"] },
        ghost: { kind: "agent", skill: "s", outcomes: ["ok"] },
        join: { kind: "gate", join: { mode: "all", from: ["a", "ghost"] } },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "start", to: "ghost", when: { var: "spawn_ghost", eq: true } },
        { from: "start", to: "a", when: { always: true } },
        { from: "a", to: "join", when: { always: true } },
        { from: "ghost", to: "join", when: { always: true } },
        { from: "join", to: "done", when: { always: true } },
      ],
    });
    // `ghost` never actually runs, so the all-join can never be satisfied and
    // the one live branch parks forever.
    const { state } = drive(deadFlow, () => ({ outcome: "ok" }));
    expect(state.status).toBe("halted");
    expect(state.halt_reason).toBe("join_deadlock");
  });
});

// ---------------------------------------------------------------------------
// Session reuse and idempotency
// ---------------------------------------------------------------------------

describe("revisit semantics", () => {
  test("reset_on_revisit=false asks the caller to resume the previous session", () => {
    const flow = builtin("orc-supervisor");
    let step = startFlow(flow, { now: NOW });
    const first = step.state.active[0];
    if (!first) throw new Error("expected execute");
    expect(step.actions[0]).toMatchObject({
      kind: "spawn",
      nodeId: "execute",
      resume: false,
    });

    step = advanceFlow(flow, step.state, { ...first, outcome: "milestone" }, { now: NOW });
    const supervise = step.state.active[0];
    if (!supervise) throw new Error("expected supervise");
    step = advanceFlow(
      flow,
      step.state,
      { ...supervise, outcome: "continue", vars: { directive: "keep going" } },
      { now: NOW },
    );

    // The executor keeps its context across rounds; the supervisor never does.
    expect(step.actions.find((a) => a.kind === "spawn")).toMatchObject({
      nodeId: "execute",
      attempt: 2,
      resume: true,
    });
    expect(step.state.vars.directive).toBe("keep going");
  });

  test("reset_on_revisit=true (the default) always starts a fresh session", () => {
    const loop = def({
      name: "fresh-each-time",
      entry: "work",
      nodes: {
        work: { kind: "agent", skill: "s", max_visits: 3, outcomes: ["again"] },
        done: { kind: "terminal" },
      },
      edges: [
        { from: "work", to: "work", when: { outcome: "again" } },
        { from: "work", to: "done", when: { always: true } },
      ],
    });
    let step = startFlow(loop, { now: NOW });
    const first = step.state.active[0];
    if (!first) throw new Error("expected work");
    step = advanceFlow(loop, step.state, { ...first, outcome: "again" }, { now: NOW });
    expect(step.actions.find((a) => a.kind === "spawn")).toMatchObject({
      nodeId: "work",
      attempt: 2,
      resume: false,
    });
  });

  test("orc-default resumes the worker's session on a rework round", () => {
    // The pre-flow loop resumed the worker and sent only the new feedback; this
    // is what makes orc-default behaviour-preserving rather than merely similar.
    const flow = builtin("orc-default");
    const vars = { required_review: true, max_review_rounds: 3 };
    let step = startFlow(flow, { now: NOW, vars });
    const build = step.state.active[0];
    if (!build) throw new Error("expected build");
    expect(step.actions[0]).toMatchObject({
      nodeId: "build",
      attempt: 1,
      resume: false,
    });

    step = advanceFlow(flow, step.state, { ...build, outcome: "submitted" }, { now: NOW });
    const review = step.state.active[0];
    if (!review) throw new Error("expected review");
    step = advanceFlow(flow, step.state, { ...review, outcome: "changes_requested" }, { now: NOW });
    expect(step.actions.find((a) => a.kind === "spawn")).toMatchObject({
      nodeId: "build",
      attempt: 2,
      resume: true,
    });
  });
});

describe("idempotency", () => {
  const flow = builtin("orc-default");
  const vars = { required_review: true, max_review_rounds: 3 };

  test("a duplicate report for an already-resolved node is ignored", () => {
    const step = startFlow(flow, { now: NOW, vars });
    const build = step.state.active[0];
    if (!build) throw new Error("expected build");
    const first = advanceFlow(flow, step.state, { ...build, outcome: "submitted" }, { now: NOW });
    const replay = advanceFlow(flow, first.state, { ...build, outcome: "submitted" }, { now: NOW });
    expect(replay.actions).toEqual([]);
    expect(replay.state).toBe(first.state);
  });

  test("a report for a stale attempt number is ignored", () => {
    const step = startFlow(flow, { now: NOW, vars });
    const stale = advanceFlow(
      flow,
      step.state,
      { nodeId: "build", attempt: 99, outcome: "submitted" },
      { now: NOW },
    );
    expect(stale.actions).toEqual([]);
  });

  test("advancing a finished flow is a no-op", () => {
    const { state } = drive(
      flow,
      (node) => ({ outcome: node === "build" ? "submitted" : "approved" }),
      { vars },
    );
    expect(state.status).toBe("completed");
    const after = advanceFlow(
      flow,
      state,
      { nodeId: "review", attempt: 1, outcome: "approved" },
      { now: NOW },
    );
    expect(after.actions).toEqual([]);
  });
});

describe("all builtin flows", () => {
  test("default to one hour and honor explicit execution limits", () => {
    for (const name of ["orc-default", "orc-human-review", "orc-review-only"]) {
      expect(builtin(name).limits.execution_timeout_secs).toBe(3_600);
    }
    const base = builtin("orc-default");
    for (const limits of [undefined, { max_parallel: 2 }]) {
      expect(def({ ...base, limits }).limits.execution_timeout_secs).toBe(3_600);
    }
    const longer = def({ ...base, limits: { execution_timeout_secs: 7_200 } });
    const state = startFlow(base, { now: NOW }).state;
    expect(checkFlowTimeout(base, state, NOW + 3_601)?.state.halt_reason).toBe("execution_timeout");
    expect(checkFlowTimeout(longer, state, NOW + 3_601)).toBeNull();
  });

  test("parse, validate, and start without halting", () => {
    for (const [name, raw] of Object.entries(BUILTIN_FLOW_SOURCES)) {
      const parsed = parseFlowDefinition(raw);
      expect(parsed.ok, `${name} should be a valid flow`).toBe(true);
      if (!parsed.ok) continue;
      const step = startFlow(parsed.definition, {
        now: NOW,
        vars: { required_review: true, max_review_rounds: 3 },
      });
      expect(step.state.status, `${name} should start running`).toBe("running");
      expect(step.state.active.length, `${name} should spawn an entry node`).toBeGreaterThan(0);
    }
  });
});

describe("configurable loop gate", () => {
  function graph(loop: unknown, max_visits = 6) {
    return {
      name: "repeat",
      entry: "next",
      nodes: {
        next: { kind: "gate", loop, max_visits },
        work: { kind: "human", outcomes: ["again", "stop"] },
        end: { kind: "terminal" },
      },
      edges: [
        { from: "next", to: "work", when: { outcome: "body" } },
        { from: "next", to: "end", when: { outcome: "done" } },
        { from: "work", to: "next", when: { outcome: "again" } },
        { from: "work", to: "end", when: { outcome: "stop" } },
      ],
    };
  }
  const again = () => ({ outcome: "again" });

  test("counts from zero and includes the final gate check in the budget", () => {
    const result = drive(def(graph({ count: { var: "size" } })), again, { vars: { size: 3 } });
    expect(result.trail).toEqual(["work", "work", "work"]);
    expect(result.state.executions).toBe(7);
    expect(result.state.status).toBe("completed");
    expect(drive(def(graph({ count: 0 })), again).trail).toEqual([]);
    for (const size of [undefined, -1, 1.5, "3"]) {
      const invalid = drive(def(graph({ count: { var: "size" } })), again, { vars: { size } });
      expect(invalid.state.halt_reason).toBe("invalid_loop_input:next");
    }
    expect(drive(def(graph({ count: 3 })), () => ({ outcome: "stop" })).trail).toEqual(["work"]);
  });

  test("while checks before entry, sees reports and respects limits", () => {
    const flow = def(graph({ while: { var: "more", eq: true } }, 3));
    expect(drive(flow, again).trail).toEqual([]);
    const result = drive(flow, (_, n) => ({ outcome: "again", vars: { more: n < 2 } }), {
      vars: { more: true },
    });
    expect(result.trail).toEqual(["work", "work"]);
    expect(result.state.status).toBe("completed");
    expect(drive(flow, again, { vars: { more: true } }).state.halt_reason).toBe("max_visits:next");
  });

  test("while can use the incoming outcome and a command metric", () => {
    const flow = def(
      graph({
        while: {
          any: [{ outcome: "start" }, { all: [{ outcome: "again" }, { var: "score", lt: 2 }] }],
        },
      }),
    );
    const result = drive(flow, (_, n) => ({ outcome: "again", vars: { score: n } }));
    expect(result.trail).toEqual(["work", "work"]);
    expect(result.state.status).toBe("completed");
  });

  test("for each survives serialization, preserves item types and clears bindings on done", () => {
    const flow = def(graph({ for_each: "rows" }));
    const rows = [false, null, { a: 1 }];
    let step = startFlow(flow, { now: NOW, vars: { rows } });
    for (const [index, item] of rows.entries()) {
      expect(step.state.vars).toMatchObject({ next_index: index, next_item: item });
      step = advanceFlow(
        flow,
        JSON.parse(JSON.stringify(step.state)),
        { nodeId: "work", attempt: index + 1, outcome: "again" },
        { now: NOW },
      );
    }
    expect(step.state.status).toBe("completed");
    expect(step.state.vars).toEqual({ rows });
    expect(drive(flow, again, { vars: { rows: [] } }).trail).toEqual([]);
    for (const value of [undefined, "bad", "{}", 3]) {
      expect(drive(flow, again, { vars: { rows: value } }).state.halt_reason).toBe(
        "invalid_loop_input:next",
      );
    }
  });

  test("rejects invalid modes, conditions and missing routes", () => {
    for (const loop of [
      { count: -1 },
      { count: 1, while: { always: true } },
      { while: { visits: { node: "missing", lt: 2 } } },
    ]) {
      expect(parseFlowDefinition(graph(loop)).ok).toBe(false);
    }
    const raw = graph({ count: 2 });
    raw.edges.splice(1, 1);
    expect(parseFlowDefinition(raw).ok).toBe(false);
  });
});

test("flow definitions reject unsupported schemas and undeclared required fields", () => {
  function parse(output_schema: unknown, kind = "agent") {
    return parseFlowDefinition({
      name: "typed",
      entry: "check",
      nodes: {
        check: { kind, prompt: "Report results", output_schema },
        done: { kind: "terminal" },
      },
      edges: [{ from: "check", to: "done", when: { outcome: "ok" } }],
    });
  }
  const schema = {
    type: "object",
    properties: { label: { type: "string", enum: ["ok", "skip"] } },
  };
  expect(parse(schema).ok).toBe(true);
  expect(parse(schema, "gate").ok).toBe(false);
  expect(parse({ ...schema, required: ["missing"] }).ok).toBe(false);
  expect(parse({ ...schema, properties: { name: { type: "string", pattern: "." } } }).ok).toBe(
    false,
  );
  expect(parse({ ...schema, properties: { names: { type: "array" } } }).ok).toBe(false);
});

describe("durable loop frames", () => {
  const edge = (from: string, to: string, outcome: string) => ({ from, to, when: { outcome } });
  const source = {
    name: "batch",
    entry: "next",
    nodes: {
      next: {
        kind: "gate",
        loop: { for_each: "rows", max_parallel: 2, max_retries: 1, collect: "results" },
      },
      work: { kind: "agent", prompt: "Read one item", outcomes: ["ok", "failed"] },
      done: { kind: "terminal" },
    },
    edges: [
      edge("next", "work", "body"),
      edge("next", "done", "done"),
      { from: "work", to: "next" },
    ],
  };
  test("nested loops reset the inner cursor without resetting execution limits", () => {
    const flow = def({
      ...source,
      entry: "outer",
      nodes: {
        ...source.nodes,
        outer: { kind: "gate", loop: { count: 2 } },
        next: { kind: "gate", loop: { for_each: "rows" } },
      },
      edges: [
        edge("outer", "next", "body"),
        edge("outer", "done", "done"),
        edge("next", "work", "body"),
        edge("next", "outer", "done"),
        { from: "work", to: "next" },
      ],
    });
    const result = drive(flow, () => ({ outcome: "ok" }), { vars: { rows: ["a", "b"] } });
    expect(result.trail).toEqual(Array(4).fill("work"));
    expect(result.state.visits.next).toBe(6);
    expect(result.state.status).toBe("completed");
  });
  test("a sequential worker cannot rewrite the plan", () => {
    const flow = def({
      ...source,
      nodes: { ...source.nodes, next: { kind: "gate", loop: { for_each: "rows" } } },
    });
    const result = drive(flow, () => ({ outcome: "ok", vars: { rows: [] } }), {
      vars: { rows: ["a", "b"] },
    });
    expect(result.state.status).toBe("halted");
    expect(result.state.vars.rows).toEqual(["a", "b"]);
  });
  test("a rolling window survives replay and retries only the failed index", () => {
    const flow = def(source);
    let step = startFlow(flow, { now: NOW, vars: { rows: ["a", "b", "c"] } });
    expect(spawned(step.actions)).toEqual(["work", "work"]);
    function report(attempt: number, outcome: string, value: string) {
      step = advanceFlow(
        flow,
        JSON.parse(JSON.stringify(step.state)),
        { nodeId: "work", attempt, outcome, vars: { value } },
        { now: NOW },
      );
    }
    report(2, "ok", "B");
    expect(step.state.active.map((a) => a.attempt)).toEqual([1, 3]);
    report(1, "failed", "bad");
    expect(step.state.active.map((a) => a.attempt)).toEqual([3, 4]);
    report(1, "ok", "stale");
    expect(step.actions).toEqual([]);
    report(3, "ok", "C");
    expect(step.state.status).toBe("running");
    expect(step.state.vars.results).toBeUndefined();
    report(4, "ok", "A");
    expect(step.state.status).toBe("completed");
    expect(step.state.vars).toEqual({
      rows: ["a", "b", "c"],
      results: ["A", "B", "C"].map((value, index) => ({
        index,
        outcome: "ok",
        attempts: index === 0 ? 2 : 1,
        vars: { value },
      })),
    });
  });
  test("exhaustion cancels siblings without publishing partial results", () => {
    const flow = def(source);
    const start = startFlow(flow, { now: NOW, vars: { rows: ["a", "b", "c"] } });
    const fail = (state: FlowState, attempt: number) =>
      advanceFlow(flow, state, { nodeId: "work", attempt, outcome: "failed" }, { now: NOW });
    const step = fail(fail(start.state, 1).state, 3);
    expect(step.state.status).toBe("halted");
    expect(cancelled(step.actions)).toEqual(["work"]);
    expect(step.state.vars.results).toBeUndefined();
    expect(start.state.active).toHaveLength(2);
  });

  const outer = {
    ...source,
    entry: "outer",
    nodes: { ...source.nodes, outer: { kind: "gate", loop: { count: 2 } } },
    edges: [
      edge("outer", "next", "body"),
      edge("outer", "done", "done"),
      edge("next", "work", "body"),
      edge("next", "outer", "done"),
      { from: "work", to: "next" },
    ],
  };
  test("a 32-wide window after another gate is not a gate cycle", () => {
    const flow = def({
      ...outer,
      limits: { max_parallel: 32, max_node_executions: 500 },
      nodes: {
        ...outer.nodes,
        next: { kind: "gate", loop: { for_each: "rows", max_parallel: 32 } },
      },
    });
    expect(
      startFlow(flow, { now: NOW, vars: { rows: Array(32).fill("row") } }).state.active,
    ).toHaveLength(32);
  });
  test("returning directly to the parent restarts the inner collection", () => {
    const flow = def({
      ...outer,
      nodes: { ...outer.nodes, next: { kind: "gate", loop: { for_each: "rows" } } },
      edges: [
        ...outer.edges.slice(0, -1),
        edge("work", "outer", "failed"),
        edge("work", "next", "ok"),
      ],
    });
    const first = startFlow(flow, { now: NOW, vars: { rows: ["a", "b"] } });
    const second = advanceFlow(
      flow,
      first.state,
      { nodeId: "work", attempt: 1, outcome: "failed" },
      { now: NOW },
    );
    expect(second.state.vars).toMatchObject({ outer_index: 1, next_index: 0, next_item: "a" });
  });
  test("an inner collector cannot replace its parent's source", () => {
    const flow = def({
      ...outer,
      nodes: { ...outer.nodes, outer: { kind: "gate", loop: { for_each: "results" } } },
    });
    const result = startFlow(flow, { now: NOW, vars: { rows: [1], results: ["a", "b"] } });
    expect(result.state.halt_reason).toBe("protected_loop_input:results");
    expect(result.state.vars.results).toEqual(["a", "b"]);
  });

  test("empty collections publish an empty result and invalid windows fail validation", () => {
    const step = startFlow(def(source), { now: NOW, vars: { rows: [], results: ["stale"] } });
    expect(step.state.status).toBe("completed");
    expect(step.state.vars.results).toEqual([]);
    for (const options of [
      { max_parallel: 0 },
      { max_parallel: 33 },
      { max_retries: 21 },
      { collect: "rows" },
      { collect: "next_item" },
    ]) {
      expect(
        parseFlowDefinition({
          ...source,
          nodes: {
            ...source.nodes,
            next: { kind: "gate", loop: { for_each: "rows", ...options } },
          },
        }).ok,
      ).toBe(false);
    }
    expect(
      parseFlowDefinition({
        ...source,
        nodes: { ...source.nodes, work: { kind: "command", command: "true" } },
      }).ok,
    ).toBe(false);
  });
  test("the flow cap limits the window and a timeout consumes one retry", () => {
    const flow = def({ ...source, limits: { max_parallel: 1 } });
    const first = startFlow(flow, { now: NOW, vars: { rows: ["a", "b"] } });
    expect(first.state.active).toHaveLength(1);
    const retry = advanceFlow(
      flow,
      first.state,
      { nodeId: "work", attempt: 1, outcome: "timeout" },
      { now: NOW },
    );
    expect(retry.state.active).toEqual([
      { nodeId: "work", attempt: 2, item: { gate: "next", index: 0, retry: 1 } },
    ]);
  });
});
