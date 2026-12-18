import { afterAll, beforeAll, expect, test } from "bun:test";
import { resetConfig } from "@orcai/core/config";
import { createFlow, reloadFlows } from "@orcai/core/flow-service";
import { getSqlite } from "@orcai/db/client";
import { triggerTaskCheck } from "@orcai/runner/flow-pickup";
import { startFlowForTask } from "@orcai/runner/flow-runner";
import { startFlowSupervisor } from "@orcai/runner/flow-supervisor";
import { startScheduler, stopScheduler } from "@orcai/runner/scheduler";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const keys = [
  "HOME",
  "USERPROFILE",
  "ORC_AGENT_LOOP_ENABLED",
  "ORC_AGENT_LOOP_DEFAULT_FLOW",
  "ORC_AGENT_LOOP_REVIEW_FLOW",
];
const previous = keys.map((k) => process.env[k]);
let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  process.env.ORC_AGENT_LOOP_ENABLED = "true";
  process.env.ORC_AGENT_LOOP_REVIEW_FLOW = "fixture-review";
  process.env.ORC_AGENT_LOOP_DEFAULT_FLOW = "fixture-work";
  app = setupTestApp();
  if (!process.env.ORC_HOME) throw new Error("Expected isolated test home");
  process.env.HOME = process.env.ORC_HOME;
  process.env.USERPROFILE = process.env.ORC_HOME;
  for (const name of ["fixture-review", "fixture-work"]) {
    createFlow({
      name,
      entry: "end",
      nodes: { end: { kind: "terminal", task_status: "done" } },
      edges: [],
    });
  }
  getSqlite().exec(`
   INSERT INTO projects(id,name) VALUES('alpha','First'),('beta','Second');
   INSERT INTO jobs(id,name,command,trigger_type,cron_expr,enabled,run_count)
   VALUES('legacy','orc-task-loop','__internal:task-loop-cycle__','cron','0 4 * * *',0,9);
 `);
});
afterAll(() => {
  stopScheduler();
  keys.forEach((k, i) => {
    if (previous[i] === undefined) delete process.env[k];
    else process.env[k] = previous[i];
  });
  teardownTestApp();
  resetConfig();
  reloadFlows();
});

async function api(method: string, path: string, body: unknown = {}) {
  const result = await req(app, method, path, body);
  if (!result.ok) throw new Error(`${path} ${result.status} ${await result.text()}`);
  return result.json();
}
const system = "/jobs/legacy";
const inspect = () =>
  getSqlite()
    .query("SELECT name,command,enabled,cron_expr,run_count FROM jobs WHERE id='legacy'")
    .get();
async function waitUntil(condition: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await Bun.sleep(25);
  }
  throw new Error("Condition was not reached");
}

