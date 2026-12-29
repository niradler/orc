import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { resetConfig } from "@orcai/core/config";
import type { FactoryRun } from "@orcai/core/factory";
import { closeDb, getSqlite } from "@orcai/db/client";
import { drainFactory } from "@orcai/runner/factory-dispatch";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
const project_id = "bench";
const done = { kind: "terminal" };
const timer = { kind: "timer", delay_secs: 10 };
const edge = (from: string, to: string, outcome: string) => ({ from, to, when: { outcome } });
const wait = {
  name: "wait",
  entry: "cool",
  nodes: { cool: timer, done },
  edges: [edge("cool", "done", "elapsed")],
};
beforeAll(() => {
  app = setupTestApp();
  closeDb();
  process.env.ORC_DB_PATH = join(process.env.ORC_HOME ?? "", "restart.db");
  resetConfig();
  getSqlite()
    .query("INSERT INTO projects(id,name,scope) VALUES(?,?,?),('copy','duplicate',null)")
    .run(project_id, "benchmark", process.env.ORC_HOME ?? "");
});
afterAll(teardownTestApp);
async function post(path: string, body: unknown = {}) {
  const response = await req(app, "POST", `/factory/${path}`, body);
  if (!response.ok) throw Error(`${path} ${response.status} ${await response.text()}`);
  return response.json();
}
async function save(definition: unknown, extra = {}) {
  const draft = await post("drafts", { project_id, definition, ...extra });
  expect(draft.errors).toEqual([]);
  return (await post(`drafts/${draft.id}/save`)).id as string;
}
async function view(id: string) {
  return (await req(app, "GET", `/factory/runs/${id}`)).json<FactoryRun>();
}
async function until(id: string, node: string) {
  for (let i = 0; i < 300; i++) {
    await drainFactory();
    const row = await view(id);
    if (row.steps.some((s) => s.node_id === node) || row.status !== "running") return row;
    await Bun.sleep(15);
  }
  throw Error(`Timeout ${node}`);
}

test("review, simulate, save once, edit conflict, independent project copy and frozen nested references", async () => {
  const draft = await post("drafts", { project_id, definition: wait });
  const sim = await post(`drafts/${draft.id}/simulate`, { outcomes: { cool: ["elapsed"] } });
  expect(sim.path).toEqual(["cool", "done"]);
  expect((await req(app, "GET", "/factory/flows")).status).toBe(200);
  const saved = await post(`drafts/${draft.id}/save`);
  expect(await post(`drafts/${draft.id}/save`)).toEqual(saved);
  const flow_id = saved.id;
  const parent = {
    name: "outer",
    entry: "sub",
    nodes: { sub: { kind: "subflow", flow_id }, done },
    edges: [edge("sub", "done", "passed")],
  };
  const outer = await save(parent);
  const pending = await post("drafts", { project_id, definition: { ...parent, name: "pending" } });
  const run = await post("runs", { project_id, flow_id: outer, key: "freeze" });
  const copy = await save({ name: "copy" }, { project_id: "copy", copy_from: flow_id });
  const change = {
    project_id,
    definition: { ...wait, nodes: { cool: { ...timer, delay_secs: 400 }, done } },
    flow_id,
    revision: 1,
  };
  const stale = await post("drafts", change);
  await save(change.definition, change);
  expect((await req(app, "POST", `/factory/drafts/${stale.id}/save`, {})).status).toBe(409);
  expect((await req(app, "POST", `/factory/drafts/${pending.id}/save`, {})).ok).toBe(false);
  expect(
    (await (await req(app, "GET", `/factory/flows/${copy}`)).json()).definition.nodes.cool
      .delay_secs,
  ).toBe(10);
  await drainFactory();
  closeDb();
  await drainFactory({ now: run.started_at + 12 });
  await drainFactory({ now: run.started_at + 13 });
  expect((await view(run.id)).status).toBe("completed");
});
test("created task, parallel timers, join and child approval survive restart without spending human wait time", async () => {
  const flow_id = await save({
    name: "approval",
    entry: "decision",
    nodes: { decision: { kind: "human", prompt: "Approve delivery?" }, done },
    edges: [edge("decision", "done", "approve")],
  });
  const parent = await save({
    name: "fan",
    entry: "create",
    nodes: {
      create: { kind: "task", title: "Inspect candidate", routing: "all" },
      a: timer,
      b: timer,
      review: { kind: "subflow", flow_id, join: { mode: "all", from: ["a", "b"] } },
      done,
    },
    edges: [
      edge("create", "a", "created"),
      edge("create", "b", "created"),
      edge("a", "review", "elapsed"),
      edge("b", "review", "elapsed"),
      edge("review", "done", "passed"),
    ],
  });
  const run = await post("runs", {
    project_id,
    flow_id: parent,
    key: "fan",
    budget: { seconds: 40 },
  });
  await drainFactory();
  const fan = await view(run.id);
  expect(fan.task_ids).toHaveLength(1);
  expect(fan.steps.filter((s) => s.status === "waiting").map((s) => s.node_id)).toEqual(["a", "b"]);
  const now = run.started_at + 12;
  await drainFactory({ now });
  const child = (await view(run.id)).steps.at(-1)?.child_id;
  if (!child) throw Error("Missing child");
  closeDb();
  await drainFactory({ now: now + 1000 });
  const decision = (await view(child)).steps[0];
  expect(decision?.status).toBe("waiting");
  const answer = { step_id: decision?.id, outcome: "approve" };
  await post(`runs/${child}/answer`, answer);
  expect((await req(app, "POST", `/factory/runs/${child}/answer`, answer)).status).toBe(409);
  await drainFactory();
  expect((await view(run.id)).status).toBe("completed");
  expect(getSqlite().query("SELECT status FROM tasks WHERE id=?").get(fan.task_id)).toEqual({
    status: "todo",
  });
});

