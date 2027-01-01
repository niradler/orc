import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadConfig, resetConfig } from "@orcai/core/config";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { jobs } from "@orcai/db/schema";
import { failQueuedAgentRuns } from "../agent-slots.js";
import { executeJob, type RunOptions } from "../executor.js";
import { settleInterruptedRuns } from "../interrupted-runs.js";
import { retryDelayMs, waitForFinalAttempt } from "../job-retry.js";
import { recordRunOwner } from "../run-owner.js";
import {
  checkCircuitBreaker,
  drainRetries,
  pruneHistory,
  scheduleCronJob,
  stopScheduler,
} from "../scheduler.js";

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

test("a retry of a job without a folder runs where the first attempt ran", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "orc-retry-folder-")));
  try {
    const id = addJob("retry-folder", {
      command: "pwd; exit 1",
      max_retries: 1,
      working_dir: null,
    });
    await runToEnd(id, { defaultCwd: folder });
    const runs = runsOf(id);
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run.stdout).toContain(basename(folder));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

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

function makeRetriesDue(...jobIds: string[]): void {
  for (const jobId of jobIds)
    getSqlite()
      .query("UPDATE job_runs SET retry_at=unixepoch()-1 WHERE job_id=? AND status='pending'")
      .run(jobId);
}

function addRun(jobId: string, values: Partial<Run> & { created_at?: number } = {}): string {
  const id = crypto.randomUUID();
  getSqlite()
    .query(
      "INSERT INTO job_runs(id,job_id,status,trigger_by,retry_num,retry_of,created_at) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      id,
      jobId,
      values.status ?? "running",
      values.trigger_by ?? "api",
      values.retry_num ?? 0,
      values.retry_of ?? null,
      values.created_at ?? Math.floor(Date.now() / 1000),
    );
  return id;
}

function enabledJob(jobId: string): boolean {
  return Boolean(getSqlite().query("SELECT 1 FROM jobs WHERE id=? AND enabled=1").get(jobId));
}

async function stoppedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdio: ["ignore", "ignore", "ignore"] });
  await child.exited;
  return child.pid;
}

/** Leaves a run as a daemon that has stopped would. */
function ownedByStoppedDaemon(runId: string, pid: number, commandPid?: number): void {
  recordRunOwner(getSqlite(), runId, 30_000, commandPid);
  getSqlite()
    .query("UPDATE channel_leases SET owner=json_set(owner,'$.pid',?) WHERE resource=?")
    .run(pid, `job-run:${runId}`);
}

test("@sanity stopping ORC during the last retry reports the failure once", async () => {
  const id = addJob("interrupted-last", { max_retries: 1 });
  const first = addRun(id, { status: "failed" });
  const retry = addRun(id, { retry_num: 1, retry_of: first });
  ownedByStoppedDaemon(retry, await stoppedPid());
  await drainRetries();
  await drainRetries();
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "failed"]);
  expect(runsOf(id)[1]?.error_msg).toContain("Interrupted");
  expect(notificationsOf(id)).toMatchObject([{ type: "job.failed" }]);
});

test("an interrupted attempt counts against the job's retries", async () => {
  const id = addJob("interrupted-first", { max_retries: 1 });
  ownedByStoppedDaemon(addRun(id), await stoppedPid());
  settleInterruptedRuns();
  expect(runsOf(id)).toMatchObject([{ status: "failed" }, { status: "pending", retry_num: 1 }]);
  expect(notificationsOf(id)).toEqual([]);
  await runDueRetry(id);
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "failed"]);
  expect(notificationsOf(id)).toHaveLength(1);
});

test("a run is left alone while its daemon or its command is still alive", async () => {
  const id = addJob("interrupted-alive", { max_retries: 0 });
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(()=>{},60000)"], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  const stopped = await stoppedPid();
  ownedByStoppedDaemon(addRun(id), child.pid);
  ownedByStoppedDaemon(addRun(id), stopped, child.pid);
  addRun(id);
  settleInterruptedRuns();
  expect(runsOf(id).map((run) => run.status)).toEqual(["running", "running", "running"]);
  child.kill();
  await child.exited;
  settleInterruptedRuns();
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "failed", "running"]);
});

test("a finished run leaves no owner record", async () => {
  await executeJob({ jobId: addJob("owner-cleared", { max_retries: 0 }), triggerBy: "api" });
  const id = runsOf("owner-cleared")[0]?.id;
  expect(
    getSqlite().query("SELECT 1 FROM channel_leases WHERE resource=?").get(`job-run:${id}`),
  ).toBeNull();
});

