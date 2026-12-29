import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { ChannelService } from "@orcai/channels";
import { ChannelConnectionSchema } from "@orcai/core/channels";
import type { FactoryRun } from "@orcai/core/factory";
import { ChannelStore } from "@orcai/db/channels";
import { getSqlite } from "@orcai/db/client";
import { drainFactory } from "@orcai/runner/factory-dispatch";
import { reconcileFactoryEffect } from "@orcai/runner/factory-effects";
import { startFlowSupervisor } from "@orcai/runner/flow-supervisor";
import { startScheduler, stopScheduler } from "@orcai/runner/scheduler";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const project_id = "p-job";
let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  app = setupTestApp();
  getSqlite().exec(
    "INSERT INTO projects(id,name) VALUES('p-job','factory-job-test'),('p-other','factory-job-other')",
  );
});
afterAll(() => {
  stopScheduler();
  teardownTestApp();
});

async function post(path: string, body: unknown) {
  const res = await req(app, "POST", path, body);
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
  return res.json();
}
async function job(name: string, options: Record<string, unknown>) {
  return (
    await post("/jobs", { project_id, name, enabled: true, trigger_type: "manual", ...options })
  ).id as string;
}
async function save(definition: unknown) {
  const draft = await post("/factory/drafts", { project_id, definition });
  expect(draft.errors).toEqual([]);
  return (await post(`/factory/drafts/${draft.id}/save`, {})).id as string;
}
async function finish(id: string, channel?: ChannelService) {
  const stop = startFlowSupervisor(channel);
  try {
    for (let i = 0; i < 200; i++) {
      const run = await (await req(app, "GET", `/factory/runs/${id}`)).json<FactoryRun>();
      if (run.status !== "running") return run;
      await Bun.sleep(50);
    }
  } finally {
    stop();
  }
  throw new Error(`Run did not finish: ${id}`);
}
const passed = { outcome: "passed" };

function fixtureChannel(id: string, uncertain = false) {
  const store = new ChannelStore(getSqlite());
  store.saveConnection(
    ChannelConnectionSchema.parse({
      id,
      name: "Demo",
      provider: "telegram",
      enabled: true,
      targets: [{ id: "report", name: "Daily", chat_id: "123", project_ids: [project_id] }],
    }),
  );
  const sent: Record<string, unknown>[] = [];
  const channel = new ChannelService(store, () => ({
    identity: async () => ({ id: "bot", name: "test" }),
    send: async (body) => {
      sent.push(body);
      if (uncertain) throw new Error("Provider did not confirm delivery");
      return String(sent.length);
    },
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  }));
  return { channel, sent };
}
test("scheduled report: cron starts two script Jobs, then a single channel delivery", async () => {
  const { channel, sent } = fixtureChannel("demo");
  const collect = await job("collect", {
    command: `bun -e 'process.stdout.write(JSON.stringify([21,42]))'`,
  });
  const render = await job("render", {
    command: `bun -e 'const {rows}=JSON.parse(await Bun.stdin.text());process.stdout.write("Total "+JSON.parse(rows).reduce((a,b)=>a+b,0))'`,
  });
  const flow_id = await save({
    name: "daily-report",
    entry: "collect",
    nodes: {
      collect: { kind: "job", job_id: collect },
      render: { kind: "job", job_id: render, inputs: { rows: { var: "collect_output" } } },
      send: { kind: "notify", channel: "demo/report", message: "Daily {{render_output}}" },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "collect", to: "render", when: passed },
      { from: "render", to: "send", when: passed },
      { from: "send", to: "done", when: passed },
    ],
  });
  const fire = new Date(Date.now() + 2500);
  const cron_expr = [fire.getSeconds(), fire.getMinutes(), fire.getHours(), "* * *"].join(" ");
  const daily = await job("daily", {
    trigger_type: "cron",
    cron_expr,
    action: { type: "flow", flow_id },
  });
  let id = "";
  try {
    await startScheduler();
    for (let i = 0; i < 240; i++) {
      const launch = getSqlite()
        .query<{ stdout: string }, [string]>(
          "SELECT stdout FROM job_runs WHERE job_id=? AND trigger_by='cron' AND status='success'",
        )
        .get(daily);
      if (launch) {
        id = JSON.parse(launch.stdout).flow_run_id;
        break;
      }
      await Bun.sleep(25);
    }
  } finally {
    stopScheduler();
  }
  expect(id).toBeTruthy();
  // Simulate interruption after channel acceptance but before the dispatcher
  // records completion. The next sweep must use the durable receipt.
  getSqlite().exec(`
    CREATE TEMP TABLE interrupted(step_id TEXT);
    CREATE TEMP TRIGGER lose_result BEFORE UPDATE OF result ON factory_effects
      WHEN NEW.connection='demo' AND NEW.result IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM interrupted WHERE step_id=NEW.step_id)
      BEGIN SELECT RAISE(ABORT,'simulated interruption'); END;
    CREATE TEMP TRIGGER track_interruption AFTER UPDATE OF status ON factory_steps
      WHEN NEW.status='uncertain'
      BEGIN INSERT INTO interrupted VALUES (NEW.id); END;
  `);
  const run = await finish(id, channel);
  expect(run.task_id).toBeNull();
  expect(getSqlite().query("SELECT step_id FROM interrupted").all()).toEqual([
    { step_id: run.steps[2]?.id },
  ]);
  expect(run.steps.map((s) => [s.node_id, s.outcome, s.reason])).toEqual([
    ["collect", "passed", null],
    ["render", "passed", null],
    ["send", "passed", null],
    ["done", null, null],
  ]);
  expect(run.status).toBe("completed");
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent)).toContain("Daily Total 63");
  for (const step of run.steps.filter((s) => s.node_id !== "done")) {
    getSqlite().query("UPDATE factory_effects SET result=NULL WHERE step_id=?").run(step.id);
    const result = await reconcileFactoryEffect(step.id);
    expect(result?.outcome).toBe("passed");
    expect(result?.evidence).toEqual(step.evidence);
  }
  expect(sent).toHaveLength(1);
  console.info("Scheduled report", {
    flow_id,
    run_id: id,
    steps: run.steps.map((s) => [s.node_id, ...s.evidence]),
    status: run.status,
    report: "Daily Total 63",
    fixture_deliveries: sent.length,
  });
}, 20000);

