import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { jobs } from "@orcai/db/schema";
import { executeJob } from "../executor.js";

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
});

afterAll(() => {
  delete process.env.ORC_DB_PATH;
});

function addJob(name: string, overlap: "skip" | "queue" | "kill"): string {
  const now = new Date();
  getDb()
    .insert(jobs)
    .values({
      id: name,
      name,
      command: "echo start; sleep 2; echo done",
      trigger_type: "manual",
      timeout_secs: 30,
      working_dir: process.cwd(),
      overlap,
      created_at: now,
      updated_at: now,
    })
    .run();
  return name;
}

type Run = {
  status: string;
  error_msg: string | null;
  stdout: string | null;
  started_at: number | null;
  ended_at: number | null;
};

function runsOf(jobId: string): Run[] {
  return getSqlite()
    .query<Run, [string]>(
      "SELECT status,error_msg,stdout,started_at,ended_at FROM job_runs WHERE job_id=? ORDER BY rowid",
    )
    .all(jobId);
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

async function triggerTwice(jobId: string): Promise<PromiseSettledResult<string>[]> {
  const first = executeJob({ jobId, triggerBy: "api" });
  await until(() => runsOf(jobId)[0]?.status === "running");
  await Bun.sleep(300);
  const second = executeJob({ jobId, triggerBy: "api" });
  return Promise.allSettled([first, second]);
}

test("overlap skip drops the second run with a reason while the first finishes", async () => {
  const id = addJob("overlap-skip", "skip");
  await triggerTwice(id);
  const [first, second] = runsOf(id);
  expect(first?.status).toBe("success");
  expect(second?.status).toBe("skipped");
  expect(second?.error_msg).toContain("overlap: skip");
}, 20000);

test("overlap queue holds the second run pending and starts it after the first ends", async () => {
  const id = addJob("overlap-queue", "queue");
  const first = executeJob({ jobId: id, triggerBy: "api" });
  await until(() => runsOf(id)[0]?.status === "running");
  const second = executeJob({ jobId: id, triggerBy: "api" });
  await until(() => runsOf(id).length === 2);
  await Bun.sleep(500);
  expect(runsOf(id).map((run) => run.status)).toEqual(["running", "pending"]);
  await Promise.all([first, second]);
  const [a, b] = runsOf(id);
  expect([a?.status, b?.status]).toEqual(["success", "success"]);
  expect(b?.started_at ?? 0).toBeGreaterThanOrEqual(a?.ended_at ?? Infinity);
}, 20000);

test("overlap kill stops the running run and starts the new one", async () => {
  const id = addJob("overlap-kill", "kill");
  const started = Date.now();
  await triggerTwice(id);
  const [first, second] = runsOf(id);
  expect(first?.status).toBe("cancelled");
  expect(first?.error_msg).toContain("overlap: kill");
  expect(first?.stdout).not.toContain("done");
  expect(second?.status).toBe("success");
  expect(Date.now() - started).toBeLessThan(3800);
}, 20000);
