import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resetConfig } from "@orcai/core/config";
import { closeDb, getDb, getSqlite } from "@orcai/db/client";
import { tasks } from "@orcai/db/schema";
import { updateTaskStatus } from "@orcai/task-service";
import {
  cancelFlowRun,
  drainPendingNodes,
  finishNodeRun,
  getFlowRunView,
  getLatestFlowRunForTask,
  recoverOrphanedFlowSessions,
  reportNodeOutcome,
  resumeHumanNode,
  startFlowForTask,
} from "../flow-runner.js";

const root = mkdtempSync(join(tmpdir(), "orc-flow-durability-"));
const dbPath = join(root, "trial.db");
const originalSshHost = process.env.ORC_SSH_HOST;
const originalPath = process.env.ORC_DB_PATH;

beforeAll(() => {
  process.env.ORC_SSH_HOST = "";
  process.env.ORC_DB_PATH = dbPath;
  resetConfig();
  expect(getSqlite().filename).toBe(dbPath);
});

afterAll(async () => {
  closeDb();
  if (originalSshHost === undefined) delete process.env.ORC_SSH_HOST;
  else process.env.ORC_SSH_HOST = originalSshHost;
  if (originalPath === undefined) delete process.env.ORC_DB_PATH;
  else process.env.ORC_DB_PATH = originalPath;
  resetConfig();
  // On Windows the DB watcher can hold the directory briefly after close.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 50) throw error;
      Bun.gc(true);
      await Bun.sleep(100);
    }
  }
}, 10000);

async function makeTask(id: string, entry: Record<string, unknown>) {
  await getDb()
    .insert(tasks)
    .values({
      id,
      title: id,
      status: "todo",
      author: "human",
      agent_backend: "durability-stub",
      required_review: false,
      created_at: new Date(),
      updated_at: new Date(),
      flow_override: {
        name: "durability",
        entry: "work",
        nodes: { work: entry, done: { kind: "terminal", task_status: "done" } },
        edges: [{ from: "work", to: "done", when: { outcome: "passed" } }],
      },
    });
}

async function runChild(source: string) {
  return promisify(execFile)(
    process.execPath,
    [
      "-e",
      `
    import { getSqlite } from "@orcai/db/client";
    const db = getSqlite();
    if (db.filename !== process.env.ORC_DB_PATH) throw Error("wrong DB");
    ${source}
  `,
    ],
    {
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, ORC_DB_PATH: dbPath, ORC_SSH_HOST: "", ORC_HOME: root },
      windowsHide: true,
      timeout: 15000,
    },
  );
}

function task(id: string) {
  return getSqlite().query("SELECT status, claimed_by FROM tasks WHERE id = ?").get(id);
}

function failCheckpoint(id: string) {
  getSqlite().exec(`CREATE TEMP TRIGGER fail_${id} BEFORE UPDATE OF active ON flow_runs
    WHEN NEW.task_id = '${id}' BEGIN SELECT RAISE(ABORT, 'checkpoint failure'); END`);
}

test("failed first checkpoint leaves no claim, node, or human request", async () => {
  await makeTask("first", { kind: "human", task_status: "review" });
  failCheckpoint("first");
  await expect(startFlowForTask("first")).rejects.toThrow("checkpoint failure");
  expect(task("first")).toEqual({ status: "todo", claimed_by: null });
  expect(getLatestFlowRunForTask("first")).toBeNull();
  expect(getSqlite().query("SELECT 1 FROM comments WHERE resource_id = 'first'").get()).toBeNull();
});

test("failed transition keeps the original human gate answerable", async () => {
  await makeTask("advance", { kind: "human", task_status: "review" });
  const run = await startFlowForTask("advance");
  if (!run.ok) throw Error(run.error);
  failCheckpoint("advance");
  await expect(
    resumeHumanNode({ taskId: "advance", outcome: "passed", summary: "Approved" }),
  ).rejects.toThrow("checkpoint failure");
  expect(task("advance")).toEqual({ status: "review", claimed_by: run.flowRunId });
  expect(getLatestFlowRunForTask("advance")?.nodes).toMatchObject([
    { status: "awaiting_human", outcome: null },
  ]);
  expect(
    getSqlite()
      .query("SELECT 1 FROM comments WHERE resource_id='advance' AND content='Approved'")
      .get(),
  ).toBeNull();
});