test("one sweep respects different budgets on the same saved flow revision", async () => {
  const flow_id = await save({ ...wait, name: "mixed-budgets" });
  const runs: FactoryRun[] = [];
  for (const [key, seconds] of [
    ["first", 30],
    ["second", 30],
    ["short", 5],
    ["last", 30],
  ] as const) {
    runs.push(await post("runs", { project_id, flow_id, key, budget: { seconds } }));
  }
  const now = Math.max(...runs.map((run) => run.started_at));
  await drainFactory({ now: now + 6 });
  const states = () => Promise.all(runs.map(async (run) => (await view(run.id)).status));
  expect(await states()).toEqual(["running", "running", "halted", "running"]);
  closeDb();
  await drainFactory({ now: now + 11 });
  expect(await states()).toEqual(["completed", "completed", "halted", "completed"]);
});

test("both supervisor and graph halts apply the configured task status in the same checkpoint", async () => {
  for (const timeout of [true, false]) {
    const flow_id = await save({
      name: timeout ? "time-rail" : "execution-rail",
      entry: "create",
      limits: {
        halt_task_status: timeout ? "paused" : "blocked",
        max_node_executions: timeout ? 5 : 1,
      },
      nodes: {
        create: { kind: "task", title: "A managed task", task_status: "doing" },
        cool: timer,
        done,
      },
      edges: [edge("create", "cool", "created"), edge("cool", "done", "elapsed")],
    });
    const run = await post("runs", { project_id, flow_id, key: "rail", budget: { seconds: 5 } });
    await drainFactory();
    await drainFactory({ now: run.started_at + 6 });
    closeDb();
    const current = await view(run.id);
    expect(current.status).toBe("halted");
    expect(current.reason).toBe(timeout ? "execution_timeout" : "max_node_executions");
    expect(getSqlite().query("SELECT status FROM tasks WHERE id=?").get(current.task_id)).toEqual({
      status: timeout ? "paused" : "blocked",
    });
  }
});

test("separate Bun processes cannot claim the same command twice", async () => {
  const flow_id = await save({
    name: "race",
    entry: "record",
    nodes: { record: { kind: "command", command: "echo once >> effect.txt" }, done },
    edges: [edge("record", "done", "passed")],
  });
  const run = await post("runs", { project_id, key: "race", flow_id });
  const script = `import {drainFactory} from "@orcai/runner/factory-dispatch";
 import {getSqlite} from "@orcai/db/client";
 const db=getSqlite();if(!db.query("SELECT 1 FROM factory_runs WHERE id=?").get(process.argv.at(-1)))throw Error("Wrong database");
 await drainFactory();
 for(let i=0;i<120&&db.query("SELECT 1 FROM factory_steps WHERE status='running'").get();i++)await Bun.sleep(25);`;
  await Promise.all(
    Array.from({ length: 3 }, () =>
      promisify(execFile)(process.execPath, ["-e", script, run.id], {
        cwd: join(import.meta.dir, "../.."),
        windowsHide: true,
        timeout: 15000,
      }),
    ),
  );
  expect((await view(run.id)).status).toBe("completed");
  expect((await Bun.file(join(process.env.ORC_HOME ?? "", "effect.txt")).text()).trim()).toBe(
    "once",
  );
}, 20000);