test("retries of one job run one after the other", async () => {
  const id = addJob("retry-serial", { overlap: "kill", max_retries: 1 });
  for (let run = 0; run < 2; run++) await executeJob({ jobId: id, triggerBy: "api" });
  getSqlite().query("UPDATE jobs SET command='sleep 1; echo done' WHERE id=?").run(id);
  makeRetriesDue(id);
  const firstDrain = drainRetries();
  await drainRetries();
  await firstDrain;
  expect(runsOf(id).filter((run) => run.status === "pending")).toHaveLength(1);
  await drainRetries();
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "success", "failed", "success"]);
}, 20000);

test("only a limited number of waiting retries start together", async () => {
  const ids = Array.from({ length: 7 }, (_, index) =>
    addJob(`retry-burst-${index}`, { max_retries: 1 }),
  );
  for (const id of ids) await executeJob({ jobId: id, triggerBy: "api" });
  makeRetriesDue(...ids);
  const waiting = () => ids.filter((id) => runsOf(id)[1]?.status === "pending").length;
  await drainRetries();
  expect(waiting()).toBe(2);
  await drainRetries();
  expect(waiting()).toBe(0);
}, 30000);

test("a job never runs more than 10 retries", async () => {
  const id = addJob("retry-cap", { max_retries: 50 });
  const first = addRun(id, { status: "failed" });
  for (let attempt = 1; attempt <= 9; attempt++)
    addRun(id, { status: "failed", retry_num: attempt, retry_of: first });
  ownedByStoppedDaemon(addRun(id, { retry_num: 10, retry_of: first }), await stoppedPid());
  settleInterruptedRuns();
  expect(runsOf(id)).toHaveLength(11);
  expect(notificationsOf(id)).toHaveLength(1);
});

test("a run stopped by its caller is not retried", async () => {
  const id = addJob("retry-aborted", { command: "sleep 20" });
  const stop = new AbortController();
  const run = executeJob({ jobId: id, triggerBy: "api", signal: stop.signal });
  while (runsOf(id)[0]?.status !== "running") await Bun.sleep(20);
  await Bun.sleep(300);
  stop.abort();
  await run.catch(() => {});
  expect(runsOf(id).map((entry) => entry.status)).toEqual(["failed"]);
}, 20000);

test("overlapping skipped and cancelled runs do not hide repeated failures", async () => {
  const id = addJob("breaker-overlap", { trigger_type: "cron", cron_expr: "0 0 1 1 *" });
  for (let chain = 0; chain < 3; chain++) {
    const first = addRun(id, { status: "failed", trigger_by: "cron" });
    for (let skipped = 0; skipped < 4; skipped++)
      addRun(id, { status: "skipped", trigger_by: "cron" });
    addRun(id, {
      status: chain ? "skipped" : "cancelled",
      trigger_by: "cron",
      retry_num: 1,
      retry_of: first,
    });
    await checkCircuitBreaker(id, id);
    expect(enabledJob(id)).toBe(chain < 2);
  }
});

test("a schedule starts nothing new while a retry is waiting, even when runs outlast the interval", async () => {
  const id = addJob("cron-slow", {
    command: "sleep 1.5; exit 1",
    trigger_type: "cron",
    cron_expr: "* * * * * *",
    max_retries: 10,
  });
  scheduleCronJob(id, id, "* * * * * *");
  while (runsOf(id)[1]?.status !== "pending") await Bun.sleep(50);
  await Bun.sleep(2500);
  stopScheduler();
  expect(runsOf(id).map((run) => run.status)).toEqual(["failed", "pending"]);
}, 20000);

test("cleanup keeps earlier attempts until the last one is over", () => {
  const id = addJob("prune-chain");
  const old = { created_at: 1000 };
  const first = addRun(id, { ...old, status: "failed" });
  addRun(id, { ...old, status: "failed", retry_num: 1, retry_of: first });
  const last = addRun(id, { ...old, status: "pending", retry_num: 2, retry_of: first });
  pruneHistory();
  expect(runsOf(id)).toHaveLength(3);
  getSqlite().query("UPDATE job_runs SET status='failed' WHERE id=?").run(last);
  pruneHistory();
  expect(runsOf(id)).toHaveLength(0);
});

test("a retry of a task job continues the task it already created", async () => {
  const id = addJob("retry-task", {
    action: {
      type: "task",
      title: "Only one task",
      body: "",
      flow_name: null,
      start_automatically: true,
    } as never,
  });
  loadConfig().agent_loop.default_flow = "no-such-flow";
  try {
    await executeJob({ jobId: id, triggerBy: "api" }).catch(() => {});
    expect(runsOf(id)[0]?.error_msg).toContain("flow could not start");
    await runDueRetry(id);
  } finally {
    resetConfig();
  }
  expect(
    getSqlite().query("SELECT count(*) AS count FROM tasks WHERE title='Only one task'").get(),
  ).toEqual({ count: 1 });
  expect(
    getSqlite()
      .query("SELECT count(DISTINCT task_id) AS count FROM job_runs WHERE job_id=? AND retry_num<2")
      .get(id),
  ).toEqual({ count: 1 });
}, 20000);