test("failed cancellation does not retire the live node before the graph", async () => {
  await makeTask("cancel", { kind: "human", task_status: "review" });
  const run = await startFlowForTask("cancel");
  if (!run.ok) throw Error(run.error);
  failCheckpoint("cancel");
  await expect(cancelFlowRun(run.flowRunId, "cancelled by test")).rejects.toThrow(
    "checkpoint failure",
  );
  expect(getLatestFlowRunForTask("cancel")?.nodes).toMatchObject([{ status: "awaiting_human" }]);
});

test("a rejected terminal ledger insert must roll back the verdict", async () => {
  await makeTask("terminal", { kind: "human", task_status: "review" });
  await startFlowForTask("terminal");
  getSqlite().exec(`CREATE TEMP TRIGGER fail_terminal BEFORE INSERT ON flow_node_runs
    WHEN NEW.task_id='terminal' AND NEW.node_kind='terminal'
    BEGIN SELECT RAISE(ABORT, 'ledger failure'); END`);
  await expect(resumeHumanNode({ taskId: "terminal", outcome: "passed" })).rejects.toThrow(
    "ledger failure",
  );
  expect(getLatestFlowRunForTask("terminal")?.nodes).toMatchObject([
    { status: "awaiting_human", outcome: null },
  ]);
});

test("a committed command verdict is consumed on restart without rerunning the command", async () => {
  await makeTask("reported", { kind: "command", command: "exit 1" });
  await startFlowForTask("reported");
  getSqlite().run("UPDATE flow_node_runs SET status='running' WHERE task_id='reported'");
  expect(
    (await reportNodeOutcome({ taskId: "reported", outcome: "passed", vars: { value: 123 } })).ok,
  ).toBe(true);
  await recoverOrphanedFlowSessions();
  await recoverOrphanedFlowSessions();
  expect(getLatestFlowRunForTask("reported")).toMatchObject({
    status: "completed",
    vars: { value: 123 },
  });
  expect(task("reported")).toEqual({ status: "done", claimed_by: null });
});

test("restart after command side effect and before verdict pauses without repeating it", async () => {
  const marker = join(root, "side-effect.txt");
  await makeTask("command", { kind: "command", command: `echo executed >> "${marker}"` });
  const run = await startFlowForTask("command");
  if (!run.ok) throw Error(run.error);
  await expect(
    runChild(`
    import { drainPendingNodes } from "./src/flow-runner.ts";
    const query = db.query.bind(db);
    db.query = (sql, ...rest) => {
      if (sql.startsWith("UPDATE flow_node_runs SET outcome")) process.exit(86);
      return query(sql, ...rest);
    };
    await drainPendingNodes();
  `),
  ).rejects.toMatchObject({ code: 86 });
  expect(getLatestFlowRunForTask("command")?.nodes[0]?.status).toBe("running");
  await recoverOrphanedFlowSessions();
  await recoverOrphanedFlowSessions();
  await drainPendingNodes();
  expect(readFileSync(marker, "utf8").trim()).toBe("executed");
  expect(task("command")).toEqual({ status: "paused", claimed_by: null });
  expect(getLatestFlowRunForTask("command")).toMatchObject({
    status: "halted",
    active: [],
    halt_reason: "command_interrupted:work",
  });
}, 20000);

test("two processes competing with an in-progress start claim exactly one run", async () => {
  await makeTask("contest", { kind: "human", task_status: "review" });
  const results = await Promise.all(
    [0, 1].map(() =>
      runChild(`
    import {startFlowForTask} from "./src/flow-runner.ts";
    const result=await startFlowForTask("contest");
    console.log(result.ok?"started":"refused");
  `),
    ),
  );
  expect(results.filter((r) => r.stdout.trim() === "started")).toHaveLength(1);
  expect(
    getSqlite().query("SELECT COUNT(*) n FROM flow_runs WHERE task_id='contest'").get(),
  ).toEqual({ n: 1 });
}, 20000);

test("one failed command claim cannot strand a later check when polling is off", async () => {
  await makeTask("brokenclaim", { kind: "command", command: "exit 1" });
  const failed = await startFlowForTask("brokenclaim");
  if (!failed.ok) throw Error(failed.error);
  await makeTask("nextcheck", { kind: "command", command: "exit 0" });
  await startFlowForTask("nextcheck");
  getSqlite().exec(`CREATE TEMP TRIGGER fail_claim BEFORE UPDATE OF status ON flow_node_runs
    WHEN NEW.task_id='brokenclaim' AND NEW.status='running'
    BEGIN SELECT RAISE(ABORT,'rejected claim'); END`);
  try {
    await drainPendingNodes();
    expect(getLatestFlowRunForTask("nextcheck")?.status).toBe("completed");
    expect(getLatestFlowRunForTask("brokenclaim")?.nodes[0]?.status).toBe("pending");
  } finally {
    await cancelFlowRun(failed.flowRunId, "end fixture");
  }
});

