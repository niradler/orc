import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { jobs } from "@orcai/db/schema";
import { failQueuedAgentRuns } from "../agent-slots.js";
import { executeJob, type RunOptions } from "../executor.js";
import { retryDelayMs, waitForFinalAttempt } from "../job-retry.js";
import { checkCircuitBreaker, drainRetries } from "../scheduler.js";

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
});

afterAll(() => {
  delete process.env.ORC_DB_PATH;
});

type Run = {
  id: string;
  status: string;
  retry_num: number;
  retry_of: string | null;
  retry_at: number | null;
  trigger_by: string;
  stdout: string | null;
  error_msg: string | null;
};

function addJob(name: string, values: Partial<typeof jobs.$inferInsert> = {}): string {
  const now = new Date();
  getDb()
    .insert(jobs)
    .values({
      id: name,
      name,
      command: "exit 1",
      trigger_type: "manual",
      enabled: true,
      timeout_secs: 30,
      max_retries: 2,
      working_dir: process.cwd(),
      created_at: now,
      updated_at: now,
      ...values,
    })
    .run();
  return name;
}

function runsOf(jobId: string): Run[] {
  return getSqlite()
    .query<Run, [string]>("SELECT * FROM job_runs WHERE job_id=? ORDER BY rowid")
    .all(jobId);
}

function notificationsOf(jobId: string): { type: string; body: string }[] {
  return getSqlite()
    .query<{ type: string; body: string }, [string]>(
      "SELECT type,body FROM notifications WHERE source_id IN (SELECT id FROM job_runs WHERE job_id=?)",
    )
    .all(jobId);
}

async function runDueRetry(jobId: string): Promise<void> {
  getSqlite()
    .query("UPDATE job_runs SET retry_at=unixepoch()-1 WHERE job_id=? AND status='pending'")
    .run(jobId);
  await drainRetries();
}

async function runToEnd(jobId: string, options: Partial<RunOptions> = {}): Promise<void> {
  await executeJob({ jobId, triggerBy: "api", ...options });
  while (runsOf(jobId).at(-1)?.status === "pending") await runDueRetry(jobId);
}

test("@sanity a job that fails once then works ends successful with both attempts kept", async () => {
  const marker = `${process.env.TEMP ?? "/tmp"}/orc-retry-${crypto.randomUUID()}`.replaceAll(
    "\\",
    "/",
  );
  const id = addJob("retry-recovers", {
    command: `if [ -f "${marker}" ]; then rm "${marker}"; echo recovered; else touch "${marker}"; exit 3; fi`,
    notify_on: "always",
  });
  const first = await executeJob({ jobId: id, triggerBy: "api" });
  expect(runsOf(id)).toMatchObject([
    { id: first, status: "failed", retry_num: 0, retry_of: null },
    { status: "pending", retry_num: 1, retry_of: first, trigger_by: "api" },
  ]);
  expect(notificationsOf(id)).toEqual([]);

  await drainRetries();
  expect(runsOf(id)[1]?.status).toBe("pending");

  await runDueRetry(id);
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "success"]);
  expect(runsOf(id)[1]?.stdout).toBe("recovered");
  expect(await waitForFinalAttempt(first)).toBe(runsOf(id)[1]?.id ?? "");
  expect(notificationsOf(id)).toMatchObject([{ type: "job.finished" }]);
}, 20000);

test("a job that keeps failing stops at its limit and notifies once", async () => {
  const id = addJob("retry-exhausted", { notify_on: "failure" });
  await runToEnd(id);
  expect(runsOf(id).map((run) => [run.status, run.retry_num])).toEqual([
    ["failed", 0],
    ["failed", 1],
    ["failed", 2],
  ]);
  const notifications = notificationsOf(id);
  expect(notifications).toHaveLength(1);
  expect(notifications[0]?.body).toContain("attempt 3");
}, 20000);

test("a job without retries fails once", async () => {
  const id = addJob("retry-off", { max_retries: 0 });
  await runToEnd(id);
  expect(runsOf(id)).toHaveLength(1);
  expect(notificationsOf(id)).toHaveLength(1);
});

test("waits double from about 10 seconds and stop growing at 5 minutes", () => {
  const middle = () => 0.5;
  expect([1, 2, 3, 6, 10].map((attempt) => retryDelayMs(attempt, middle))).toEqual([
    10_000, 20_000, 40_000, 300_000, 300_000,
  ]);
  expect(retryDelayMs(1, () => 0)).toBe(8_000);
  expect(retryDelayMs(1, () => 1)).toBe(12_000);
});