test("performance recovery after restart, regression and insufficient samples", async () => {
  for (const [name, value, expected] of [
    ["fast", 65, "recovered"],
    ["slow", 126, "investigate"],
    ["unknown", null, "insufficient"],
  ] as const) {
    const measure = (value: number | null) => ({
      kind: "command",
      command: `echo p95=${value ?? "unknown"}`,
      metric_pattern: "p95=([0-9]+)",
    });
    const definition = {
      name,
      entry: "baseline",
      nodes: {
        baseline: measure(100),
        candidate: measure(75),
        deployment: { kind: "event", event: "deployed", timeout_secs: 300 },
        sample: measure(value),
        recovered: done,
        investigate: done,
        insufficient: done,
      },
      edges: [
        edge("baseline", "candidate", "passed"),
        edge("candidate", "deployment", "passed"),
        edge("deployment", "sample", "received"),
        {
          from: "sample",
          to: "recovered",
          when: { all: [{ outcome: "passed" }, { var: "sample_metric", lte: { var: "target" } }] },
        },
        { from: "sample", to: "investigate", when: { var: "sample_metric", exists: true } },
        { from: "sample", to: "insufficient" },
      ],
    };
    const flow_id = await save(definition);
    const run = await post("runs", {
      project_id,
      flow_id,
      key: name,
      input: { correlation: name, target: 80 },
    });
    const parked = await until(run.id, "deployment");
    expect(parked.steps.at(-1)?.status).toBe("waiting");
    closeDb();
    const signal = { project_id, flow_id, event: "deployed", correlation: name, key: "delivery" };
    await post("events", { ...signal, correlation: "unrelated", key: "another" });
    expect(await drainFactory()).toBe(0);
    const replies = await Promise.all(Array.from({ length: 32 }, () => post("events", signal)));
    expect(replies.filter((r) => r.accepted)).toHaveLength(1);
    const result = await until(run.id, expected);
    expect(result.steps.at(-1)?.node_id).toBe(expected);
    expect(result.steps.filter((s) => s.node_id === "sample")).toHaveLength(1);
  }
}, 20000);

test("overlapping starts, persisted deadlines and bounded execution", async () => {
  const flow_id = await save({ ...wait, name: "stress" });
  const start = performance.now();
  const responses = await Promise.all(
    Array.from({ length: 512 }, (_, i) =>
      post("runs", {
        project_id,
        flow_id,
        key: String(i % 128),
        budget: { seconds: i % 2 ? 5 : 30 },
      }),
    ),
  );
  expect(new Set(responses.map((r) => r.id)).size).toBe(128);
  closeDb();
  const now = Math.max(...responses.map((r) => r.started_at)) + 12;
  await Promise.all([drainFactory({ now }), drainFactory({ now })]);
  const rows = getSqlite()
    .query(
      "SELECT status,count(*) n FROM factory_runs WHERE flow_id=? GROUP BY status ORDER BY status",
    )
    .all(flow_id);
  expect(rows).toEqual([
    { status: "completed", n: 64 },
    { status: "halted", n: 64 },
  ]);
  console.info("512 starts / 128 runs / two drains in ms", Math.round(performance.now() - start));
}, 30000);
test("orphaned command requires evidence unless receipt committed before interruption", async () => {
  const flow_id = await save({
    name: "receipt",
    entry: "publish",
    nodes: { publish: { kind: "command", command: "exit 1" }, done },
    edges: [edge("publish", "done", "passed")],
  });
  for (const receipt of [null, JSON.stringify({ outcome: "passed", summary: "Draft 42" })]) {
    const run = await post("runs", { project_id, flow_id, key: String(receipt) });
    const step_id = run.steps[0].id;
    getSqlite()
      .query("UPDATE factory_steps SET status='running',owner=NULL,receipt=? WHERE id=?")
      .run(receipt, step_id);
    closeDb();
    expect(await drainFactory()).toBe(0);
    if (!receipt) {
      expect((await view(run.id)).steps[0]?.status).toBe("uncertain");
      const answer = `runs/${run.id}/answer`;
      expect(
        (await req(app, "POST", `/factory/${answer}`, { step_id, outcome: "passed" })).ok,
      ).toBe(false);
      await post(answer, { step_id, outcome: "passed", summary: "Verified existing draft 42" });
    }
    expect((await view(run.id)).status).toBe("completed");
  }
});

test("a flow gate asks in plain words and names its flow", async () => {
  const flow_id = await save({
    name: "qa-review",
    entry: "qa",
    nodes: { qa: { kind: "human", prompt: "Approve the QA gate?" }, done },
    edges: [edge("qa", "done", "approve")],
  });
  const run = await post("runs", { project_id, flow_id, key: "qa-copy" });
  await until(run.id, "qa");
  const request = getSqlite()
    .query<{ id: string; payload: string }, [string]>(
      "SELECT id,payload FROM human_requests WHERE json_extract(payload,'$.origin.session_id')=?",
    )
    .get(run.id);
  const input = JSON.parse(request?.payload ?? "{}");
  expect(input.prompt).toBe("Approve the QA gate?");
  expect(
    getSqlite()
      .query("SELECT body FROM notifications WHERE type='human.request' AND source_id=?")
      .get(request?.id ?? ""),
  ).toEqual({ body: "Flow qa-review" });
});

