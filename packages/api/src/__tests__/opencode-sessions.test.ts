import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRuntime, LOCAL_HOST } from "@orcai/core/exec-host";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { chatHistory } from "../sessions/chat-history.js";
import { opencodeAdapter, opencodeTranscriptBytes } from "../sessions/opencode.js";
import { readTranscriptBytes } from "../sessions/transcript.js";
import { loadTranscriptBytes } from "../sessions/transcript-source.js";

const dir = mkdtempSync(join(tmpdir(), "orc-opencode-"));
const dbPath = join(dir, "opencode.db");
const runtime = hostRuntime(LOCAL_HOST);

const db = new Database(dbPath);
db.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
db.run(
  "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)",
);
db.run(
  "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)",
);
db.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
db.run(
  "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
);
db.run(
  "INSERT INTO session VALUES ('ses_main', NULL, '/work/app', 'Fix login', 1000, 5000, 10, 20, 5)",
);
db.run(
  "INSERT INTO session VALUES ('ses_child', 'ses_main', '/work/app', 'Subagent', 1100, 1200, 0, 0, 0)",
);
db.run(
  "INSERT INTO session_v2 VALUES ('ses_v2', NULL, '/work/api', 'Migrate storage', 6000, 9000, 1, 2, 3)",
);
const message = (id: string, time: number, role: string) =>
  db.run("INSERT INTO message VALUES (?, 'ses_main', ?, ?)", [id, time, JSON.stringify({ role })]);
const part = (id: string, messageId: string, time: number, data: object) =>
  db.run("INSERT INTO part VALUES (?, ?, 'ses_main', ?, ?)", [
    id,
    messageId,
    time,
    JSON.stringify(data),
  ]);
message("msg_1", 2000, "user");
part("prt_1", "msg_1", 2000, { type: "text", text: "why does login fail?" });
part("prt_2", "msg_1", 2001, { type: "text", text: "injected", synthetic: true });
message("msg_2", 3000, "assistant");
part("prt_3", "msg_2", 3000, { type: "step-start" });
part("prt_4", "msg_2", 3001, { type: "reasoning", text: "check the handler" });
part("prt_5", "msg_2", 3002, {
  type: "tool",
  tool: "read",
  callID: "call_1",
  state: { status: "completed", input: { filePath: "/work/app/login.ts" }, output: "export {}" },
});
part("prt_6", "msg_2", 3003, { type: "text", text: "The token expires early." });
const v2Message = (id: string, type: string, seq: number, time: number, data: object) =>
  db.run("INSERT INTO session_message VALUES (?, 'ses_v2', ?, ?, ?, ?)", [
    id,
    type,
    seq,
    time,
    JSON.stringify(data),
  ]);
v2Message("msg_v2_1", "user", 1, 7000, {
  time: { created: 7000 },
  text: "why does search fail?",
  files: [],
});
v2Message("msg_v2_2", "user", 2, 7001, {
  time: { created: 7001 },
  text: "injected context",
  synthetic: true,
});
v2Message("msg_v2_3", "assistant", 3, 8000, {
  time: { created: 8000, completed: 8500 },
  agent: "build",
  content: [
    { type: "step-start" },
    { type: "reasoning", text: "check the index" },
    { type: "text", text: "Checking." },
    { type: "reasoning", text: "read " },
    { type: "reasoning", text: "logs" },
    {
      type: "tool",
      id: "call_v2",
      name: "shell",
      state: {
        status: "completed",
        input: { command: "rg search" },
        output: "2 matches",
      },
    },
    { type: "text", text: "The index is stale." },
  ],
});
v2Message("msg_v2_4", "compaction", 4, 8600, {
  time: { created: 8600 },
  model: { providerID: "bailian-cli", id: "deepseek-v4.1-flash" },
  tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 300, write: 0 } },
  summary: "compacted context",
});
db.close();