test("a waiting agent retry is kept when ORC starts again", () => {
  const id = addJob("retry-restart", {
    action: { type: "agent", agent: "claude", prompt: "x" } as never,
  });
  const insert = getSqlite().query(
    "INSERT INTO job_runs(id,job_id,status,trigger_by,retry_num,retry_of,retry_at,created_at) VALUES(?,?,?,'api',?,?,?,1)",
  );
  insert.run("restart-1", id, "failed", 0, null, null);
  insert.run("restart-2", id, "pending", 1, "restart-1", 9999999999);
  failQueuedAgentRuns();
  expect(runsOf(id)[1]?.status).toBe("pending");
});

test("a retry reuses the trigger input, and fails clearly when a restart lost it", async () => {
  const command = 'cat; echo "$KEY"; exit 1';
  const kept = addJob("retry-input", { command, max_retries: 1 });
  const input = { stdin: "payload\n", env: { KEY: "value" } };
  await runToEnd(kept, { triggerBy: "webhook:hook", input });
  expect(runsOf(kept).map((run) => run.stdout)).toEqual(["payload\nvalue", "payload\nvalue"]);

  const lost = addJob("retry-input-lost", { command, max_retries: 1 });
  await executeJob({ jobId: lost, triggerBy: "webhook:hook", input });
  getSqlite()
    .query("UPDATE job_runs SET id='after-restart' WHERE job_id=? AND retry_num=1")
    .run(lost);
  await runDueRetry(lost);
  expect(runsOf(lost)[1]).toMatchObject({ status: "failed", stdout: null });
  expect(runsOf(lost)[1]?.error_msg).toContain("restarted");
  expect(notificationsOf(lost)).toHaveLength(1);
}, 20000);

test("turning a job or its retries off cancels the waiting retry and reports the failure", async () => {
  const disabled = addJob("retry-disabled");
  await executeJob({ jobId: disabled, triggerBy: "cron" });
  getSqlite().query("UPDATE jobs SET enabled=0 WHERE id=?").run(disabled);
  const lowered = addJob("retry-lowered");
  await executeJob({ jobId: lowered, triggerBy: "api" });
  getSqlite().query("UPDATE jobs SET max_retries=0 WHERE id=?").run(lowered);
  for (const id of [disabled, lowered]) {
    await runDueRetry(id);
    expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "cancelled"]);
    expect(notificationsOf(id)).toMatchObject([{ type: "job.failed" }]);
  }
});

test("a retry never stops a newer active run", async () => {
  const id = addJob("retry-overlap", { overlap: "kill" });
  await executeJob({ jobId: id, triggerBy: "api" });
  getSqlite().query("UPDATE jobs SET command='sleep 2; echo done' WHERE id=?").run(id);
  const newer = executeJob({ jobId: id, triggerBy: "api" });
  while (runsOf(id)[2]?.status !== "running") await Bun.sleep(20);
  await runDueRetry(id);
  await newer;
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "skipped", "success"]);
}, 20000);

test("rule, flow and cancelled runs are not retried", async () => {
  for (const triggerBy of ["rule", "factory:step", "completion"]) {
    const id = addJob(`retry-${triggerBy}`);
    await executeJob({ jobId: id, triggerBy });
    expect(runsOf(id)).toHaveLength(1);
  }
  const cancelled = addJob("retry-cancelled", { command: "sleep 5", overlap: "kill" });
  const first = executeJob({ jobId: cancelled, triggerBy: "api" });
  while (runsOf(cancelled)[0]?.status !== "running") await Bun.sleep(20);
  await Bun.sleep(300);
  getSqlite().query("UPDATE jobs SET command='exit 0' WHERE id=?").run(cancelled);
  await executeJob({ jobId: cancelled, triggerBy: "api" });
  await first;
  expect(runsOf(cancelled).map((run) => run.status)).toEqual(["cancelled", "success"]);
}, 20000);

test("the repeated-failure stop counts a run and its retries once", async () => {
  const id = addJob("retry-breaker", { trigger_type: "cron", cron_expr: "0 0 1 1 *" });
  const enabled = () =>
    getSqlite().query<{ enabled: number }, [string]>("SELECT enabled FROM jobs WHERE id=?").get(id)
      ?.enabled;
  for (let set = 0; set < 2; set++) await runToEnd(id, { triggerBy: "cron" });
  await checkCircuitBreaker(id, id);
  expect(runsOf(id)).toHaveLength(6);
  expect(enabled()).toBe(1);
  await runToEnd(id, { triggerBy: "cron" });
  expect(enabled()).toBe(0);
}, 30000);
