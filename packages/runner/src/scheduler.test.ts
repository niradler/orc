import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadConfig, resetConfig } from "@orcai/core/config";
import { ulid } from "@orcai/core/ids";
import { createTestDb } from "@orcai/db/client";
import {
  bridge_chats,
  bridge_messages,
  bridge_permissions,
  gateway_sessions,
  job_runs,
  jobs,
  sessions,
} from "@orcai/db/schema";
import { eq } from "drizzle-orm";
import {
  pruneHistory,
  scheduleOneShotJob,
  startScheduler,
  stopScheduler,
  syncJob,
  unscheduleJob,
} from "./scheduler.js";

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
});

afterAll(() => {
  stopScheduler();
  delete process.env.ORC_DB_PATH;
});

describe("Scheduler - one-shot jobs", () => {
  test("fires one-shot job at run_at time and records a run", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    const jobId = ulid();
    const now = new Date();
    const runAt = new Date(Date.now() + 500);

    await db.insert(jobs).values({
      id: jobId,
      name: "scheduler-test-oneshot",
      command: "echo scheduler-ok",
      trigger_type: "one-shot",
      run_at: runAt,
      created_at: now,
      updated_at: now,
    });

    scheduleOneShotJob(jobId, "scheduler-test-oneshot", runAt, 0);

    await Bun.sleep(2000);

    const runs = await db.query.job_runs.findMany({
      where: eq(job_runs.job_id, jobId),
    });

    expect(runs.length).toBeGreaterThanOrEqual(1);
    const runStatus = runs[0]?.status ?? "none";
    expect(["success", "running"]).toContain(runStatus);
  }, 10_000);

  test("skips one-shot job if already run (run_count > 0)", () => {
    const jobId = ulid();
    const runAt = new Date(Date.now() + 100);
    scheduleOneShotJob(jobId, "already-ran", runAt, 1);
  });
});

describe("Scheduler - cron jobs", () => {
  test("startScheduler loads cron jobs from DB without error", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    const jobId = ulid();
    const now = new Date();

    await db.insert(jobs).values({
      id: jobId,
      name: "scheduler-test-cron",
      command: "echo cron-ok",
      trigger_type: "cron",
      cron_expr: "*/1 * * * *",
      created_at: now,
      updated_at: now,
    });

    await expect(startScheduler()).resolves.toBeUndefined();
    stopScheduler();
  });
});

describe("Scheduler - syncJob", () => {
  test("disabling a scheduled cron job stops it firing and re-enabling resumes it", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    const jobId = ulid();
    const now = new Date();
    await db.insert(jobs).values({
      id: jobId,
      name: "scheduler-test-sync",
      command: "echo sync-ok",
      trigger_type: "cron",
      cron_expr: "* * * * * *",
      created_at: now,
      updated_at: now,
    });
    const countRuns = async () =>
      (await db.query.job_runs.findMany({ where: eq(job_runs.job_id, jobId) })).length;
    const load = async () => {
      const row = await db.query.jobs.findFirst({ where: eq(jobs.id, jobId) });
      if (!row) throw new Error("job missing");
      return row;
    };

    await startScheduler();
    syncJob(await load());
    await Bun.sleep(2500);
    expect(await countRuns()).toBeGreaterThanOrEqual(1);

    await db.update(jobs).set({ enabled: false }).where(eq(jobs.id, jobId));
    syncJob(await load());
    await Bun.sleep(300);
    const afterDisable = await countRuns();
    await Bun.sleep(2500);
    expect(await countRuns()).toBe(afterDisable);

    await db.update(jobs).set({ enabled: true }).where(eq(jobs.id, jobId));
    syncJob(await load());
    await Bun.sleep(2500);
    expect(await countRuns()).toBeGreaterThan(afterDisable);

    unscheduleJob(jobId);
    stopScheduler();
  }, 20_000);

  test("is a no-op while the scheduler is not running", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    const jobId = ulid();
    const now = new Date();
    await db.insert(jobs).values({
      id: jobId,
      name: "scheduler-test-sync-idle",
      command: "echo idle",
      trigger_type: "cron",
      cron_expr: "* * * * * *",
      created_at: now,
      updated_at: now,
    });
    const row = await db.query.jobs.findFirst({ where: eq(jobs.id, jobId) });
    if (!row) throw new Error("job missing");
    syncJob(row);
    await Bun.sleep(1500);
    const runs = await db.query.job_runs.findMany({
      where: eq(job_runs.job_id, jobId),
    });
    expect(runs.length).toBe(0);
  });
});