// A database from an OpenCode version that predates the v2 tables.
const legacyDbPath = join(dir, "legacy.db");
const legacyDb = new Database(legacyDbPath);
legacyDb.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
legacyDb.run(
  "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)",
);
legacyDb.run(
  "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)",
);
legacyDb.run(
  "INSERT INTO session VALUES ('ses_legacy', NULL, '/work/old', 'Old install', 1000, 2000, 4, 5, 6)",
);
legacyDb.run("INSERT INTO message VALUES ('msg_l1', 'ses_legacy', 1500, ?)", [
  JSON.stringify({ role: "user" }),
]);
legacyDb.run("INSERT INTO part VALUES ('prt_l1', 'msg_l1', 'ses_legacy', 1500, ?)", [
  JSON.stringify({ type: "text", text: "hello old world" }),
]);
legacyDb.close();

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("should list OpenCode sessions from both storage generations, newest first", async () => {
  const records = await opencodeAdapter(dbPath, runtime).list(new Map());
  expect(records).toEqual([
    {
      backend: "opencode",
      externalId: "ses_v2",
      title: "Migrate storage",
      cwd: "/work/api",
      status: "stopped",
      pendingHuman: false,
      createdAt: new Date(6000),
      lastActivityAt: new Date(9000),
      transcriptPath: dbPath,
      tokensUsed: 6,
      usageVersion: USAGE_EVENT_VERSION,
      usage: expect.any(Function),
    },
    {
      backend: "opencode",
      externalId: "ses_main",
      title: "Fix login",
      cwd: "/work/app",
      status: "stopped",
      pendingHuman: false,
      createdAt: new Date(1000),
      lastActivityAt: new Date(5000),
      transcriptPath: dbPath,
      tokensUsed: 35,
      usageVersion: USAGE_EVENT_VERSION,
      usage: expect.any(Function),
    },
    {
      backend: "opencode",
      externalId: "ses_child",
      parentId: "ses_main",
      title: "Subagent",
      cwd: "/work/app",
      status: "stopped",
      pendingHuman: false,
      createdAt: new Date(1100),
      lastActivityAt: new Date(1200),
      transcriptPath: dbPath,
      tokensUsed: null,
      usageVersion: USAGE_EVENT_VERSION,
      usage: expect.any(Function),
    },
  ]);
});

test("should list legacy-only OpenCode databases without v2 tables", async () => {
  const records = await opencodeAdapter(legacyDbPath, runtime).list(new Map());
  expect(records).toEqual([
    {
      backend: "opencode",
      externalId: "ses_legacy",
      title: "Old install",
      cwd: "/work/old",
      status: "stopped",
      pendingHuman: false,
      createdAt: new Date(1000),
      lastActivityAt: new Date(2000),
      transcriptPath: legacyDbPath,
      tokensUsed: 15,
      usageVersion: USAGE_EVENT_VERSION,
      usage: expect.any(Function),
    },
  ]);
});

test("should find the OpenCode database under XDG_DATA_HOME", async () => {
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(dir, "xdg");
  mkdirSync(join(dir, "xdg", "opencode"), { recursive: true });
  copyFileSync(legacyDbPath, join(dir, "xdg", "opencode", "opencode.db"));
  try {
    const records = await opencodeAdapter(undefined, runtime).list(new Map());
    expect(records.map((record) => record.externalId)).toEqual(["ses_legacy"]);
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
  }
});

test("should return no sessions when OpenCode is not installed", async () => {
  expect(await opencodeAdapter(join(dir, "missing.db"), runtime).list(new Map())).toEqual([]);
});