test("a failed command verdict checkpoint pauses the run and releases the queue", async () => {
  await makeTask("lostresult", { kind: "command", command: "exit 0" });
  await startFlowForTask("lostresult");
  await makeTask("afterlost", { kind: "command", command: "exit 0" });
  await startFlowForTask("afterlost");
  getSqlite().exec(`CREATE TEMP TRIGGER fail_outcome BEFORE UPDATE OF outcome ON flow_node_runs
    WHEN NEW.task_id='lostresult' AND NEW.outcome IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'lost command verdict'); END`);
  await drainPendingNodes();
  expect(getLatestFlowRunForTask("lostresult")?.halt_reason).toBe("command_interrupted:work");
  expect(getLatestFlowRunForTask("afterlost")?.status).toBe("completed");
});

test("a process exit during the first checkpoint rolls back on disk", async () => {
  await makeTask("powerloss", { kind: "human", task_status: "review" });
  await expect(
    runChild(`
    import {startFlowForTask} from "./src/flow-runner.ts";
    const query = db.query.bind(db);
    db.query = (sql, ...rest) => {
      if (sql.startsWith("UPDATE flow_runs SET status = ?, active")) process.exit(87);
      return query(sql, ...rest);
    };
    await startFlowForTask("powerloss");
  `),
  ).rejects.toMatchObject({ code: 87 });
  expect(task("powerloss")).toEqual({ status: "todo", claimed_by: null });
  expect(getLatestFlowRunForTask("powerloss")).toBeNull();
  expect((await startFlowForTask("powerloss")).ok).toBe(true);
}, 20000);

test("a cancelled command cannot resolve the replacement run", async () => {
  const marker = join(root, "running.txt");
  const release = join(root, "release.txt");
  const script = join(root, "hold.js");
  writeFileSync(
    script,
    `import {writeFileSync,existsSync} from 'node:fs';
  writeFileSync(${JSON.stringify(marker)},"ready");
  const until=Date.now()+7000;
  while(!existsSync(${JSON.stringify(release)})&&Date.now()<until) await Bun.sleep(20);
  `,
  );
  await makeTask("late", { kind: "command", command: `"${process.execPath}" "${script}"` });
  const old = await startFlowForTask("late");
  if (!old.ok) throw Error(old.error);
  const draining = drainPendingNodes();
  try {
    const until = Date.now() + 4000;
    while (!existsSync(marker) && Date.now() < until) await Bun.sleep(10);
    expect(existsSync(marker)).toBe(true);
    await makeTask("queued-command", { kind: "command", command: "exit 0" });
    const sibling = await startFlowForTask("queued-command");
    if (!sibling.ok) throw Error(sibling.error);
    // A second scheduler pass must finish while the command still waits on
    // this test to release it. No agent worker slot is needed by the command.
    expect(
      await Promise.race([drainPendingNodes(), Bun.sleep(1500).then(() => "blocked")]),
    ).toEqual([]);
    expect(await recoverOrphanedFlowSessions()).toBe(0);
    const peer = await runChild(`
      import {recoverOrphanedFlowSessions,drainPendingNodes} from "./src/flow-runner.ts";
      console.log(await recoverOrphanedFlowSessions());
      await drainPendingNodes();
    `);
    expect(peer.stdout.trim()).toBe("0");
    expect(getFlowRunView(sibling.flowRunId)?.nodes[0]?.status).toBe("pending");
    await cancelFlowRun(old.flowRunId, "cancelled");
    getSqlite().run(
      "UPDATE tasks SET flow_override=json_set(flow_override,'$.nodes.work',json(?)) WHERE id='late'",
      [JSON.stringify({ kind: "human", task_status: "review" })],
    );
    const next = await startFlowForTask("late");
    if (!next.ok) throw Error(next.error);
    writeFileSync(release, "ready");
    await draining;
    expect(getFlowRunView(old.flowRunId)?.status).toBe("cancelled");
    expect(getFlowRunView(old.flowRunId)?.nodes[0]?.error).toContain("verify external effects");
    expect(getFlowRunView(sibling.flowRunId)?.status).toBe("completed");
    expect(getFlowRunView(next.flowRunId)?.nodes).toMatchObject([
      { status: "awaiting_human", outcome: null },
    ]);
    await cancelFlowRun(next.flowRunId, "end fixture");
  } finally {
    writeFileSync(release, "ready");
    await draining;
  }
}, 15000);