test("scheduler migrates disabled task pickup in place and lets project Jobs select saved flows", async () => {
  const db = getSqlite();
  await startScheduler();
  triggerTaskCheck();
  await Bun.sleep(650);
  stopScheduler();
  expect(inspect()).toEqual({
    name: "orc-flow-pickup",
    command: "__internal:flow-pickup__",
    enabled: 0,
    cron_expr: "0 4 * * *",
    run_count: 9,
  });
  expect((await req(app, "PATCH", system, { command: "echo replacement" })).status).toBe(400);
  const draft = await api("POST", "/factory/drafts", {
    project_id: "alpha",
    definition: {
      name: "work",
      entry: "wait",
      nodes: {
        wait: { kind: "timer", delay_secs: 1 },
        done: { kind: "terminal", task_status: "done" },
      },
      edges: [{ from: "wait", to: "done", when: { outcome: "elapsed" } }],
    },
  });
  expect(draft.errors).toEqual([]);
  const flow = await api("POST", `/factory/drafts/${draft.id}/save`);
  const assignment = {
    project_id: "alpha",
    trigger_type: "task",
    action: { type: "flow", flow_id: flow.id },
    enabled: false,
  };
  const assigned = await api("POST", "/jobs", { ...assignment, name: "pickup" });
  expect((await req(app, "POST", "/jobs", { ...assignment, name: "overlap" })).status).toBe(400);
  expect((await req(app, "POST", `/jobs/${assigned.id}/trigger`)).status).toBe(400);
  expect(
    (
      await req(app, "POST", "/jobs", {
        name: "bad",
        project_id: "beta",
        trigger_type: "task",
        command: "echo bad",
      })
    ).status,
  ).toBe(400);
  db.exec(`INSERT INTO tasks(id,title,project_id,status,auto_start,tags) VALUES
 ('picked','Work','alpha','todo',1,'["agent"]'),
 ('optout','Manual','alpha','todo',0,'["agent"]'),
 ('standby','No automation','alpha','todo',1,'[]'),
 ('blocked','Blocked by human','alpha','todo',1,'["agent"]'),
 ('reviewed','Human review request','alpha','review',1,'[]'),
 ('original','Existing pipeline','beta','changes_requested',1,'["agent"]');
 INSERT INTO task_links(id,from_task_id,to_task_id,link_type) VALUES('link','standby','blocked','blocks');`);
  await api("PATCH", system, { enabled: true });
  const summary = await api("POST", `${system}/trigger?sync=true`);
  expect(summary.status).toBe("success");
  expect(db.query("SELECT flow_name,task_id FROM flow_runs ORDER BY task_id").all()).toEqual([
    { flow_name: "fixture-work", task_id: "original" },
    { flow_name: "fixture-review", task_id: "reviewed" },
  ]);
  expect(db.query("SELECT id FROM factory_runs").all()).toEqual([]);
  await api("PATCH", `/jobs/${assigned.id}`, { enabled: true });
  await startScheduler();
  triggerTaskCheck();
  await waitUntil(() =>
    Boolean(db.query("SELECT 1 FROM factory_runs WHERE task_id='picked'").get()),
  );
  stopScheduler();
  expect(db.query("SELECT task_id,status FROM factory_runs").all()).toEqual([
    { task_id: "picked", status: "running" },
  ]);
  const state = db.query("SELECT task_id,status FROM job_runs WHERE job_id=?").all(assigned.id);
  expect(state).toEqual([{ task_id: "picked", status: "success" }]);
  await api("POST", `${system}/trigger?sync=true`);
  expect(db.query("SELECT id FROM factory_runs").all()).toHaveLength(1);
  await api("PATCH", system, { enabled: false });
  await startScheduler();
  const stop = startFlowSupervisor();
  try {
    await waitUntil(() =>
      Boolean(
        db.query("SELECT 1 FROM factory_runs WHERE task_id='picked' AND status='completed'").get(),
      ),
    );
    expect(db.query("SELECT status FROM tasks WHERE id='picked'").get()).toEqual({
      status: "done",
    });
    expect(inspect()).toMatchObject({ enabled: 0, cron_expr: "0 4 * * *" });
  } finally {
    stop();
    stopScheduler();
  }
}, 15000);

test("supervisor recovers orphaned sessions and drains already queued task commands with automatic pickup off", async () => {
  process.env.ORC_AGENT_LOOP_ENABLED = "false";
  resetConfig();
  const db = getSqlite();
  const flow = {
    name: "queued",
    entry: "check",
    nodes: {
      check: { kind: "command", command: "exit 0" },
      done: { kind: "terminal", task_status: "done" },
    },
    edges: [{ from: "check", to: "done", when: { outcome: "passed" } }],
  };
  db.query(
    "INSERT INTO tasks(id,title,auto_start,required_review,flow_override) VALUES('queued','Manual command',0,0,?)",
  ).run(JSON.stringify(flow));
  db.exec(
    "INSERT INTO gateway_sessions(id,chat_id,backend,mode,cwd,status,role) VALUES('orphan','__task-loop__','fixture','task','.','running','worker')",
  );
  expect((await startFlowForTask("queued")).ok).toBe(true);
  expect(db.query("SELECT status FROM flow_node_runs WHERE task_id='queued'").get()).toEqual({
    status: "pending",
  });
  const stop = startFlowSupervisor();
  try {
    await waitUntil(() =>
      Boolean(db.query("SELECT 1 FROM tasks WHERE id='queued' AND status='done'").get()),
    );
    expect(db.query("SELECT status FROM gateway_sessions WHERE id='orphan'").get()).toEqual({
      status: "error",
    });
  } finally {
    stop();
  }
}, 10000);