test("should report a session as running while OpenCode keeps writing its row", async () => {
  const livePath = join(dir, "live.db");
  const live = new Database(livePath);
  live.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
    model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER,
    tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)`);
  const now = Date.now();
  live.run(
    "INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES ('ses_live', '/work/live', 'Working now', ?, ?)",
    [now - 60_000, now],
  );
  live.run(
    "INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES ('ses_done', '/work/live', 'Finished', ?, ?)",
    [now - 600_000, now - 300_000],
  );
  live.close();
  const records = await opencodeAdapter(livePath, runtime).list(new Map());
  expect(
    records
      .map((record) => [record.externalId, record.status])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ).toEqual([
    ["ses_done", "stopped"],
    ["ses_live", "running"],
  ]);
});

test("should report an open OpenCode question as waiting, and nothing it cannot see", async () => {
  const askPath = join(dir, "ask.db");
  const ask = new Database(askPath);
  ask.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
  ask.run(
    "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)",
  );
  const now = Date.now();
  const session = (id: string, updated: number, parent: string | null = null) =>
    ask.run("INSERT INTO session VALUES (?, ?, '/work/ask', ?, ?, ?, 0, 0, 0)", [
      id,
      parent,
      id,
      updated - 1000,
      updated,
    ]);
  const tool = (sessionId: string, name: string, status: string) =>
    ask.run("INSERT INTO part VALUES (?, 'msg', ?, ?, ?)", [
      `prt_${sessionId}_${name}`,
      sessionId,
      now,
      JSON.stringify({
        type: "tool",
        tool: name,
        callID: "chatcmpl-tool-bdd081adfaa5b7f6",
        state: {
          status,
          input: { questions: [{ question: "Tabs or spaces?", header: "Indentation" }] },
          time: { start: now - 120_000 },
        },
      }),
    ]);
  session("ses_asking", now - 120_000);
  tool("ses_asking", "question", "running");
  session("ses_child_asking", now - 120_000, "ses_asking");
  tool("ses_child_asking", "question", "running");
  session("ses_answered", now - 120_000);
  tool("ses_answered", "question", "completed");
  session("ses_permission", now - 120_000);
  tool("ses_permission", "read", "running");
  session("ses_abandoned", now - 2 * 86_400_000);
  tool("ses_abandoned", "question", "running");
  ask.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
  ask.run(
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  const v2 = (id: string, name: string, status: string, data?: string) => {
    ask.run("INSERT INTO session_v2 VALUES (?, NULL, '/work/ask', ?, ?, ?, 0, 0, 0)", [
      id,
      id,
      now - 121_000,
      now - 120_000,
    ]);
    ask.run("INSERT INTO session_message VALUES (?, ?, 'assistant', 1, ?, ?)", [
      `msg_${id}`,
      id,
      now - 120_000,
      data ??
        JSON.stringify({
          content: [
            { type: "text", text: "Let me ask." },
            { type: "tool", id: "call_q", name, state: { status, input: { questions: [] } } },
          ],
        }),
    ]);
  };
  v2("ses_v2_asking", "question", "running");
  v2("ses_v2_answered", "question", "completed");
  v2("ses_v2_reading", "read", "running");
  v2("ses_v2_garbled", "question", "running", "not json");
  ask.close();
  const records = await opencodeAdapter(askPath, runtime).list(new Map());
  expect(
    Object.fromEntries(
      records.map((r) => [r.externalId, [r.status, r.pendingHuman, r.waitingFor ?? null]]),
    ),
  ).toEqual({
    ses_asking: ["running", true, { reason: "question", tool: null }],
    ses_child_asking: ["running", true, { reason: "question", tool: null }],
    ses_answered: ["stopped", false, null],
    ses_permission: ["stopped", false, null],
    ses_abandoned: ["stopped", false, null],
    ses_v2_asking: ["running", true, { reason: "question", tool: null }],
    ses_v2_answered: ["stopped", false, null],
    ses_v2_reading: ["stopped", false, null],
    ses_v2_garbled: ["stopped", false, null],
  });
});

test("should index OpenCode compaction requests instead of dropping their tokens", async () => {
  const records = await opencodeAdapter(dbPath, runtime).list(new Map());
  const v2 = records.find((record) => record.externalId === "ses_v2");
  const usage = await v2?.usage?.();
  expect(usage?.tokens).toBe(420);
  expect(usage?.model).toBe("bailian-cli/deepseek-v4.1-flash");
  expect(usage?.events).toEqual([
    {
      key: "msg_v2_4",
      ts: 8600,
      model: "bailian-cli/deepseek-v4.1-flash",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      otherTokens: 0,
      estimated: false,
    },
  ]);
});

test("should use OpenCode lifecycle columns, hide archived sessions and render shell turns", async () => {
  const modernPath = join(dir, "modern.db");
  const modern = new Database(modernPath);
  const now = Date.now();
  modern.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
    model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER,
    tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
    time_busy INTEGER, time_idle INTEGER, time_archived INTEGER)`);
  modern.run(
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  modern.run(
    "INSERT INTO session_v2 VALUES ('ses_busy', NULL, '/work/modern', 'Running long task', NULL, ?, ?, 0, 0, 0, 0, 0, ?, NULL, NULL)",
    [now - 600_000, now - 300_000, now - 1000],
  );
  modern.run(
    "INSERT INTO session_v2 VALUES ('ses_recent_idle', NULL, '/work/modern', 'Recently finished', NULL, ?, ?, 0, 0, 0, 0, 0, ?, ?, NULL)",
    [now - 60_000, now, now - 5000, now - 1000],
  );
  modern.run(
    "INSERT INTO session_v2 VALUES ('ses_archived', NULL, '/work/modern', 'Archived work', NULL, ?, ?, 0, 0, 0, 0, 0, NULL, NULL, ?)",
    [now - 60_000, now, now],
  );
  const v2 = (id: string, type: string, seq: number, time: number, data: object) =>
    modern.run("INSERT INTO session_message VALUES (?, 'ses_busy', ?, ?, ?, ?)", [
      id,
      type,
      seq,
      time,
      JSON.stringify(data),
    ]);
  v2("msg_shell", "shell", 1, now - 900_000, {
    shellID: "sh_1",
    command: "git status",
    status: "exited",
    exit: 0,
    output: { output: "On branch master", cursor: 16, size: 16, truncated: false },
  });
  v2("msg_synthetic_hidden", "synthetic", 2, now - 899_000, {
    text: "model-only synthetic prompt",
    description: "",
  });
  v2("msg_system", "system", 3, now - 898_000, {
    text: "model-facing instructions",
    description: "Instructions updated",
  });
  v2("msg_skill", "skill", 4, now - 897_000, {
    skill: "sk_review",
    name: "review",
    text: "skill instructions",
  });
  v2("msg_assistant_error", "assistant", 5, now - 896_000, {
    content: [{ type: "text", text: "Partial answer" }],
    error: { type: "provider", message: "overloaded" },
  });
  v2("msg_idle", "idle", 6, now - 895_000, {
    outcome: "failed",
    error: { type: "provider", message: "rate limited" },
  });
  v2("msg_switch", "agent-switched", 7, now - 894_000, {
    agent: "build",
    previous: "plan",
  });
  v2("msg_synthetic", "synthetic", 8, now - 893_000, {
    text: "subagent completion prompt",
    description: "Subagent finished",
  });
  modern.close();

  const records = await opencodeAdapter(modernPath, runtime).list(new Map());
  expect(
    records
      .map((record) => [record.externalId, record.status])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ).toEqual([
    ["ses_busy", "running"],
    ["ses_recent_idle", "stopped"],
  ]);
  const bytes = await loadTranscriptBytes(runtime, "opencode", modernPath, "ses_busy");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-modern-test", {});
  expect(page.turns).toEqual([
    {
      index: 0,
      role: "tool",
      time: new Date(now - 900_000).toISOString(),
      blocks: [
        {
          type: "tool_use",
          id: "sh_1",
          name: "shell",
          input: '{"command":"git status"}',
          result: "On branch master",
        },
      ],
    },
    {
      index: 1,
      role: "system",
      time: new Date(now - 898_000).toISOString(),
      blocks: [{ type: "text", text: "Instructions updated" }],
    },
    {
      index: 2,
      role: "system",
      time: new Date(now - 897_000).toISOString(),
      blocks: [{ type: "text", text: "Skill review" }],
    },
    {
      index: 3,
      role: "assistant",
      time: new Date(now - 896_000).toISOString(),
      outcome: "failed",
      blocks: [{ type: "text", text: "Partial answer" }],
    },
    {
      index: 4,
      role: "system",
      time: new Date(now - 896_000).toISOString(),
      blocks: [{ type: "text", text: "Error: overloaded" }],
    },
    {
      index: 5,
      role: "system",
      time: new Date(now - 895_000).toISOString(),
      blocks: [{ type: "text", text: "Error: rate limited" }],
    },
    {
      index: 6,
      role: "system",
      time: new Date(now - 894_000).toISOString(),
      blocks: [{ type: "text", text: "Switched agent from plan to build" }],
    },
    {
      index: 7,
      role: "system",
      time: new Date(now - 893_000).toISOString(),
      blocks: [{ type: "text", text: "Subagent finished" }],
    },
  ]);
});