describe("Scheduler - pruneHistory", () => {
  test("prunes old runs and terminal gateway sessions, nulling FK referrers without errors", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    // Older than the 90-day job history window.
    const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);

    const jobId = ulid();
    await db.insert(jobs).values({
      id: jobId,
      name: `prune-job-${jobId}`,
      command: "echo x",
      trigger_type: "manual",
    });
    const runId = ulid();
    await db
      .insert(job_runs)
      .values({ id: runId, job_id: jobId, status: "success", created_at: old });
    // A very long run is active work, not history: age alone must not delete it.
    const runningRunId = ulid();
    await db
      .insert(job_runs)
      .values({ id: runningRunId, job_id: jobId, status: "running", created_at: old });
    // A runner session and bridge rows that reference the run / a terminal
    // gateway session — the exact FK web that previously made the prune fail.
    await db.insert(sessions).values({
      id: ulid(),
      agent: "runner",
      job_run_id: runId,
      created_at: old,
    });
    const chatId = ulid();
    await db.insert(bridge_chats).values({
      id: chatId,
      platform: "telegram",
      chat_id: `chat-${chatId}`,
      updated_at: old,
      created_at: old,
    });
    const gwId = ulid();
    await db.insert(gateway_sessions).values({
      id: gwId,
      chat_id: chatId,
      backend: "claude",
      mode: "interactive",
      status: "stopped",
      created_at: old,
      updated_at: old,
    });
    const msgId = ulid();
    await db.insert(bridge_messages).values({
      id: msgId,
      direction: "in",
      job_run_id: runId,
      gateway_session_id: gwId,
      created_at: old,
    });
    const permId = ulid();
    await db.insert(bridge_permissions).values({
      id: permId,
      tool: "Bash",
      job_run_id: runId,
      gateway_session_id: gwId,
      created_at: old,
    });

    expect(() => pruneHistory()).not.toThrow();

    // The run and terminal gateway session are gone.
    expect(await db.query.job_runs.findFirst({ where: eq(job_runs.id, runId) })).toBeUndefined();
    expect(
      await db.query.job_runs.findFirst({ where: eq(job_runs.id, runningRunId) }),
    ).toBeDefined();
    expect(
      await db.query.gateway_sessions.findFirst({
        where: eq(gateway_sessions.id, gwId),
      }),
    ).toBeUndefined();

    // Bridge rows survive with their dangling references nulled out.
    const msg = await db.query.bridge_messages.findFirst({
      where: eq(bridge_messages.id, msgId),
    });
    expect(msg?.job_run_id).toBeNull();
    expect(msg?.gateway_session_id).toBeNull();
    const perm = await db.query.bridge_permissions.findFirst({
      where: eq(bridge_permissions.id, permId),
    });
    expect(perm?.job_run_id).toBeNull();
    expect(perm?.gateway_session_id).toBeNull();
  });

  test("prune action clears terminal runs inside the window when the database is over the limit", async () => {
    const { getDb } = await import("@orcai/db/client");
    const db = getDb();
    const jobId = ulid();
    await db.insert(jobs).values({
      id: jobId,
      name: `size-job-${jobId}`,
      command: "echo x",
      trigger_type: "manual",
    });
    const runId = ulid();
    await db.insert(job_runs).values({
      id: runId,
      job_id: jobId,
      status: "success",
      created_at: new Date(Date.now() - 1_000),
      // Push the in-memory database past the 1 MB test limit.
      stdout: "x".repeat(2_000_000),
    });
    loadConfig({ preferences: { database_size_limit_mb: 1, database_size_action: "prune" } });
    try {
      expect(() => pruneHistory()).not.toThrow();
    } finally {
      resetConfig();
    }
    expect(await db.query.job_runs.findFirst({ where: eq(job_runs.id, runId) })).toBeUndefined();
  });
});