test("a worker session cannot outlive its failed claim", async () => {
  await makeTask("workerclaim", { kind: "agent", prompt: "test", backend: "durability-stub" });
  const flow = await startFlowForTask("workerclaim");
  if (!flow.ok) throw Error(flow.error);
  getSqlite().exec(`CREATE TEMP TRIGGER fail_worker_claim BEFORE UPDATE OF status ON flow_node_runs
    WHEN NEW.task_id='workerclaim' AND NEW.status='running'
    BEGIN SELECT RAISE(ABORT,'worker claim failed'); END`);
  try {
    await drainPendingNodes();
    expect(
      getSqlite().query("SELECT id FROM gateway_sessions WHERE task_id='workerclaim'").get(),
    ).toBeNull();
    expect(getLatestFlowRunForTask("workerclaim")?.nodes[0]?.status).toBe("pending");
  } finally {
    await cancelFlowRun(flow.flowRunId, "end fixture");
  }
});

test("a second dispatcher cannot reap a worker owned by a live process", async () => {
  await makeTask("workerpeer", { kind: "agent", prompt: "test", backend: "durability-stub" });
  const flow = await startFlowForTask("workerpeer");
  if (!flow.ok) throw Error(flow.error);
  const db = getSqlite();
  db.run(
    `INSERT INTO gateway_sessions (id,chat_id,backend,mode,status,role,task_id,pid,created_at,updated_at)
    VALUES ('workerpeer','__task-loop__','durability-stub','agent:durability-stub','running','worker','workerpeer',?,unixepoch(),unixepoch())`,
    [process.pid],
  );
  db.run(
    "UPDATE flow_node_runs SET status='running',gateway_session_id='workerpeer' WHERE task_id='workerpeer'",
  );
  try {
    await runChild(`import {recoverOrphanedFlowSessions, reconcileFlowNodeLiveness} from "./src/flow-runner.ts";
      await recoverOrphanedFlowSessions();
      await reconcileFlowNodeLiveness();`);
    expect(getLatestFlowRunForTask("workerpeer")?.nodes[0]?.status).toBe("running");
  } finally {
    await cancelFlowRun(flow.flowRunId, "end fixture");
  }
}, 15000);

test("a gate resumes in a new process using its frozen definition", async () => {
  await makeTask("frozen", { kind: "human", task_status: "review" });
  await startFlowForTask("frozen");
  getSqlite().run("UPDATE tasks SET flow_override=NULL WHERE id='frozen'");
  await runChild(`import {recoverOrphanedFlowSessions, resumeHumanNode} from "./src/flow-runner.ts";
    await recoverOrphanedFlowSessions();
    const result=await resumeHumanNode({taskId:"frozen",outcome:"passed"});
    if(!result.ok)throw Error(result.error);
  `);
  expect(getLatestFlowRunForTask("frozen")?.status).toBe("completed");
  expect(task("frozen")).toEqual({ status: "done", claimed_by: null });
}, 15000);

test("a worker verdict committed before restart wins over infrastructure retries", async () => {
  await makeTask("savedworker", { kind: "agent", prompt: "Review", backend: "durability-stub" });
  const run = await startFlowForTask("savedworker");
  if (!run.ok) throw Error(run.error);
  try {
    getSqlite().run("UPDATE flow_node_runs SET status='running' WHERE task_id='savedworker'");
    expect((await reportNodeOutcome({ taskId: "savedworker", outcome: "passed" })).ok).toBe(true);
    await recoverOrphanedFlowSessions();
    expect(getLatestFlowRunForTask("savedworker")?.status).toBe("completed");
    expect(task("savedworker")).toEqual({ status: "done", claimed_by: null });
  } finally {
    await cancelFlowRun(run.flowRunId, "end fixture");
  }
});

test("external cancellation rolls back the task and gate on a failed checkpoint", async () => {
  await makeTask("external", { kind: "human", task_status: "review" });
  const run = await startFlowForTask("external");
  if (!run.ok) throw Error(run.error);
  failCheckpoint("external");
  await expect(
    updateTaskStatus({
      taskId: "external",
      status: "cancelled",
      author: "human",
      comment: "Closing",
    }),
  ).rejects.toThrow("checkpoint failure");
  expect(task("external")).toEqual({ status: "review", claimed_by: run.flowRunId });
  expect(getLatestFlowRunForTask("external")?.nodes[0]?.status).toBe("awaiting_human");
  expect(
    getSqlite()
      .query("SELECT 1 FROM comments WHERE resource_id='external' AND content='Closing'")
      .get(),
  ).toBeNull();
});