test("should read a structured OpenCode tool error message", async () => {
  const line = {
    time: 9500,
    message: { role: "assistant" },
    parts: [
      {
        type: "tool",
        callID: "call_denied",
        tool: "bash",
        state: {
          status: "error",
          content: [],
          input: { command: "rm -rf ." },
          error: { type: "permission", message: "permission denied" },
        },
      },
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(line));
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-error-test", {});
  expect(chatHistory(page.turns, "opencode")[0]?.activity).toMatchObject([
    { type: "tool", id: "call_denied", result: "permission denied", isError: true },
  ]);
  expect(page.turns[0]?.blocks).toEqual([
    {
      type: "tool_use",
      id: "call_denied",
      isError: true,
      name: "bash",
      input: '{"command":"rm -rf ."}',
      result: "permission denied",
    },
  ]);
});

test("should render an OpenCode transcript with thinking, paired tool output and no synthetic text", async () => {
  const bytes = await loadTranscriptBytes(runtime, "opencode", dbPath, "ses_main");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-test", {});
  expect(page.turns).toEqual([
    {
      index: 0,
      role: "user",
      time: new Date(2000).toISOString(),
      blocks: [{ type: "text", text: "why does login fail?" }],
    },
    {
      index: 1,
      role: "assistant",
      time: new Date(3000).toISOString(),
      blocks: [
        { type: "thinking", text: "check the handler" },
        {
          type: "tool_use",
          id: "call_1",
          name: "read",
          input: '{"filePath":"/work/app/login.ts"}',
          result: "export {}",
        },
        { type: "text", text: "The token expires early." },
      ],
    },
  ]);
});

test("native OpenCode imports keep terminal outcomes separate from failed attempts", async () => {
  const path = join(dir, "outcomes.db");
  const source = new Database(path);
  source.run(
    "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
  );
  const rows = [
    ["user", { text: "edit" }],
    ["assistant", { content: [{ type: "text", text: "partial" }] }],
    ["idle", { outcome: "interrupted" }],
    ["user", { text: "retry" }],
    [
      "assistant",
      {
        content: [{ type: "text", text: "attempt" }],
        error: { type: "aborted", message: "Step interrupted" },
      },
    ],
    ["assistant", { content: [{ type: "text", text: "done" }] }],
    ["idle", { outcome: "succeeded" }],
    ["user", { text: "check" }],
    ["assistant", { content: [{ type: "text", text: "checking" }] }],
    ["idle", { outcome: "failed" }],
    ["user", { text: "stop" }],
    [
      "assistant",
      {
        content: [{ type: "reasoning", text: "read" }],
        error: { type: "aborted", message: "Step interrupted" },
      },
    ],
  ] as const;
  try {
    for (const [i, [type, data]] of rows.entries()) {
      source.run("INSERT INTO session_message VALUES (?, 'ses_outcomes', ?, ?, ?, ?)", [
        String(i),
        type,
        i,
        1000 * i,
        JSON.stringify(data),
      ]);
    }
  } finally {
    source.close();
  }
  const bytes = await opencodeTranscriptBytes(runtime, path, "ses_outcomes");
  const page = await readTranscriptBytes(bytes, "opencode", "oc-outcomes", {});
  const history = chatHistory(page.turns, "opencode");
  expect(history.flatMap((m) => (m.turn ? [m.turn.outcome] : []))).toEqual([
    "interrupted",
    "completed",
    "failed",
    "interrupted",
  ]);
  expect(history[1]?.content).toBe("partial");
  const partial = chatHistory(page.turns.slice(1, 2), "opencode")[0];
  expect(partial?.turn).toEqual({ startedAt: 1000, outcome: "interrupted" });
  const undated = page.turns.map((turn) => ({ ...turn, time: null }));
  expect(chatHistory(undated, "opencode")[1]?.turn?.outcome).toBe("interrupted");
});

test("should render a v2 OpenCode transcript with inline parts", async () => {
  const bytes = await loadTranscriptBytes(runtime, "opencode", dbPath, "ses_v2");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-v2-test", {});
  const reply = chatHistory(page.turns, "opencode")[1];
  expect(reply?.content).toBe("Checking.\nThe index is stale.");
  expect(reply?.activity).toMatchObject([
    { type: "thinking", text: "check the index", contentOffset: 0 },
    { type: "thinking", text: "read logs", contentOffset: 9 },
    { type: "tool", id: "call_v2" },
  ]);
  expect(page.turns).toEqual([
    {
      index: 0,
      role: "user",
      time: new Date(7000).toISOString(),
      blocks: [{ type: "text", text: "why does search fail?" }],
    },
    {
      index: 1,
      role: "assistant",
      time: new Date(8000).toISOString(),
      blocks: [
        { type: "thinking", text: "check the index" },
        { type: "text", text: "Checking." },
        { type: "thinking", text: "read " },
        { type: "thinking", text: "logs" },
        {
          type: "tool_use",
          id: "call_v2",
          name: "shell",
          input: '{"command":"rg search"}',
          result: "2 matches",
        },
        { type: "text", text: "The index is stale." },
      ],
    },
    {
      index: 2,
      role: "compaction",
      time: new Date(8600).toISOString(),
      blocks: [{ type: "text", text: "compacted context" }],
    },
  ]);
});

test("should render running and failed OpenCode compaction rows", async () => {
  const lines = [
    {
      time: 9100,
      message: { role: "compaction" },
      parts: [{ type: "compaction", status: "running" }],
    },
    {
      time: 9200,
      message: { role: "compaction" },
      parts: [
        {
          type: "compaction",
          status: "failed",
          error: { type: "compaction.failed", message: "provider rejected the summary" },
        },
      ],
    },
  ];
  const bytes = new TextEncoder().encode(lines.map((line) => JSON.stringify(line)).join("\n"));
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-compaction-test", {});
  expect(page.turns.map((turn) => [turn.role, turn.blocks])).toEqual([
    ["compaction", [{ type: "text", text: "Compacting context…" }]],
    ["compaction", [{ type: "text", text: "Compaction failed: provider rejected the summary" }]],
  ]);
});

test("should read an inline OpenCode tool result from state.content", async () => {
  const tool = (callID: string, content: unknown[]) => ({
    type: "tool",
    tool: "grep",
    callID,
    state: { status: "completed", input: { pattern: "x" }, content },
  });
  const line = {
    time: 9000,
    message: { role: "assistant" },
    parts: [
      tool("call_done", [{ type: "text", text: "2 matches" }]),
      tool("call_empty", []),
      {
        type: "tool",
        tool: "report",
        state: { status: "completed", output: { type: "report", message: "ok", rows: 2 } },
      },
      { type: "tool", tool: "read", state: { status: "completed", output: "    code\n" } },
      { type: "tool", tool: "run", state: { status: "error", output: "partial", error: "denied" } },
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(line));
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-inline-test", {});
  expect(page.turns[0]?.blocks).toEqual([
    {
      type: "tool_use",
      id: "call_done",
      name: "grep",
      input: '{"pattern":"x"}',
      result: "2 matches",
    },
    { type: "tool_use", id: "call_empty", name: "grep", input: '{"pattern":"x"}', result: "" },
    {
      type: "tool_use",
      name: "report",
      input: "",
      result: '{"type":"report","message":"ok","rows":2}',
    },
    { type: "tool_use", name: "read", input: "", result: "    code\n" },
    { type: "tool_use", name: "run", input: "", result: "denied\npartial", isError: true },
  ]);
});

test("should read a legacy transcript from a database without v2 tables", async () => {
  const bytes = await opencodeTranscriptBytes(runtime, legacyDbPath, "ses_legacy");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-legacy-test", {});
  expect(page.turns).toEqual([
    {
      index: 0,
      role: "user",
      time: new Date(1500).toISOString(),
      blocks: [{ type: "text", text: "hello old world" }],
    },
  ]);
});

test("should read OpenCode 2.5 session_part rows when inline content is empty", async () => {
  const partsPath = join(dir, "parts.db");
  const parts = new Database(partsPath);
  const now = Date.now();
  parts.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
  parts.run(
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  parts.run(
    "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))",
  );
  parts.run(
    "INSERT INTO session_v2 VALUES ('ses_parts', NULL, '/work/parts', 'Parts storage', ?, ?, 1, 2, 3)",
    [now - 4000, now - 1000],
  );
  parts.run("INSERT INTO session_message VALUES ('msg_user', 'ses_parts', 'user', 1, ?, ?)", [
    now - 3000,
    JSON.stringify({ text: "why did it fail?" }),
  ]);
  parts.run(
    "INSERT INTO session_message VALUES ('msg_assistant', 'ses_parts', 'assistant', 2, ?, ?)",
    [
      now - 2000,
      JSON.stringify({ content: [], model: { providerID: "bailian-cli", id: "qwen4" } }),
    ],
  );
  const part = (ordinal: number, time: number, data: Record<string, unknown>) =>
    parts.run(
      "INSERT INTO session_part VALUES ('msg_assistant', 'ses_parts', ?, ?, NULL, ?, ?, ?)",
      [ordinal, String(data.type), time, time, JSON.stringify(data)],
    );
  part(0, now - 1900, { type: "reasoning", text: "read the log" });
  part(1, now - 1800, {
    type: "tool",
    id: "call_part",
    name: "shell",
    state: { status: "completed", input: { command: "cat log" }, output: "bad config" },
  });
  part(2, now - 1700, { type: "text", text: "The config is stale." });
  parts.run(
    "INSERT INTO session_v2 VALUES ('ses_ask', NULL, '/work/parts', 'Waiting for input', ?, ?, 0, 0, 0)",
    [now - 4000, now - 1000],
  );
  parts.run("INSERT INTO session_message VALUES ('msg_ask', 'ses_ask', 'assistant', 1, ?, ?)", [
    now - 2000,
    JSON.stringify({ content: [] }),
  ]);
  parts.run("INSERT INTO session_part VALUES ('msg_ask', 'ses_ask', 0, 'tool', NULL, ?, ?, ?)", [
    now - 2000,
    now - 2000,
    JSON.stringify({
      type: "tool",
      id: "call_q",
      name: "question",
      state: { status: "running", input: { questions: [] } },
    }),
  ]);
  parts.run(
    "INSERT INTO session_v2 VALUES ('ses_empty', NULL, '/work/parts', NULL, ?, ?, 0, 0, 0)",
    [now - 4000, now - 1000],
  );
  part(3, now - 1600, {
    type: "tool",
    id: "call_child",
    name: "subagent",
    state: {
      status: "completed",
      input: {},
      metadata: { sessionID: "ses_child" },
      content: [{ type: "text", text: "Working in background" }],
    },
  });
  parts.run(
    "INSERT INTO session_message VALUES ('msg_result', 'ses_parts', 'synthetic', 3, ?, ?)",
    [
      now - 1500,
      JSON.stringify({
        metadata: { source: "subagent", childID: "ses_child", state: "completed" },
        text: '<background-result kind="subagent">\nLate child answer\n</background-result>',
      }),
    ],
  );
  parts.close();

  const bytes = await loadTranscriptBytes(runtime, "opencode", partsPath, "ses_parts");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-parts-test", {});
  expect(page.turns).toEqual([
    {
      index: 0,
      role: "user",
      time: new Date(now - 3000).toISOString(),
      blocks: [{ type: "text", text: "why did it fail?" }],
    },
    {
      index: 1,
      role: "assistant",
      time: new Date(now - 2000).toISOString(),
      blocks: [
        { type: "thinking", text: "read the log" },
        {
          type: "tool_use",
          id: "call_part",
          name: "shell",
          input: '{"command":"cat log"}',
          result: "bad config",
        },
        { type: "text", text: "The config is stale." },
        {
          type: "tool_use",
          id: "call_child",
          name: "subagent",
          input: "{}",
          result: "Late child answer",
        },
      ],
    },
  ]);

  const records = await opencodeAdapter(partsPath, runtime).list(new Map());
  expect(records.map((record) => record.externalId)).toEqual(["ses_parts", "ses_ask"]);
  const asking = records.find((record) => record.externalId === "ses_ask");
  expect(asking).toMatchObject({
    status: "running",
    pendingHuman: true,
    waitingFor: { reason: "question", tool: null },
  });

  const nested = new Database(partsPath);
  for (const [id, parent] of [
    ["ses_child", "ses_parts"],
    ["ses_leaf", "ses_child"],
    ["ses_other", "ses_ask"],
  ] as const) {
    nested.run("INSERT INTO session_v2 VALUES (?, ?, '/work/parts', ?, ?, ?, 0, 0, 0)", [
      id,
      parent,
      id,
      now - 4000,
      now - 2000,
    ]);
  }
  for (const [parent, id, text] of [
    ["ses_child", "ses_leaf", "Leaf answer"],
    ["ses_other", "ses_private", "Unrelated"],
  ] as const) {
    nested.run("INSERT INTO session_message VALUES (?, ?, 'synthetic', 1, ?, ?)", [
      id,
      parent,
      now - 1200,
      JSON.stringify({
        metadata: { source: "subagent", childID: id, state: "completed" },
        text: `<background-result kind="subagent">\n${text}\n</background-result>`,
      }),
    ]);
  }
  nested.close();
  const updated = await opencodeTranscriptBytes(runtime, partsPath, "ses_parts");
  const refreshed = await readTranscriptBytes(updated, "opencode", "nested-result", {});
  expect(refreshed.turns[1]?.blocks.at(-1)).toMatchObject({
    result: "Late child answer\n\nLeaf answer",
  });
});

test("should reject a session id that could escape the SQL literal", async () => {
  await expect(opencodeTranscriptBytes(runtime, dbPath, "x' OR '1'='1")).rejects.toThrow(
    /Malformed/,
  );
});
