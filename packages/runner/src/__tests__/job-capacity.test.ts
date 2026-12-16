import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AgentEvent, registerBackend } from "@orcai/agent-runtime";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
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
