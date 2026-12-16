import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AgentEvent, registerBackend } from "@orcai/agent-runtime";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { jobs } from "@orcai/db/schema";
import { executeJob } from "../executor.js";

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

test("a job that never gets a slot fails on capacity and names what holds it", async () => {
  holdSlot("flow-holder-2");
  const id = addJob("morning-brief", 1);
  await executeJob({ jobId: id, triggerBy: "cron" }).catch(() => {});
  const run = runOf(id);
  expect(run?.status).toBe("failed");
  expect(run?.error_msg).toContain("agent slot");
  expect(run?.error_msg).toContain("verified-change/build: Ship it");
  getSqlite().query("UPDATE gateway_sessions SET status='stopped' WHERE id='flow-holder-2'").run();
}, 30000);