test("an ambiguous send pauses for reconciliation through repeated sweeps", async () => {
  const { channel, sent } = fixtureChannel("ambiguous", true);
  const flow_id = await save({
    name: "ambiguous",
    entry: "send",
    nodes: {
      send: { kind: "notify", channel: "ambiguous/report", message: "Report" },
      done: { kind: "terminal" },
    },
    edges: [{ from: "send", to: "done", when: passed }],
  });
  const { id } = await post("/factory/runs", { project_id, flow_id, key: "uncertain" });
  for (let i = 0; i < 16; i++) await drainFactory({ channel });
  const run = await (await req(app, "GET", `/factory/runs/${id}`)).json<FactoryRun>();
  expect(run.steps[0]?.status).toBe("uncertain");
  expect(run.steps[0]?.evidence[0]).toMatch(/^channel:/);
  expect(run.steps[0]?.reason).toContain("unknown");
  expect(sent).toHaveLength(1);
  await post(`/factory/runs/${id}/cancel`, {});
});

test("a frozen script only consumes untrusted input via stdin, and later edits cannot replace it", async () => {
  const command = `bun -e 'process.stdout.write(JSON.parse(await Bun.stdin.text()).value)'`;
  const job_id = await job("literal", { command });
  const definition = {
    name: "literal",
    entry: "echo",
    nodes: {
      echo: { kind: "job", job_id, inputs: { value: { var: "data" } } },
      done: { kind: "terminal" },
    },
    edges: [{ from: "echo", to: "done", when: passed }],
  };
  const wrong = await post("/factory/drafts", { project_id: "p-other", definition });
  expect(wrong.errors.length).toBeGreaterThan(0);
  const flow_id = await save(definition);
  const input = { data: "$(echo input) && echo literal" };
  const { id } = await post("/factory/runs", { project_id, flow_id, input, key: "literal" });
  expect((await finish(id)).status).toBe("completed");
  expect(getSqlite().query("SELECT stdout FROM job_runs WHERE job_id=?").all(job_id)).toEqual([
    { stdout: input.data },
  ]);
  const changed = await post("/factory/runs", { project_id, flow_id, input, key: "edited" });
  const res = await req(app, "PATCH", `/jobs/${job_id}`, { command: "echo changed" });
  expect(res.ok).toBe(true);
  for (let i = 0; i < 8; i++) await drainFactory();
  const latest = await (await req(app, "GET", `/factory/runs/${changed.id}`)).json<FactoryRun>();
  expect(latest.steps[0]?.status).toBe("failed");
  expect(latest.steps[0]?.reason).toContain("reference changed");
  expect(getSqlite().query("SELECT stdout FROM job_runs WHERE job_id=?").all(job_id)).toHaveLength(
    1,
  );
}, 15000);