test("an agent report cannot approve a human gate", async () => {
  await makeTask("realgate", { kind: "human", task_status: "review" });
  await startFlowForTask("realgate");
  for (const sessionId of ["unrelated", null]) {
    expect(
      (await reportNodeOutcome({ taskId: "realgate", outcome: "passed", reporter: { sessionId } }))
        .ok,
    ).toBe(false);
  }
  expect(getLatestFlowRunForTask("realgate")?.nodes[0]?.status).toBe("awaiting_human");
});

test("a dead command owner is reconciled even after startup", async () => {
  await makeTask("deadowner", { kind: "command", command: "exit 0" });
  await startFlowForTask("deadowner");
  getSqlite().run(
    "UPDATE flow_node_runs SET status='running',command_owner_pid=2147483646,started_at=unixepoch()-300 WHERE task_id='deadowner'",
  );
  await makeTask("afterdead", { kind: "command", command: "exit 0" });
  await startFlowForTask("afterdead");
  await drainPendingNodes();
  expect(getLatestFlowRunForTask("deadowner")?.halt_reason).toBe("command_interrupted:work");
  expect(getLatestFlowRunForTask("afterdead")?.status).toBe("completed");
});

for (const entry of ["resume", "task", "rejected"] as const) {
  test(`approval through ${entry} releases dependents and parent only after verification`, async () => {
    const id = `approve${entry}`;
    const db = getSqlite();
    await makeTask(id, { kind: "human", task_status: "review" });
    const graph = {
      name: "approval",
      entry: "work",
      nodes: {
        work: { kind: "human", task_status: "review" },
        verify: { kind: "command", command: entry === "rejected" ? "exit 1" : "exit 0" },
        done: { kind: "terminal", task_status: "done" },
      },
      edges: [
        { from: "work", to: "verify", when: { outcome: "approved" } },
        { from: "verify", to: "done", when: { outcome: "passed" } },
      ],
    };
    db.run("UPDATE tasks SET flow_override=? WHERE id=?", [JSON.stringify(graph), id]);
    const run = await startFlowForTask(id);
    if (!run.ok) throw Error(run.error);
    const dep = `${id}dep`;
    const parent = `${id}parent`;
    db.run("INSERT INTO tasks(id,title,status) VALUES (?,?,'blocked'),(?,?,'doing')", [
      dep,
      dep,
      parent,
      parent,
    ]);
    db.run(
      "INSERT INTO task_links(id,from_task_id,to_task_id,link_type) VALUES (?,?,?,'blocks'),(?,?,?,'subtask_of')",
      [dep, id, dep, parent, id, parent],
    );
    if (entry !== "resume") {
      expect(
        (
          await updateTaskStatus({
            taskId: id,
            status: "done",
            author: "human",
            expectedStatus: "doing",
          })
        ).ok,
      ).toBe(false);
      expect(getFlowRunView(run.flowRunId)?.nodes[0]?.status).toBe("awaiting_human");
      expect(
        (
          await updateTaskStatus({
            taskId: id,
            status: "done",
            author: "human",
            expectedStatus: "review",
            comment: "Approved",
          })
        ).ok,
      ).toBe(true);
    } else {
      expect(
        (await resumeHumanNode({ taskId: id, outcome: "approved", summary: "Approved" })).ok,
      ).toBe(true);
    }
    expect(task(id)).toEqual({ status: "queued", claimed_by: run.flowRunId });
    expect(task(dep)).toMatchObject({ status: "blocked" });
    expect(task(parent)).toMatchObject({ status: "doing" });
    expect(
      db
        .query("SELECT COUNT(*) n FROM comments WHERE resource_id=? AND content='Approved'")
        .get(id),
    ).toEqual({ n: 1 });
    await drainPendingNodes();
    if (entry === "rejected") {
      const failed = getFlowRunView(run.flowRunId);
      expect(failed?.halt_reason).toBe("no_matching_edge:verify:failed");
      expect(failed?.vars.verify_exit).toBe(1);
      expect(failed?.nodes.find((row) => row.node_id === "verify")).toMatchObject({
        status: "failed",
        outcome: "failed",
      });
      expect(task(id)).toEqual({ status: "paused", claimed_by: null });
      expect(task(dep)).toMatchObject({ status: "blocked" });
      expect(task(parent)).toMatchObject({ status: "doing" });
      return;
    }
    expect(task(id)).toEqual({ status: "done", claimed_by: null });
    expect(task(dep)).toMatchObject({ status: "todo" });
    expect(task(parent)).toMatchObject({ status: "review" });
    expect(db.query("SELECT progress FROM tasks WHERE id=?").get(parent)).toEqual({
      progress: 100,
    });
  });
}