test("collection subflows resume after restart without replaying a completed item", async () => {
  const flow_id = await save({
    name: "item-decision",
    entry: "ask",
    nodes: { ask: { kind: "human", prompt: "Accept?" }, done },
    edges: [edge("ask", "done", "approve")],
  });
  const parent = await save({
    name: "batch-decisions",
    entry: "next",
    nodes: {
      next: { kind: "gate", loop: { for_each: "rows", max_parallel: 2, collect: "results" } },
      sub: { kind: "subflow", flow_id },
      done,
    },
    edges: [
      edge("next", "sub", "body"),
      edge("next", "done", "done"),
      edge("sub", "next", "passed"),
    ],
  });
  const rows = ["first", "second", "third"];
  const run = await post("runs", {
    project_id,
    flow_id: parent,
    key: "batch-decisions",
    input: { rows },
  });
  const state = (id: string) =>
    JSON.parse(
      getSqlite()
        .query<{ state: string }, [string]>("SELECT state FROM factory_runs WHERE id=?")
        .get(id)?.state ?? "{}",
    );
  const children = async () =>
    (await view(run.id)).steps
      .filter((s) => s.node_id === "sub")
      .sort((a, b) => a.attempt - b.attempt)
      .map((s) => s.child_id);
  async function approve(index: number) {
    const id = (await children())[index];
    if (!id) throw Error("missing child");
    expect(state(id).vars.next_item).toBe(rows[index]);
    expect(state(id).vars.rows).toBeUndefined();
    await post(`runs/${id}/answer`, { step_id: (await view(id)).steps[0]?.id, outcome: "approve" });
    await drainFactory();
  }
  await drainFactory();
  expect(await children()).toHaveLength(2);
  await approve(1);
  const launched = await children();
  expect(launched).toHaveLength(3);
  expect(state(run.id).vars.results).toBeUndefined();
  closeDb();
  await drainFactory();
  expect(await children()).toEqual(launched);
  await approve(2);
  await approve(0);
  expect((await view(run.id)).status).toBe("completed");
  expect(await children()).toEqual(launched);
  expect(
    state(run.id).vars.results.map(
      (r: { vars: { sub_result: { next_item: string } } }) => r.vars.sub_result.next_item,
    ),
  ).toEqual(rows);
});

test("loop simulation estimates each invocation with no child runs or input echo", async () => {
  const before = getSqlite().query("SELECT COUNT(*) AS n FROM factory_runs").get();
  const draft = await post("drafts", {
    project_id,
    definition: {
      name: "sample-batch",
      entry: "round",
      limits: { max_parallel: 2, max_node_executions: 24 },
      nodes: {
        round: { kind: "gate", loop: { count: { var: "rounds" } } },
        next: { kind: "gate", loop: { for_each: "rows", max_parallel: 4, max_retries: 1 } },
        check: { kind: "agent", prompt: "Inspect one item", outcomes: ["ok", "failed"] },
        done,
      },
      edges: [
        edge("round", "next", "body"),
        edge("round", "done", "done"),
        edge("next", "check", "body"),
        edge("next", "round", "done"),
        { from: "check", to: "next" },
      ],
    },
  });
  expect(draft.errors).toEqual([]);
  const simulate = (rows: unknown, check: string[] = []) =>
    post(`drafts/${draft.id}/simulate`, { input: { rows, rounds: 2 }, outcomes: { check } });
  const trace = await simulate(["private-a", "private-b"], ["failed", "ok", "ok", "ok", "ok"]);
  expect(trace.status).toBe("completed");
  expect(trace.executions).toBe(14);
  expect(JSON.stringify(trace)).not.toContain("private-");
  expect(trace.loops).toEqual([
    { gate: "round", total: 2, base: null, retries: 0, remaining: 24, parallel: 1 },
    { gate: "next", total: 2, base: 5, retries: 2, remaining: 23, parallel: 2 },
    { gate: "next", total: 2, base: 5, retries: 2, remaining: 16, parallel: 2 },
  ]);
  const empty = await simulate([]);
  expect(empty.status).toBe("completed");
  expect(empty.executions).toBe(5);
  expect(empty.loops[1]).toMatchObject({ total: 0, base: 1, retries: 0 });
  const invalid = await simulate("not an array");
  expect(invalid.reason).toBe("invalid_loop_input:next");
  expect(invalid.loops).toHaveLength(1);
  expect(getSqlite().query("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual(before);
});