type Hook = { secret: string; token: string };
async function deliver(hook: Hook, key: string, payload: unknown, event = "deploy") {
  const body = JSON.stringify(payload);
  const mac = createHmac("sha256", hook.secret).update(body).digest("hex");
  return app.request(`/webhooks/${hook.token}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orc-delivery": key,
      "x-orc-event": event,
      "x-orc-signature-256": `sha256=${mac}`,
    },
    body,
  });
}

test("signed delivery matches only a correlated run and commits once across retries", async () => {
  const flow_id = await save({
    name: "deploy",
    entry: "deploy",
    nodes: { deploy: { kind: "event", event: "deployed" }, done: { kind: "terminal" } },
    edges: [{ from: "deploy", to: "done", when: { outcome: "received" } }],
  });
  const action = { type: "flow", flow_id, correlation: "deployment.id" };
  async function hook(name: string, target: typeof action & { event?: string }) {
    const job_id = await job(name, { trigger_type: "webhook", action: target });
    return (await post("/webhooks", {
      name,
      provider: "generic",
      job_id,
      events: ["deploy"],
      actions: ["start"],
    })) as Hook;
  }
  const start = await hook("deploy-start", action);
  const signal = await hook("deploy-signal", { ...action, event: "deployed" });
  const payload = { action: "start", deployment: { id: 123 } };
  expect((await deliver({ ...start, secret: "invalid" }, "1", payload)).status).toBe(401);
  expect((await deliver(start, "", payload)).status).toBe(400);
  expect(await (await deliver(start, "ignore", payload, "other")).json()).toMatchObject({
    accepted: false,
  });
  expect((await deliver(start, "1", { action: "start" })).status).toBe(400);
  const responses = await Promise.all(
    Array.from({ length: 32 }, () => deliver(start, "1", payload)),
  );
  expect(responses.filter((r) => r.status === 409)).toHaveLength(31);
  const accepted = responses.find((r) => r.status === 202);
  if (!accepted) throw new Error("No accepted delivery");
  const { run_id } = (await accepted.json()) as { run_id: string };
  const launch = getSqlite()
    .query<{ stdout: string }, [string]>(
      "SELECT stdout FROM job_runs WHERE id=? AND status='success'",
    )
    .get(run_id);
  const id = JSON.parse(launch?.stdout ?? "{}").flow_run_id;
  expect(id).toBeTruthy();
  const unmatched = await deliver(signal, "2", { action: "start", deployment: { id: 456 } });
  expect(unmatched.status).toBe(202);
  const unmatchedRun = (await unmatched.json()) as { run_id: string };
  const output = getSqlite()
    .query<{ stdout: string }, [string]>("SELECT stdout FROM job_runs WHERE id=?")
    .get(unmatchedRun.run_id);
  expect(JSON.parse(output?.stdout ?? "{}")).toEqual({ flow_id, accepted: false });
  await drainFactory();
  expect((await (await req(app, "GET", `/factory/runs/${id}`)).json()).status).toBe("running");
  expect((await deliver(signal, "3", payload)).status).toBe(202);
  expect((await deliver(signal, "3", payload)).status).toBe(409);
  expect((await finish(id)).status).toBe("completed");
  expect(
    getSqlite().query("SELECT id FROM factory_runs WHERE flow_id=?").all(flow_id),
  ).toHaveLength(1);
  expect(
    (
      await req(app, "POST", "/jobs", {
        name: "elsewhere",
        project_id: "p-other",
        trigger_type: "webhook",
        action,
      })
    ).status,
  ).toBe(400);
}, 15000);

test("loop retries the same item after a Job failure and halts on exhausted visits", async () => {
  const list = await job("list-items", {
    command: `bun -e 'console.log(JSON.stringify(["a","b"]))'`,
  });
  const processRow = await job("process-row", {
    command: `bun -e 'const {item,index,previous,fail}=JSON.parse(await Bun.stdin.text()); if (fail || previous===0 || ["a","b"][index]!==item) process.exit(1); console.log(index,item)'`,
  });
  const flow_id = await save({
    name: "loop-jobs",
    entry: "list",
    nodes: {
      list: { kind: "job", job_id: list },
      next: { kind: "gate", loop: { for_each: "list_output" } },
      work: {
        kind: "job",
        job_id: processRow,
        max_visits: 4,
        inputs: {
          fail: { var: "fail" },
          previous: { var: "work_exit" },
          item: { var: "next_item" },
          index: { var: "next_index" },
        },
      },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "list", to: "next", when: passed },
      { from: "next", to: "work", when: { outcome: "body" } },
      { from: "next", to: "done", when: { outcome: "done" } },
      { from: "work", to: "next", when: passed },
      { from: "work", to: "work", when: { outcome: "failed" } },
    ],
  });
  const { id } = await post("/factory/runs", {
    project_id,
    flow_id,
    key: "loop-jobs",
    input: { fail: false, work_exit: 0 },
  });
  const run = await finish(id);
  expect(run.reason).toBeNull();
  expect(run.status).toBe("completed");
  expect(
    run.steps
      .filter((s) => s.node_id === "next")
      .sort((a, b) => a.attempt - b.attempt)
      .map((s) => s.outcome),
  ).toEqual(["body", "body", "done"]);
  const attempts = (run: FactoryRun) =>
    run.steps
      .filter((s) => s.node_id === "work")
      .sort((a, b) => a.attempt - b.attempt)
      .map((s) => s.outcome);
  expect(attempts(run)).toEqual(["failed", "passed", "failed", "passed"]);
  const failed = await post("/factory/runs", {
    project_id,
    flow_id,
    key: "always-fails",
    input: { fail: true, work_exit: 0 },
  });
  const halted = await finish(failed.id);
  expect(halted.status).toBe("halted");
  expect(halted.reason).toContain("max_visits:work");
  expect(attempts(halted)).toEqual(Array(4).fill("failed"));
  expect(halted.steps.filter((s) => s.node_id === "next")).toHaveLength(1);
}, 15000);

test("collection Jobs receive isolated stdin, retry by index and publish only complete batches", async () => {
  const job_id = await job("batch-item", {
    command: `bun -e 'const {index,item,retry,fail}=JSON.parse(await Bun.stdin.text()); if(item!==["a","b","c"][index]||index===1&&(fail||retry===0))process.exit(1); console.log(item,retry)'`,
  });
  const flow_id = await save({
    name: "batch-items",
    entry: "next",
    nodes: {
      next: { kind: "gate", loop: { for_each: "rows", max_parallel: 2, max_retries: 1 } },
      work: {
        kind: "job",
        job_id,
        inputs: {
          index: { var: "next_index" },
          item: { var: "next_item" },
          retry: { var: "next_retry" },
          fail: { var: "fail" },
        },
      },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "next", to: "work", when: { outcome: "body" } },
      { from: "work", to: "next", when: passed },
      { from: "next", to: "done", when: { outcome: "done" } },
    ],
  });
  for (const fail of [false, true]) {
    const { id } = await post("/factory/runs", {
      project_id,
      flow_id,
      key: `jobs-${fail}`,
      input: { rows: ["a", "b", "c"], fail },
    });
    const run = await finish(id);
    const state = JSON.parse(
      getSqlite()
        .query<{ state: string }, [string]>("SELECT state FROM factory_runs WHERE id=?")
        .get(id)?.state ?? "{}",
    );
    if (fail) {
      expect(run.status).toBe("halted");
      expect(run.reason).toContain("item_failed:next:1:failed");
      expect(state.vars.next_results).toBeUndefined();
    } else {
      expect(run.status).toBe("completed");
      expect(run.steps.filter((s) => s.node_id === "work")).toHaveLength(4);
      expect(
        state.vars.next_results.map((r: { vars: { work_output: string } }) =>
          r.vars.work_output.trim(),
        ),
      ).toEqual(["a 0", "b 1", "c 0"]);
    }
  }
}, 15000);