for (const action of ["approval", "override", "cancel"] as const) {
  test(`a final ${action} releases dependents on a human task update`, async () => {
    const taskId = `final${action}`;
    const dep = `later${action}`;
    const db = getSqlite();
    await makeTask(taskId, { kind: "human", task_status: "review" });
    if (action === "approval") {
      db.run(
        "UPDATE tasks SET flow_override=json_set(flow_override,'$.edges[0].when.outcome','approved') WHERE id=?",
        [taskId],
      );
    }
    const run = await startFlowForTask(taskId);
    if (!run.ok) throw Error(run.error);
    db.run("INSERT INTO tasks(id,title,status) VALUES (?,?,'blocked')", [dep, dep]);
    db.run("INSERT INTO task_links(id,from_task_id,to_task_id,link_type) VALUES (?,?,?,'blocks')", [
      dep,
      taskId,
      dep,
    ]);
    const status = action === "cancel" ? "cancelled" : "done";
    expect((await updateTaskStatus({ taskId, status, author: "human" })).ok).toBe(true);
    expect(getFlowRunView(run.flowRunId)?.status).toBe(
      action === "approval" ? "completed" : "cancelled",
    );
    expect(task(taskId)).toEqual({ status, claimed_by: null });
    expect(task(dep)).toMatchObject({ status: "todo" });
  });
}

test("a command without a verdict cannot infer the only declared outcome", async () => {
  await makeTask("silentcmd", { kind: "command", command: "exit 0" });
  await startFlowForTask("silentcmd");
  const row = getSqlite()
    .query("UPDATE flow_node_runs SET status='running' WHERE task_id='silentcmd' RETURNING id")
    .get() as { id: string };
  await finishNodeRun(row.id, null);
  const run = getLatestFlowRunForTask("silentcmd");
  expect(run?.halt_reason).toBe("no_outcome:work");
  expect(run?.nodes[0]).toMatchObject({ outcome: null, status: "failed" });
});

test("a failed command verdict survives restart without a matching edge", async () => {
  await makeTask("savedfailure", { kind: "command", command: "exit 0" });
  await startFlowForTask("savedfailure");
  getSqlite().run(
    "UPDATE flow_node_runs SET status='running',outcome='failed' WHERE task_id='savedfailure'",
  );
  await recoverOrphanedFlowSessions();
  const run = getLatestFlowRunForTask("savedfailure");
  expect(run?.halt_reason).toBe("no_matching_edge:work:failed");
  expect(run?.nodes[0]).toMatchObject({ outcome: "failed", status: "failed" });
});

test("an explicit failed edge routes a nonzero exit to its own terminal", async () => {
  await makeTask("failureedge", { kind: "command", command: "exit 9" });
  getSqlite().run(
    `UPDATE tasks SET flow_override=json_set(flow_override,'$.nodes.blocked',json('{"kind":"terminal","task_status":"blocked"}'),'$.edges[#]',json('{"from":"work","to":"blocked","when":{"outcome":"failed"}}')) WHERE id='failureedge'`,
  );
  await startFlowForTask("failureedge");
  await drainPendingNodes();
  expect(task("failureedge")).toEqual({ status: "blocked", claimed_by: null });
  expect(getLatestFlowRunForTask("failureedge")?.vars.work_exit).toBe(9);
});

test("a timed out command cannot take the only success edge", async () => {
  await makeTask("cmdtimeout", { kind: "command", command: "exec sleep 2", timeout_secs: 1 });
  await startFlowForTask("cmdtimeout");
  await drainPendingNodes();
  const run = getLatestFlowRunForTask("cmdtimeout");
  expect(run?.status).toBe("halted");
  expect(run?.nodes[0]?.status).toBe("failed");
  expect(run?.nodes[0]?.outcome).not.toBe("passed");
  expect(task("cmdtimeout")).toEqual({ status: "paused", claimed_by: null });
}, 10000);
