import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AgentEvent, registerBackend } from "@orcai/agent-runtime";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { MemoryStore } from "@orcai/db/memories";
import { jobs } from "@orcai/db/schema";
import { acquireAgentSlot } from "../agent-slots.js";
import { executeJob } from "../executor.js";
import { startScheduler, stopScheduler } from "../scheduler.js";

const backend = `stub-capacity-${process.pid}`;
const started: string[] = [];

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
  registerBackend(backend, () => ({
    name: backend,
    preflight: async () => ({ ok: true }),
    stop: async () => {},
    startSession: async () => {
      let finish: (() => void) | undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        id: "stub-session",
        send: async (prompt: string) => {
          started.push(prompt);
          finish?.();
        },
        respondPermission: () => {},
        events: async function* (): AsyncIterable<AgentEvent> {
          await done;
          yield { type: "result", data: { outcome: "completed", runtimeSessionId: "rt" } };
        },
        alive: () => true,
        close: async () => {},
      };
    },
    resumeSession: async () => {
      throw new Error("not resumed");
    },
  }));
});

afterAll(() => {
  delete process.env.ORC_DB_PATH;
});

function holdSlot(id: string): void {
  getSqlite()
    .query(
      "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role) VALUES(?,'claude','agent:claude','/tmp','verified-change/build: Ship it','__task-loop__','running','worker')",
    )
    .run(id);
}

function addJob(name: string, timeoutSecs: number): string {
  const now = new Date();
  getDb()
    .insert(jobs)
    .values({
      id: name,
      name,
      command: "",
      trigger_type: "manual",
      timeout_secs: timeoutSecs,
      working_dir: process.cwd(),
      action: { type: "agent", agent: backend, prompt: name, permissions: "auto" },
      created_at: now,
      updated_at: now,
    })
    .run();
  return name;
}

