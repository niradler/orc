import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changes } from "@orcai/core/changes";
import { OrcError } from "@orcai/core/errors";
import {
  CLAUDE_TOKENS_VERSION,
  USAGE_EVENT_VERSION,
  USAGE_RAW_RETENTION_DAYS,
  UsageHistorySchema,
  UsageReportSchema,
} from "@orcai/core/usage";
import { closeDb, createTestDb, getSqlite } from "@orcai/db/client";
import { Hono } from "hono";
import { bearerAuth } from "../middleware/auth";
import { usageRouter } from "../routes/usage";
import { LIVE_CHAT_ID, runSync } from "../session-watcher";
import type { SessionAdapter } from "../sessions/types";
import { maintainUsageRetention, writeSessionUsage } from "../sessions/usage-events";
import { lifetimeUsage, parseClaudeUsage, parseCodexUsage } from "../sessions/usage-parsers";
import {
  createQuotaReader,
  createTargetQuotaReader,
  decodeAlibabaQuota,
  decodeClaudeQuota,
  decodeCodexQuota,
  parseAlibabaOutput,
  runQuotaCommand,
} from "../usage-quotas";

const app = new Hono();
app.onError((error, c) =>
  c.json({ error: "Request failed" }, error instanceof OrcError ? (error.statusCode as 401) : 500),
);
app.use("/api/*", bearerAuth("usage-test"));
app.route("/api", usageRouter);
const headers = { Authorization: "Bearer usage-test" };
beforeAll(() => {
  createTestDb();
});
afterAll(() => {
  closeDb();
});

test("should protect both usage endpoints and reject invalid periods", async () => {
  for (const route of ["history", "quotas", "report"])
    expect((await app.request(`/api/usage/${route}`)).status).toBe(401);
  for (const days of ["-1", "365", "7 OR 1=1"])
    expect(
      (await app.request(`/api/usage/history?days=${encodeURIComponent(days)}`, { headers }))
        .status,
    ).toBe(400);
  expect((await app.request("/api/usage/quotas?refresh=true")).status).toBe(401);
  expect((await app.request("/api/usage/quotas?refresh=invalid", { headers })).status).toBe(400);
});

test("should aggregate imported sessions once, preserve unknown and estimated counts, and filter by start date", async () => {
  const db = getSqlite();
  db.run("INSERT OR IGNORE INTO bridge_chats (id, platform, chat_id) VALUES (?, 'telegram', ?)", [
    LIVE_CHAT_ID,
    "Imported",
  ]);
  const now = Math.floor(Date.now() / 1000);
  const insert = db.query(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, tokens_used, created_at) VALUES (?, ?, ?, 'direct', ?, ?)",
  );
  insert.run("usage1", LIVE_CHAT_ID, "codex", 100, now);
  insert.run("usage2", LIVE_CHAT_ID, "claude", null, now);
  insert.run("usage3", LIVE_CHAT_ID, "cursor", 40, now);
  insert.run("usage4", LIVE_CHAT_ID, "codex", 50, now - 100 * 86400);
  db.run(
    "INSERT INTO bridge_chats (id, platform, chat_id) VALUES ('usage-managed', 'telegram', 'usage-managed')",
  );
  insert.run("usage5", "usage-managed", "codex", 999, now);
  const response = await app.request("/api/usage/history?days=7", { headers });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const data = UsageHistorySchema.parse(await response.json());
  expect(data.totals).toEqual({
    sessions: 3,
    tokens: 140,
    unknown_sessions: 1,
    estimated_sessions: 1,
  });
  expect(data.agents.map((a: { agent: string }) => a.agent)).toEqual(["codex", "cursor", "claude"]);
  expect(data.daily[0]?.tokens).toBe(140);
  const all = UsageHistorySchema.parse(
    await (await app.request("/api/usage/history?days=0", { headers })).json(),
  );
  expect(all.since).toBeNull();
  expect(all.totals.tokens).toBe(190);
  expect(all.daily).toHaveLength(2);
});

test("should exclude old Claude counts until they have been refreshed with cache-read tokens", async () => {
  const sqlite = getSqlite();
  const baseline = UsageHistorySchema.parse(
    await (await app.request("/api/usage/history?days=0", { headers })).json(),
  );
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, tokens_used, tokens_version, created_at) VALUES ('usage-old-claude', ?, 'claude', 'direct', 100, 0, ?)",
    [LIVE_CHAT_ID, Math.floor(Date.now() / 1000)],
  );
  const stale = UsageHistorySchema.parse(
    await (await app.request("/api/usage/history?days=0", { headers })).json(),
  );
  expect(stale.totals.tokens).toBe(baseline.totals.tokens);
  expect(stale.totals.unknown_sessions).toBe(baseline.totals.unknown_sessions + 1);
  sqlite.run(
    "UPDATE gateway_sessions SET tokens_used = 1500, tokens_version = ? WHERE id = 'usage-old-claude'",
    [CLAUDE_TOKENS_VERSION],
  );
  const refreshed = UsageHistorySchema.parse(
    await (await app.request("/api/usage/history?days=0", { headers })).json(),
  );
  expect(refreshed.totals.tokens).toBe(baseline.totals.tokens + 1500);
  expect(refreshed.totals.unknown_sessions).toBe(baseline.totals.unknown_sessions);
});