function runOf(jobId: string): { status: string; error_msg: string | null } | null {
  return getSqlite()
    .query<{ status: string; error_msg: string | null }, [string]>(
      "SELECT status,error_msg FROM job_runs WHERE job_id=?",
    )
    .get(jobId);
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

test("agent jobs queue behind a busy worker slot and start in trigger order once it frees", async () => {
  holdSlot("flow-holder");
  const ids = ["brief", "triage", "digest-learning"].map((name) => addJob(name, 30));
  const runs: Promise<string>[] = [];
  for (const id of ids) {
    runs.push(executeJob({ jobId: id, triggerBy: "cron" }));
    await until(() => runOf(id) !== null);
  }
  await Bun.sleep(1500);
  expect(ids.map((id) => runOf(id)?.status)).toEqual(["pending", "pending", "pending"]);
  expect(started).toEqual([]);

  getSqlite().query("UPDATE gateway_sessions SET status='stopped' WHERE id='flow-holder'").run();
  await Promise.all(runs);
  expect(started).toEqual(ids);
  expect(ids.map((id) => runOf(id)?.status)).toEqual(["success", "success", "success"]);
}, 30000);

test("a wait that never gets a slot fails on capacity and names what holds it", async () => {
  holdSlot("flow-holder-2");
  const claimed: string[] = [];
  await expect(acquireAgentSlot(() => claimed.push("job"), 1000)).rejects.toThrow(
    "No agent slot freed within 1s; all 1 held by: verified-change/build: Ship it",
  );
  expect(claimed).toEqual([]);
  getSqlite().query("UPDATE gateway_sessions SET status='stopped' WHERE id='flow-holder-2'").run();
}, 30000);

test("a queued job waits past its own run timeout and runs once the slot frees", async () => {
  holdSlot("flow-holder-3");
  const id = addJob("short-timeout", 1);
  const run = executeJob({ jobId: id, triggerBy: "cron" });
  await until(() => runOf(id) !== null);
  await Bun.sleep(2500);
  expect(runOf(id)?.status).toBe("pending");
  getSqlite().query("UPDATE gateway_sessions SET status='stopped' WHERE id='flow-holder-3'").run();
  await run;
  expect(runOf(id)?.status).toBe("success");
}, 30000);

test("a restart fails agent runs still queued for a slot and leaves other pending runs alone", async () => {
  const agentJob = addJob("orphan-agent", 300);
  const now = new Date();
  getDb()
    .insert(jobs)
    .values({
      id: "orphan-shell",
      name: "orphan-shell",
      command: "true",
      trigger_type: "manual",
      created_at: now,
      updated_at: now,
    })
    .run();
  const sqlite = getSqlite();
  for (const [runId, jobId, age] of [
    ["queued-agent-run", agentJob, 3600],
    ["queued-shell-run", "orphan-shell", 3600],
    ["queued-after-start", agentJob, 0],
  ] as const)
    sqlite
      .query(
        "INSERT INTO job_runs(id,job_id,status,trigger_by,created_at) VALUES(?,?,'pending','cron',unixepoch()-?)",
      )
      .run(runId, jobId, age);
  await startScheduler();
  stopScheduler();
  expect(
    sqlite.query("SELECT status,error_msg FROM job_runs WHERE id='queued-agent-run'").get(),
  ).toEqual({
    status: "failed",
    error_msg: "ORC restarted while this run was queued for an agent slot; trigger it again",
  });
  expect(runOf("orphan-shell")?.status).toBe("pending");
  expect(
    sqlite
      .query<{ status: string }, []>("SELECT status FROM job_runs WHERE id='queued-after-start'")
      .get()?.status,
  ).toBe("pending");
}, 30000);

test("scheduled memory digests acquire a worker only when review is due", async () => {
  const db = getSqlite();
  const jobId = addJob("custom-memory-digest", 30);
  const prompt = "Review the project memories. No scheduling instructions here.";
  db.query("INSERT INTO projects(id,name,scope) VALUES ('own','assistant',?)").run(process.cwd());
  db.query(
    "UPDATE jobs SET project_id='own', system_routine='memory-digest', action=json_set(action,'$.prompt',?, '$.memory_digest.stale_days', 7) WHERE id=?",
  ).run(prompt, jobId);
  const run = async (triggerBy = "cron") => {
    const id = await executeJob({ jobId, triggerBy });
    return db.query("SELECT status,session_id,stdout,started_at FROM job_runs WHERE id=?").get(id);
  };
  const before = started.length;
  expect(await run()).toMatchObject({
    status: "skipped",
    session_id: null,
    started_at: null,
    stdout: expect.stringContaining("No new"),
  });
  expect(started).toHaveLength(before);
  new MemoryStore(db).create({
    project_id: "own",
    name: "note",
    description: "test",
    content: "review",
  });
  expect(await run()).toMatchObject({ status: "success" });
  expect(started.at(-1)).toContain(prompt);
  expect(started.at(-1)).toContain("## Agent profile: memory-digest");
  expect(started.at(-1)).not.toContain("skill_read");
  expect(started.at(-1)).toContain("stale_days: 7");
  const age = (seconds: number) =>
    db.query("UPDATE memories SET updated_at=unixepoch()-? WHERE project_id='own'").run(seconds);
  age(86400);
  expect(await run()).toMatchObject({ status: "skipped" });
  db.query(
    "UPDATE job_runs SET started_at=unixepoch()-3600 WHERE job_id=? AND status='success'",
  ).run(jobId);
  age(7 * 86400 + 60);
  expect(await run()).toMatchObject({ status: "success" });
  expect(await run()).toMatchObject({ status: "skipped" });
  db.query(
    "UPDATE job_runs SET status='failed' WHERE job_id=? AND status='success' AND started_at > unixepoch()-3600",
  ).run(jobId);
  expect(await run()).toMatchObject({ status: "success" });
  age(0);
  expect(await run()).toMatchObject({ status: "success" });
  age(86400);
  expect(await run("manual")).toMatchObject({ status: "success" });
  expect(started.at(-1)).toContain("## Agent profile: memory-digest");
  db.query(
    "UPDATE jobs SET action=json_set(json_remove(action,'$.memory_digest'),'$.prompt',?) WHERE id=?",
  ).run("Custom review", jobId);
  expect(await run()).toMatchObject({ status: "success" });
  expect(started.at(-1)).toBe("Custom review");
}, 30000);