test("should report request totals, model facets and time buckets with filters", async () => {
  const sqlite = getSqlite();
  const now = Date.now();
  sqlite.run(
    "INSERT OR IGNORE INTO bridge_chats (id, platform, chat_id) VALUES (?, 'telegram', ?)",
    [LIVE_CHAT_ID, "Imported"],
  );
  const insertSession = sqlite.query(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, tokens_used, created_at) VALUES (?, ?, ?, 'direct', ?, ?)",
  );
  insertSession.run("report1", LIVE_CHAT_ID, "codex", 190, Math.floor(now / 1000));
  insertSession.run("report2", LIVE_CHAT_ID, "codex", null, Math.floor(now / 1000));
  insertSession.run("report3", LIVE_CHAT_ID, "gemini", 30, Math.floor(now / 1000));
  insertSession.run("report4", LIVE_CHAT_ID, "cursor-agent", 12, Math.floor(now / 1000));
  insertSession.run("report5", LIVE_CHAT_ID, "codex", null, Math.floor(now / 1000));
  sqlite.run("UPDATE gateway_sessions SET usage_version = ? WHERE id = 'report5'", [
    USAGE_EVENT_VERSION,
  ]);
  const insertEvent = sqlite.query(
    `INSERT INTO usage_events
       (id, session_id, event_key, agent, model, ts, input_tokens, output_tokens,
        cache_read_tokens, other_tokens, total_tokens, estimated_requests, estimated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertEvent.run("event1", "report1", "one", "codex", "model-a", now, 100, 50, 25, 0, 175, 0, 0);
  insertEvent.run(
    "event2",
    "report1",
    "two",
    "codex",
    "model-b",
    now - 3_600_000,
    10,
    0,
    0,
    5,
    15,
    0,
    0,
  );
  insertEvent.run("event3", "report3", "one", "gemini", null, now, 0, 0, 0, 30, 30, 1, 1);

  const response = await app.request(
    "/api/usage/report?days=7&granularity=hour&agent=codex&model=model-a",
    { headers },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const data = UsageReportSchema.parse(await response.json());
  expect(data.filters).toEqual({ agent: "codex", model: "model-a" });
  expect(data.totals).toEqual({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 25,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    other_tokens: 0,
    total_tokens: 175,
    requests: 1,
    sessions: 1,
    estimated_requests: 0,
  });
  expect(data.buckets).toHaveLength(1);
  expect(data.buckets[0]?.bucket.endsWith(":00Z")).toBe(true);
  expect(data.agents.map((row) => row.agent)).toEqual(["codex"]);
  expect(data.models.map((row) => row.model).sort()).toEqual(["model-a", "model-b"]);
  expect(data.coverage).toEqual({
    indexed_sessions: 1,
    unindexed_sessions: 0,
    unknown_sessions: 0,
    unsupported_sessions: 0,
    unindexed_tokens: 0,
    estimated_sessions: 0,
  });
  const baselineCoverage = UsageReportSchema.parse(
    await (await app.request("/api/usage/report?days=30", { headers })).json(),
  ).coverage;
  expect(baselineCoverage.unsupported_sessions).toBeGreaterThanOrEqual(1);
  sqlite.run("UPDATE gateway_sessions SET usage_version = ? WHERE id = 'report2'", [
    USAGE_EVENT_VERSION,
  ]);
  const attemptedCoverage = UsageReportSchema.parse(
    await (await app.request("/api/usage/report?days=30", { headers })).json(),
  ).coverage;
  // An attempted session with no requests is no longer pending; it stays unknowable.
  expect(attemptedCoverage.unindexed_sessions).toBe(baselineCoverage.unindexed_sessions - 1);
  expect(attemptedCoverage.unknown_sessions).toBe(baselineCoverage.unknown_sessions + 1);

  const unknown = UsageReportSchema.parse(
    await (
      await app.request("/api/usage/report?days=7&agent=gemini&model=__unknown__", { headers })
    ).json(),
  );
  expect(unknown.totals.total_tokens).toBe(30);
  expect(unknown.totals.estimated_requests).toBe(1);
  expect(unknown.coverage.estimated_sessions).toBe(1);
  expect(unknown.models[0]?.model).toBeNull();

  const all = UsageReportSchema.parse(
    await (await app.request("/api/usage/report?days=0", { headers })).json(),
  );
  expect(all.since).toBeNull();
  expect(all.totals.total_tokens).toBe(220);
  expect((await app.request("/api/usage/report?days=2", { headers })).status).toBe(400);

  sqlite.run("INSERT INTO projects (id, name) VALUES ('report-project', 'Report project')");
  sqlite.run("UPDATE gateway_sessions SET project_id = 'report-project' WHERE id = 'report3'");
  const scoped = UsageReportSchema.parse(
    await (
      await app.request("/api/usage/report?days=0&project_id=report-project", { headers })
    ).json(),
  );
  expect(scoped.totals.total_tokens).toBe(30);
  expect(scoped.agents.map((row) => row.agent)).toEqual(["gemini"]);
  const unassigned = UsageReportSchema.parse(
    await (await app.request("/api/usage/report?days=0&project_id=unassigned", { headers })).json(),
  );
  expect(unassigned.totals.total_tokens).toBe(190);
});

test("should replace a session ledger idempotently and record its latest model", () => {
  const sqlite = getSqlite();
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('ledger1', ?, 'pi', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(Date.now() / 1000)],
  );
  const event = (key: string, inputTokens: number) => ({
    key,
    ts: Date.now(),
    model: "deepseek-v4",
    inputTokens,
    outputTokens: 1,
    cacheReadTokens: 2,
    cacheWriteTokens: 3,
    reasoningTokens: 4,
    otherTokens: 0,
    estimated: false,
  });
  expect(
    writeSessionUsage(
      "ledger1",
      "pi",
      { events: [event("one", 10), event("two", 20)], tokens: 80, model: "deepseek-v4" },
      USAGE_EVENT_VERSION,
    ),
  ).toBe(2);
  expect(
    sqlite
      .query<{ requests: number; total: number }, []>(
        "SELECT count(*) AS requests, sum(total_tokens) AS total FROM usage_events WHERE session_id = 'ledger1'",
      )
      .get(),
  ).toEqual({ requests: 2, total: 50 });
  expect(
    sqlite
      .query<{ rows: number; ids: number }, []>(
        "SELECT count(*) AS rows, count(DISTINCT id) AS ids FROM usage_events WHERE session_id = 'ledger1'",
      )
      .get(),
  ).toEqual({ rows: 2, ids: 2 });
  const row = sqlite
    .query<{ model: string; usage_version: number }, []>(
      "SELECT model, usage_version FROM gateway_sessions WHERE id = 'ledger1'",
    )
    .get();
  expect(row?.model).toBe("deepseek-v4");
  expect(row?.usage_version).toBe(USAGE_EVENT_VERSION);

  writeSessionUsage(
    "ledger1",
    "pi",
    { events: [event("one", 50)], tokens: 60, model: "deepseek-v5" },
    USAGE_EVENT_VERSION,
  );
  expect(
    sqlite
      .query<{ requests: number; total: number }, []>(
        "SELECT count(*) AS requests, sum(total_tokens) AS total FROM usage_events WHERE session_id = 'ledger1'",
      )
      .get(),
  ).toEqual({ requests: 1, total: 60 });
  expect(
    sqlite
      .query<{ model: string }, []>("SELECT model FROM gateway_sessions WHERE id = 'ledger1'")
      .get()?.model,
  ).toBe("deepseek-v5");
});

test("should keep 95 days of raw requests and roll older usage up by day and model", async () => {
  const sqlite = getSqlite();
  const now = Date.now();
  const day = 86_400_000;
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('retention1', ?, 'codex', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(now / 1000)],
  );
  const request = (input: number, ts: number) => ({
    key: `request-${ts}`,
    ts,
    model: "gpt-6",
    inputTokens: input,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    otherTokens: 0,
    estimated: false,
  });
  const oldTs = now - (USAGE_RAW_RETENTION_DAYS + 5) * day;
  const usage = { tokens: 30, model: "gpt-6", events: [request(10, oldTs), request(20, now)] };
  expect(writeSessionUsage("retention1", "codex", usage, USAGE_EVENT_VERSION, now)).toBe(2);

  const rows = sqlite
    .query<{ ts: number; requests: number; resolution: string }, []>(
      "SELECT ts, requests, resolution FROM usage_events WHERE session_id = 'retention1' ORDER BY ts",
    )
    .all();
  expect(rows).toHaveLength(2);
  expect(rows[0]?.resolution).toBe("rollup");
  expect(rows[0]?.requests).toBe(1);
  expect(rows[0]?.ts).toBe(Date.parse(`${new Date(oldTs).toISOString().slice(0, 10)}T00:00:00Z`));
  expect(rows[1]?.resolution).toBe("request");

  // Re-indexing the same transcript replaces the rollup instead of duplicating it.
  writeSessionUsage("retention1", "codex", usage, USAGE_EVENT_VERSION, now);
  expect(
    sqlite
      .query<{ rows: number; requests: number }, []>(
        "SELECT count(*) AS rows, sum(requests) AS requests FROM usage_events WHERE session_id = 'retention1'",
      )
      .get(),
  ).toEqual({ rows: 2, requests: 2 });

  const report = UsageReportSchema.parse(
    await (await app.request("/api/usage/report?days=0&model=gpt-6", { headers })).json(),
  );
  expect(report.totals).toMatchObject({ requests: 2, sessions: 1, total_tokens: 30 });
  expect(report.buckets).toHaveLength(2);
});

test("should roll aged raw rows up without changing totals", () => {
  const sqlite = getSqlite();
  const now = Date.now();
  const oldTs = now - (USAGE_RAW_RETENTION_DAYS + 10) * 86_400_000;
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('retention2', ?, 'pi', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(now / 1000)],
  );
  sqlite.run(
    `INSERT INTO usage_events
       (id, session_id, event_key, agent, model, ts, input_tokens, total_tokens, requests)
     VALUES ('aged1', 'retention2', 'aged', 'pi', 'deepseek-v4', ?, 7, 7, 1)`,
    [oldTs],
  );

  expect(maintainUsageRetention(now)).toBe(1);
  expect(
    sqlite
      .query<{ ts: number; requests: number; total: number; resolution: string }, []>(
        "SELECT ts, requests, total_tokens AS total, resolution FROM usage_events WHERE session_id = 'retention2'",
      )
      .get(),
  ).toEqual({
    ts: Date.parse(`${new Date(oldTs).toISOString().slice(0, 10)}T00:00:00Z`),
    requests: 1,
    total: 7,
    resolution: "rollup",
  });
  expect(maintainUsageRetention(now)).toBe(0);
});

test("should keep estimated request counts when old usage rolls up", async () => {
  const sqlite = getSqlite();
  const now = Date.now();
  const oldTs = now - (USAGE_RAW_RETENTION_DAYS + 3) * 86_400_000;
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('retention3', ?, 'gemini', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(now / 1000)],
  );
  // Insert raw aged rows so the retention sweep (not the write path) rolls them up.
  const insertEvent = sqlite.query(
    `INSERT INTO usage_events
       (id, session_id, event_key, agent, model, ts, other_tokens, total_tokens,
        requests, estimated_requests, resolution, estimated)
     VALUES (?, 'retention3', ?, 'gemini', NULL, ?, ?, ?, 1, 1, 'request', 1)`,
  );
  insertEvent.run("ret3-old", "gemini-0", oldTs, 40, 40);
  insertEvent.run("ret3-new", "gemini-1", now, 5, 5);
  expect(maintainUsageRetention(now)).toBeGreaterThanOrEqual(1);
  expect(
    sqlite
      .query<
        { estimated_requests: number; estimated: number; requests: number; total: number },
        []
      >(
        `SELECT estimated_requests, estimated, requests, total_tokens AS total
         FROM usage_events WHERE session_id = 'retention3' AND resolution = 'rollup'`,
      )
      .get(),
  ).toEqual({ estimated_requests: 1, estimated: 1, requests: 1, total: 40 });
  const report = UsageReportSchema.parse(
    await (
      await app.request("/api/usage/report?days=0&agent=gemini&model=__unknown__", { headers })
    ).json(),
  );
  expect(report.totals).toMatchObject({
    total_tokens: 75,
    requests: 3,
    estimated_requests: 3,
    sessions: 2,
  });
});

test("should cap a chatty session while keeping represented requests and totals", () => {
  const sqlite = getSqlite();
  const now = Date.now();
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('compact1', ?, 'codex', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(now / 1000)],
  );
  const events = Array.from({ length: 5_010 }, (_, index) => ({
    key: `request-${index}`,
    ts: now - (5_010 - index) * 15 * 60_000,
    model: "gpt-6",
    inputTokens: 1,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    otherTokens: 0,
    estimated: false,
  }));
  expect(
    writeSessionUsage(
      "compact1",
      "codex",
      { events, tokens: 5_010, model: "gpt-6" },
      USAGE_EVENT_VERSION,
      now,
    ),
  ).toBeLessThanOrEqual(5_000);
  expect(
    sqlite
      .query<{ requests: number; total: number; rollups: number }, []>(
        `SELECT sum(requests) AS requests, sum(total_tokens) AS total,
                sum(CASE WHEN resolution = 'rollup' THEN 1 ELSE 0 END) AS rollups
         FROM usage_events WHERE session_id = 'compact1'`,
      )
      .get(),
  ).toEqual({ requests: 5_010, total: 5_010, rollups: 1 });
});

test("should decode quota windows including zero and exhausted usage and reject malformed data", () => {
  expect(
    decodeClaudeQuota({
      five_hour: { utilization: 20, resets_at: "2026-11-07T00:20:00.501236+00:00" },
    })[0]?.resets_at,
  ).toBe("2026-11-07T00:20:00.501Z");
  expect(
    decodeCodexQuota({
      rate_limit: {
        primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1800000000 },
        secondary_window: { used_percent: 100 },
      },
    }),
  ).toEqual([
    { label: "5-hour window", used_percent: 0, resets_at: new Date(1800000000000).toISOString() },
    { label: "Secondary window", used_percent: 100, resets_at: null },
  ]);
  expect(
    decodeClaudeQuota({ five_hour: { utilization: 42, resets_at: null }, seven_day: null }),
  ).toEqual([{ label: "5-hour window", used_percent: 42, resets_at: null }]);
  expect(() => decodeClaudeQuota({ five_hour: { utilization: -1 } })).toThrow();
  expect(() =>
    decodeCodexQuota({ rate_limit: { primary_window: { used_percent: 101 } } }),
  ).toThrow();
});

test("should decode Alibaba Cloud token-plan ratios and skip accounts without quota data", () => {
  const reset = 1_796_918_400_000;
  expect(
    decodeAlibabaQuota({
      per1MonthPercentage: 0.4501,
      per1MonthResetTime: reset,
      hasQuotaData: true,
    }),
  ).toEqual([
    { label: "Monthly token plan", used_percent: 45.01, resets_at: new Date(reset).toISOString() },
  ]);
  expect(
    decodeAlibabaQuota({ per1MonthPercentage: 1.5, hasQuotaData: true })[0]?.used_percent,
  ).toBe(100);
  expect(decodeAlibabaQuota({ hasQuotaData: false })).toEqual([]);
  expect(decodeAlibabaQuota({})).toEqual([]);
  expect(() => decodeAlibabaQuota({ per1MonthPercentage: -1 })).toThrow();
});

test("should retain every Alibaba allowance rather than only the monthly limit", () => {
  expect(
    decodeAlibabaQuota({
      hasQuotaData: true,
      per5HourPercentage: 0,
      per5HourResetTime: 1_800_000_000_000,
      per1WeekPercentage: 0.724,
      per1MonthPercentage: 1.2,
      per3DayPercentage: null,
    }),
  ).toEqual([
    {
      label: "5-hour token plan",
      used_percent: 0,
      resets_at: new Date(1_800_000_000_000).toISOString(),
    },
    { label: "1-week token plan", used_percent: 72.4, resets_at: null },
    { label: "Monthly token plan", used_percent: 100, resets_at: null },
  ]);
});

test("Claude usage credits preserve currency and precision without inventing a budget", () => {
  const extra_usage = {
    is_enabled: true,
    used_credits: 12535,
    monthly_limit: 25000,
    currency: "USD",
    decimal_places: 2,
  };
  expect(decodeClaudeQuota({ extra_usage })[0]).toMatchObject({
    used_percent: expect.closeTo(50.14, 2),
    credits: { used: 125.35, limit: 250, currency: "USD", decimal_places: 2 },
  });
  expect(
    decodeClaudeQuota({
      extra_usage: { ...extra_usage, currency: "JPY", decimal_places: 0, used_credits: 30200 },
    })[0],
  ).toMatchObject({ used_percent: 100, credits: { used: 30200, limit: 25000 } });
  expect(
    decodeClaudeQuota({ extra_usage: { ...extra_usage, decimal_places: null } })[0]?.credits,
  ).toBeUndefined();
  expect(
    decodeClaudeQuota({ extra_usage: { ...extra_usage, currency: "invalid" } })[0]?.credits,
  ).toBeUndefined();
});

test("should retain Claude scoped allowances and enabled extra usage", () => {
  const windows = decodeClaudeQuota({
    five_hour: { utilization: 10 },
    seven_day: { utilization: 50 },
    model_scoped: [{ display_name: "Opus", utilization: 80, resets_at: null }],
    extra_usage: { is_enabled: true, utilization: 20, used_credits: 300, monthly_limit: 1000 },
  });
  expect(windows.map((window) => [window.label, window.used_percent])).toEqual([
    ["5-hour window", 10],
    ["7-day window", 50],
    ["Opus · 7 days", 80],
    ["Monthly extra usage", 30],
  ]);
  expect(decodeClaudeQuota({ extra_usage: { is_enabled: false, utilization: 75 } })).toEqual([]);
});

test("should decode Claude HTTP scoped limits without duplicating legacy windows", () => {
  const windows = decodeClaudeQuota({
    five_hour: { utilization: 10 },
    seven_day_opus: { utilization: 40 },
    limits: [
      { kind: "session", percent: 10, scope: null },
      { kind: "weekly_scoped", percent: 45, scope: { model: { display_name: "Opus" } } },
      { kind: "weekly_scoped", percent: 20, scope: { model: { display_name: "Sonnet" } } },
    ],
  });
  expect(windows.map((window) => [window.label, window.used_percent])).toEqual([
    ["5-hour window", 10],
    ["Opus · 7 days", 45],
    ["Sonnet · 7 days", 20],
  ]);
});

test("should not report remaining Claude spend capacity for zero or uncapped budgets", () => {
  for (const monthlyLimit of [0, null]) {
    expect(
      decodeClaudeQuota({
        five_hour: { utilization: 20 },
        extra_usage: {
          is_enabled: true,
          monthly_limit: monthlyLimit,
          used_credits: 0,
          utilization: 0,
        },
      }),
    ).toEqual([{ label: "5-hour window", used_percent: 20, resets_at: null }]);
  }
  expect(decodeClaudeQuota({ extra_usage: { is_enabled: true, utilization: 35 } })).toEqual([
    { label: "Monthly extra usage", used_percent: 35, resets_at: null },
  ]);
  expect(
    decodeClaudeQuota({
      extra_usage: { is_enabled: true, monthly_limit: 1000, used_credits: 250, utilization: 20 },
    }),
  ).toEqual([{ label: "Monthly extra usage", used_percent: 25, resets_at: null }]);
});

test("should keep Codex model allowances separate from account windows", () => {
  expect(
    decodeCodexQuota({
      rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 } },
      additional_rate_limits: [
        {
          limit_name: "Fast model",
          rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18000 } },
        },
      ],
    }).map((window) => [window.label, window.used_percent]),
  ).toEqual([
    ["5-hour window", 30],
    ["Fast model · 5-hour window", 90],
  ]);
});

test("should read the first quota object from Bailian CLI output and ignore update notices", () => {
  const stdout = `{
  "per1MonthPercentage": 0.25,
  "per1MonthResetTime": 1796918400000,
  "hasQuotaData": true
}
{"warning":{"message":"Update available","code":"UPDATE_AVAILABLE"}}`;
  expect(parseAlibabaOutput(stdout)).toEqual({
    per1MonthPercentage: 0.25,
    per1MonthResetTime: 1796918400000,
    hasQuotaData: true,
  });
  expect(parseAlibabaOutput('{"warning":{"message":"no quota here"}}')).toBeNull();
  expect(parseAlibabaOutput("not json")).toBeNull();
});

test("should read Alibaba Cloud quota from the Bailian CLI and isolate CLI failures", async () => {
  const calls: string[][] = [];
  const read = createTargetQuotaReader(
    {
      home: "fixture",
      read: async () => {
        throw new Error("must not read files");
      },
      fetch: async () => {
        throw new Error("must not fetch");
      },
      run: async (command, args) => {
        calls.push([command, ...args]);
        return {
          exitCode: 0,
          stdout:
            '{"per1MonthPercentage":0.4,"per1MonthResetTime":1796918400000,"hasQuotaData":true}',
          stderr: '{"warning":{"message":"private-update-notice"}}',
        };
      },
    },
    () => [{ provider: "alibaba" }],
  );
  const [quota] = await read();
  expect(calls).toEqual([["bl", "usage", "token-plan", "--output", "json"]]);
  expect(quota?.status).toBe("available");
  expect(quota?.windows).toEqual([
    {
      label: "Monthly token plan",
      used_percent: 40,
      resets_at: new Date(1_796_918_400_000).toISOString(),
    },
  ]);
  expect(JSON.stringify(quota)).not.toContain("private-update-notice");

  const signedOut = createTargetQuotaReader(
    {
      home: "fixture",
      read: async () => {
        throw new Error("must not read files");
      },
      fetch: async () => {
        throw new Error("must not fetch");
      },
      run: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Authentication required. Run bl auth login.",
      }),
    },
    () => [{ provider: "alibaba" }],
  );
  const [signedOutQuota] = await signedOut();
  expect(signedOutQuota?.status).toBe("signed_out");
  expect(signedOutQuota?.windows).toEqual([]);

  const noPlan = createTargetQuotaReader(
    {
      home: "fixture",
      read: async () => {
        throw new Error("must not read files");
      },
      fetch: async () => {
        throw new Error("must not fetch");
      },
      run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    },
    () => [{ provider: "alibaba" }],
  );
  const [noPlanQuota] = await noPlan();
  expect(noPlanQuota?.status).toBe("unavailable");
  expect(noPlanQuota?.message).toContain("token plan");
});

test("should cache concurrent reads, use only fixed HTTPS endpoints, and never return credentials or provider errors", async () => {
  const urls: string[] = [];
  const reader = createQuotaReader({
    home: "fixture",
    read: async (path) =>
      path.endsWith("auth.json")
        ? JSON.stringify({
            tokens: { access_token: "private-codex", account_id: "private-account" },
          })
        : JSON.stringify({ claudeAiOauth: { accessToken: "private-claude" } }),
    fetch: async (url, options) => {
      urls.push(url);
      expect(options.redirect).toBe("error");
      expect(options.signal).toBeDefined();
      if (url.includes("chatgpt.com"))
        return Response.json({
          rate_limit: { primary_window: { used_percent: 25 } },
          secret: "private-response",
        });
      return new Response("private-upstream-error", { status: 401 });
    },
  });
  const [first, second] = await Promise.all([reader(), reader()]);
  expect(first).toEqual(second);
  expect(await reader()).toEqual(first);
  expect(urls).toEqual([
    "https://chatgpt.com/backend-api/wham/usage",
    "https://api.anthropic.com/api/oauth/usage",
  ]);
  expect(first.map((account) => account.status)).toEqual(["available", "signed_out"]);
  expect(JSON.stringify(first)).not.toContain("private-");
});

test("should read Claude Keychain logins without mixing config directories", async () => {
  const calls: string[][] = [];
  const reader = createTargetQuotaReader(
    {
      home: "/fixture",
      platform: "darwin",
      read: async () => {
        throw new Error("no credential file");
      },
      run: async (command, args) => {
        expect(command).toBe("/usr/bin/security");
        calls.push(args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ claudeAiOauth: { accessToken: "private-keychain-token" } }),
          stderr: "",
        };
      },
      fetch: async (_url, { headers }) => {
        expect(new Headers(headers).get("Authorization")).toBe("Bearer private-keychain-token");
        return Response.json({ seven_day: { utilization: 37.5 } });
      },
    },
    () => [{ provider: "claude" }, { provider: "claude", home: "/accounts/work" }],
  );
  const quotas = await reader();
  expect(calls.map((args) => args[args.indexOf("-s") + 1])).toEqual([
    "Claude Code-credentials",
    "Claude Code-credentials-" +
      new Bun.CryptoHasher("sha256").update("/accounts/work").digest("hex").slice(0, 8),
  ]);
  expect(quotas.map(({ status, windows }) => [status, windows[0]?.used_percent])).toEqual([
    ["available", 37.5],
    ["available", 37.5],
  ]);
  expect(JSON.stringify(quotas)).not.toContain("private-keychain-token");
});

test("should keep real Codex windows when optional limits lack a name or duration", () => {
  expect(
    decodeCodexQuota({
      rate_limit: { primary_window: { used_percent: 17.5, limit_window_seconds: 604800 } },
      additional_rate_limits: [
        {
          metered_feature: "Model preview",
          rate_limit: {
            primary_window: {
              used_percent: 0,
              limit_window_seconds: null,
            },
          },
        },
        { rate_limit: { primary_window: { used_percent: 42 } } },
        { limit_name: "Optional limit", rate_limit: { primary_window: { used_percent: null } } },
      ],
    }),
  ).toEqual([
    { label: "7-day window", used_percent: 17.5, resets_at: null },
    { label: "Model preview · Primary window", used_percent: 0, resets_at: null },
  ]);
});

test("should bypass a cached quota on explicit refresh and coalesce concurrent refreshes", async () => {
  let calls = 0;
  const reader = createTargetQuotaReader(
    {
      home: "fixture",
      read: async () => JSON.stringify({ tokens: { access_token: "private" } }),
      fetch: async () => {
        calls++;
        return Response.json({ rate_limit: { primary_window: { used_percent: calls * 10 } } });
      },
    },
    () => [{ provider: "codex" }],
  );
  expect((await reader())[0]?.windows[0]?.used_percent).toBe(10);
  expect((await reader())[0]?.windows[0]?.used_percent).toBe(10);
  const [first, second] = await Promise.all([reader(true), reader(true)]);
  expect(first).toEqual(second);
  expect(first[0]?.windows[0]?.used_percent).toBe(20);
  expect(calls).toBe(2);
});

test("should handle absent logins without network calls and isolate failed providers", async () => {
  const missing = createQuotaReader({
    home: "fixture",
    read: async () => {
      throw new Error("private path");
    },
    fetch: async () => {
      throw new Error("must not fetch");
    },
  });
  expect((await missing()).map((a) => a.status)).toEqual(["signed_out", "signed_out"]);
  const failed = createQuotaReader({
    home: "fixture",
    read: async () =>
      JSON.stringify({
        tokens: { access_token: "private" },
        claudeAiOauth: { accessToken: "private" },
      }),
    fetch: async (url) => {
      if (url.includes("chatgpt")) throw new Error("private network detail");
      return Response.json({ seven_day: { utilization: 75 } });
    },
  });
  expect((await failed()).map((a) => a.status)).toEqual(["unavailable", "available"]);
});

type ClaudeRenewalRun = NonNullable<Parameters<typeof createTargetQuotaReader>[0]["run"]>;

function claudeRenewalFixture(
  tokens: Record<string, string>,
  accepted: string[],
  onRenew: (home: string) => void,
  targets: Parameters<typeof createTargetQuotaReader>[1] = () => [{ provider: "claude" }],
) {
  const commands: Parameters<ClaudeRenewalRun>[] = [];
  const requests: (string | null)[] = [];
  const read = createTargetQuotaReader(
    {
      home: "/fixture",
      read: async (path) =>
        JSON.stringify({
          claudeAiOauth: { accessToken: tokens[dirname(path).replaceAll("\\", "/")] },
        }),
      run: async (...call) => {
        commands.push(call);
        onRenew(call[2]?.env?.CLAUDE_CONFIG_DIR ?? "/fixture/.claude");
        return { exitCode: 0, stdout: "private-output", stderr: "" };
      },
      fetch: async (_url, { headers }) => {
        const token = new Headers(headers).get("Authorization")?.replace("Bearer ", "") ?? null;
        requests.push(token);
        return token && accepted.includes(token)
          ? Response.json({ five_hour: { utilization: 30 } })
          : new Response("private-upstream-error", { status: 401 });
      },
    },
    targets,
  );
  return { read, commands, requests };
}

test("should renew an expired Claude login once through the CLI and retry the quota request", async () => {
  const tokens = { "/fixture/.claude": "private-old" };
  const { read, commands, requests } = claudeRenewalFixture(tokens, ["private-new"], (home) => {
    expect(home).toBe("/fixture/.claude");
    tokens["/fixture/.claude"] = "private-new";
  });
  const quotas = await read();
  expect(quotas.map(({ status, windows }) => [status, windows[0]?.used_percent])).toEqual([
    ["available", 30],
  ]);
  expect(requests).toEqual(["private-old", "private-new"]);
  expect(commands.map(([command, args]) => [command, ...args])).toEqual([
    [
      "claude",
      "-p",
      "/usage",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources",
      "",
    ],
  ]);
  expect(commands[0]?.[2]?.env).toBeUndefined();
  expect(JSON.stringify(quotas)).not.toContain("private-");
  await read(true);
  expect(commands).toHaveLength(1);
});

test("should never retry a replacement login with the previous account's renewed token", async () => {
  const tokens = { "/fixture/.claude": "first-expired" };
  const { read, commands, requests } = claudeRenewalFixture(tokens, ["first-renewed"], () => {
    tokens["/fixture/.claude"] = "first-renewed";
  });
  try {
    const now = Date.now();
    setSystemTime(new Date(now));
    expect((await read())[0]?.status).toBe("available");
    tokens["/fixture/.claude"] = "second-expired";
    setSystemTime(new Date(now + 70_000));
    expect((await read())[0]).toMatchObject({ status: "signed_out", windows: [] });
    expect(requests).toEqual(["first-expired", "first-renewed", "second-expired"]);
    expect(commands).toHaveLength(1);
  } finally {
    setSystemTime();
  }
});

test("should keep Claude signed out when renewal fails without starting the CLI on every poll", async () => {
  const outcomes: (() => void)[] = [
    () => {},
    () => {
      throw new Error("private missing binary");
    },
  ];
  try {
    for (const onRenew of outcomes) {
      setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { read, commands, requests } = claudeRenewalFixture(
        { "/fixture/.claude": "private-old" },
        [],
        onRenew,
      );
      const [quota] = await read();
      expect([quota?.status, quota?.windows]).toEqual(["signed_out", []]);
      expect(JSON.stringify(quota)).not.toContain("private");
      expect(requests).toEqual(["private-old"]);
      for (let minute = 2; minute <= 10; minute += 2) {
        setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, minute)));
        expect((await read())[0]?.status).toBe("signed_out");
      }
      expect(requests).toHaveLength(6);
      expect(commands).toHaveLength(1);
      await read(true);
      expect(commands).toHaveLength(2);
      setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 30)));
      await read();
      expect(commands).toHaveLength(3);
    }
  } finally {
    setSystemTime();
  }
});

test("should renew each Claude profile in its own directory and share one renewal per login", async () => {
  const tokens: Record<string, string> = {
    "/fixture/.claude": "private-default-old",
    "/accounts/work": "private-work-old",
    "/accounts/valid": "private-valid",
  };
  const { read, commands } = claudeRenewalFixture(
    tokens,
    ["private-default-new", "private-work-new", "private-valid"],
    (home) => {
      tokens[home] = tokens[home]?.replace("old", "new") ?? "";
    },
    () => [
      { provider: "claude", providerId: "default" },
      { provider: "claude", providerId: "same-login" },
      { provider: "claude", providerId: "work", home: "/accounts/work" },
      { provider: "claude", providerId: "valid", home: "/accounts/valid" },
    ],
  );
  expect((await read()).map(({ provider_id, status }) => [provider_id, status])).toEqual([
    ["default", "available"],
    ["same-login", "available"],
    ["work", "available"],
    ["valid", "available"],
  ]);
  expect(commands.map(([, , options]) => options?.env)).toEqual([
    undefined,
    {
      CLAUDE_CONFIG_DIR: "/accounts/work",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/accounts/work",
    },
  ]);
});

test("should not share a renewal between logins kept in different Claude Keychain entries", async () => {
  const service = (home: string) =>
    `Claude Code-credentials-${new Bun.CryptoHasher("sha256").update(home).digest("hex").slice(0, 8)}`;
  const tokens: Record<string, string> = { [service("/a")]: "a-old", [service("/b")]: "b-old" };
  const read = createTargetQuotaReader(
    {
      home: "/fixture",
      claudeHome: "/a",
      claudeSecureStorageHome: "/b",
      platform: "darwin",
      read: async () => {
        throw new Error("no credential file");
      },
      run: async (command, args, options) => {
        if (command === "claude") {
          const entry = service(options?.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? "/b");
          tokens[entry] = tokens[entry]?.replace("old", "new") ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        const accessToken = tokens[args[args.indexOf("-s") + 1] ?? ""];
        return {
          exitCode: 0,
          stdout: JSON.stringify({ claudeAiOauth: { accessToken } }),
          stderr: "",
        };
      },
      fetch: async (_url, { headers }) => {
        const token = new Headers(headers).get("Authorization");
        if (token === "Bearer a-new") return Response.json({ five_hour: { utilization: 11 } });
        if (token === "Bearer b-new") return Response.json({ five_hour: { utilization: 77 } });
        return new Response(null, { status: 401 });
      },
    },
    () => [{ provider: "claude" }, { provider: "claude", home: "/a" }],
  );
  expect((await read()).map(({ windows }) => windows[0]?.used_percent)).toEqual([77, 11]);
});

test.skipIf(process.platform === "win32")(
  "should renew through the real Claude command in the profile directory and stop waiting at the timeout",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "orc-quota-renewal-"));
    const path = process.env.PATH;
    try {
      const home = join(root, "work");
      mkdirSync(home);
      const credentials = (accessToken: string) =>
        JSON.stringify({ claudeAiOauth: { accessToken } });
      writeFileSync(join(home, ".credentials.json"), credentials("old"));
      writeFileSync(
        join(root, "claude"),
        `#!/bin/sh\nprintf '%s' '${credentials("new")}' > "$CLAUDE_CONFIG_DIR/.credentials.json"\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${root}:${path}`;
      const read = createTargetQuotaReader(
        {
          home: root,
          read: (file) => readFile(file, "utf8"),
          run: runQuotaCommand,
          fetch: async (_url, { headers }) =>
            new Headers(headers).get("Authorization") === "Bearer new"
              ? Response.json({ five_hour: { utilization: 30 } })
              : new Response(null, { status: 401 }),
        },
        () => [{ provider: "claude", home }],
      );
      expect((await read())[0]?.status).toBe("available");
      const started = performance.now();
      await expect(
        runQuotaCommand("sh", ["-c", "sleep 3; echo done"], { timeoutMs: 100 }),
      ).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(2000);
    } finally {
      process.env.PATH = path;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("should read each configured provider from its own directory", async () => {
  const paths: string[] = [];
  const reader = createTargetQuotaReader(
    {
      home: "fixture",
      read: async (path) => {
        paths.push(path);
        if (path.includes("signed-out")) throw new Error("private missing account");
        return JSON.stringify({ claudeAiOauth: { accessToken: "private-token" } });
      },
      fetch: async () =>
        Response.json({ five_hour: { utilization: 30 }, seven_day: { utilization: 60 } }),
    },
    () => [
      {
        provider: "claude",
        providerId: "claude-a",
        name: "Claude A",
        home: "/accounts/a",
      },
      {
        provider: "claude",
        providerId: "claude-b",
        name: "Claude B",
        home: "/accounts/signed-out",
      },
    ],
  );
  const quotas = await reader();
  expect(quotas.map((quota) => [quota.provider_id, quota.name, quota.status])).toEqual([
    ["claude-a", "Claude A", "available"],
    ["claude-b", "Claude B", "signed_out"],
  ]);
  expect(quotas[0]?.windows).toHaveLength(2);
  expect(quotas[1]?.windows).toHaveLength(0);
  expect(paths.some((path) => path.includes("signed-out"))).toBe(true);
  expect(JSON.stringify(quotas)).not.toContain("private-token");
});

test("should publish usage changes for new sessions and completed ledger writes", async () => {
  let events = 0;
  let wake: (() => void) | undefined;
  const indexed = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const unsubscribe = changes.subscribe(({ resources }) => {
    if (!resources.includes("usage")) return;
    events += 1;
    if (events >= 2) wake?.();
  });
  try {
    const adapter: SessionAdapter = {
      backend: "pi",
      minIntervalMs: 1,
      list: async () => [
        {
          backend: "pi",
          externalId: "watcher-usage",
          title: "watcher usage",
          status: "stopped",
          createdAt: new Date(),
          lastActivityAt: new Date(),
          usageVersion: USAGE_EVENT_VERSION,
          usage: async () => ({
            tokens: 7,
            model: "model-watcher",
            events: [
              {
                key: "request",
                ts: Date.now(),
                model: "model-watcher",
                inputTokens: 7,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                otherTokens: 0,
                estimated: false,
              },
            ],
          }),
        },
      ],
    };
    await runSync([adapter], { force: true });
    await Promise.race([indexed, Bun.sleep(3000)]);
    expect(events).toBeGreaterThanOrEqual(2);
    expect(
      getSqlite()
        .query<{ requests: number }, []>(
          `SELECT count(*) AS requests FROM usage_events e
           JOIN gateway_sessions s ON s.id = e.session_id
           WHERE s.runtime_session_id = 'watcher-usage'`,
        )
        .get()?.requests,
    ).toBe(1);
  } finally {
    unsubscribe();
  }
});

test("should preserve historical model/day rows when reindexing falls back to lifetime totals", () => {
  const sqlite = getSqlite();
  const now = Date.now();
  sqlite.run(
    "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES ('fallback-history', ?, 'codex', 'direct', ?)",
    [LIVE_CHAT_ID, Math.floor(now / 1000)],
  );
  const events = [100, 200].map((tokens, index) => ({
    key: `request-${index}`,
    ts: now - (120 - index) * 86_400_000,
    model: `model-${index}`,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    otherTokens: 0,
    estimated: false,
  }));
  writeSessionUsage(
    "fallback-history",
    "codex",
    { events, tokens: 300, model: "model-1" },
    USAGE_EVENT_VERSION - 1,
    now,
  );
  const rows = () =>
    sqlite
      .query<
        {
          model: string | null;
          ts: number;
          total_tokens: number;
          requests: number;
          estimated: number;
        },
        []
      >(
        "SELECT model, ts, total_tokens, requests, estimated FROM usage_events WHERE session_id = 'fallback-history' ORDER BY ts",
      )
      .all();
  const original = rows();
  expect(original).toHaveLength(2);
  writeSessionUsage("fallback-history", "codex", lifetimeUsage(300, now), USAGE_EVENT_VERSION, now);
  expect(rows()).toEqual(original);
  writeSessionUsage("fallback-history", "codex", lifetimeUsage(0, now), USAGE_EVENT_VERSION, now);
  expect(rows()).toEqual(original);
  writeSessionUsage("fallback-history", "codex", lifetimeUsage(500, now), USAGE_EVENT_VERSION, now);
  expect(rows().slice(0, 2)).toEqual(original);
  expect(rows()[2]).toMatchObject({ model: null, total_tokens: 200, requests: 1, estimated: 1 });
  writeSessionUsage("fallback-history", "codex", lifetimeUsage(500, now), USAGE_EVENT_VERSION, now);
  expect(rows()).toHaveLength(3);
  writeSessionUsage("fallback-history", "codex", lifetimeUsage(550, now), USAGE_EVENT_VERSION, now);
  expect(rows()[2]?.total_tokens).toBe(250);
  expect(rows().reduce((sum, row) => sum + row.total_tokens, 0)).toBe(550);
  expect(
    sqlite
      .query<{ model: string; usage_version: number }, []>(
        "SELECT model, usage_version FROM gateway_sessions WHERE id = 'fallback-history'",
      )
      .get(),
  ).toEqual({ model: "model-1", usage_version: USAGE_EVENT_VERSION });
});

test("should retain recorded consumption when a readable Claude or Codex transcript has no usable usage", () => {
  const sqlite = getSqlite();
  const now = Date.now();
  const scans = [
    { agent: "claude", usage: parseClaudeUsage("{broken transcript", now) },
    { agent: "codex", usage: parseCodexUsage("{broken transcript", 300, now) },
    { agent: "codex", usage: parseCodexUsage("", null, now) },
  ];
  for (const [index, scan] of scans.entries()) {
    const id = `unusable-history-${index}`;
    sqlite.run(
      "INSERT INTO gateway_sessions (id, chat_id, backend, mode, created_at) VALUES (?, ?, ?, 'direct', ?)",
      [id, LIVE_CHAT_ID, scan.agent, Math.floor(now / 1000)],
    );
    writeSessionUsage(
      id,
      scan.agent,
      {
        events: [
          {
            key: "known",
            ts: now - 120 * 86_400_000,
            model: "known-model",
            inputTokens: 300,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            otherTokens: 0,
            estimated: false,
          },
        ],
        tokens: 300,
        model: "known-model",
      },
      USAGE_EVENT_VERSION - 1,
      now,
    );
    const row = () =>
      sqlite
        .query<{ model: string; ts: number; requests: number; total_tokens: number }, [string]>(
          "SELECT model, ts, requests, total_tokens FROM usage_events WHERE session_id = ?",
        )
        .all(id);
    const original = row();
    writeSessionUsage(id, scan.agent, scan.usage, USAGE_EVENT_VERSION, now);
    expect(row()).toEqual(original);
  }
});

test("Claude report prices only observed extra usage and preserves the split through rollup", async () => {
  const db = getSqlite();
  db.run(
    "INSERT OR IGNORE INTO bridge_chats (id,platform,chat_id) VALUES (?, 'telegram','Imported')",
    [LIVE_CHAT_ID],
  );
  db.run(
    "INSERT INTO gateway_sessions (id,chat_id,backend,mode,runtime_session_id) VALUES ('bill-test',?,'claude','direct','bill-native')",
    [LIVE_CHAT_ID],
  );
  const start = Date.now() - 10000;
  const limit = (info: Record<string, unknown>) => ({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", ...info },
  });
  const message = (n: number, speed = "standard") => ({
    type: "assistant",
    timestamp: new Date(start + n * 1000).toISOString(),
    message: {
      id: `request-${n}`,
      model: "claude-opus-5-6[1m]",
      usage: { input_tokens: 1000, output_tokens: 100, speed },
    },
  });
  const usage = parseClaudeUsage(
    [
      message(0),
      limit({ overageStatus: "allowed" }),
      message(1),
      limit({ isUsingOverage: true }),
      message(2, "fast"),
      limit({ overageInUse: false }),
      message(3),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  writeSessionUsage("bill-test", "claude", usage);
  const report = async () =>
    UsageReportSchema.parse(
      await (
        await app.request("/api/usage/report?days=0&session_id=bill-test", { headers })
      ).json(),
    );
  const expected = {
    total_usd: 0.03,
    within_plan_usd: 0.012,
    extra_usage_usd: 0.012,
    unclassified_usd: 0.006,
    unpriced_requests: 0,
  };
  expect((await report()).cost).toEqual(expected);
  maintainUsageRetention(Date.now() + (USAGE_RAW_RETENTION_DAYS + 1) * 86400000);
  expect((await report()).cost).toEqual(expected);
  db.run(
    "INSERT INTO claude_limit_changes (runtime_id,observed_at,state,resets_at) VALUES ('bill-native',?,'extra_usage',?)",
    [start, Math.floor(start / 1000) + 1],
  );
  writeSessionUsage(
    "bill-test",
    "claude",
    parseClaudeUsage([message(0), message(2)].map((x) => JSON.stringify(x)).join("\n")),
  );
  const result = await report();
  expect(result.cost).toMatchObject({ extra_usage_usd: 0.006, unclassified_usd: 0.006 });
  expect(result.claude_limit?.state).toBe("extra_usage");
});
