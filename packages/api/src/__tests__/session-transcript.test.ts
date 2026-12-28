import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSqlite } from "@orcai/db/client";
import type { createApp } from "../server.js";
import { runSync, tokensSettled } from "../session-watcher.js";
import { chatHistory } from "../sessions/chat-history.js";
import { claudeAdapter } from "../sessions/claude.js";
import { findRg } from "../sessions/search.js";
import { parseTranscriptContent, readTranscript } from "../sessions/transcript.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
const root = mkdtempSync(join(tmpdir(), "orc-transcripts-"));
const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");

test("native edits retain whole inputs across providers while unrelated and oversized tools stay bounded", async () => {
  const oldString = Array.from({ length: 160 }, (_, i) => `const item${i} = ${i};`).join("\n");
  const edit = {
    filePath: "index.ts",
    oldString,
    newString: oldString.replace("item3 = 3", "item3 = 4"),
  };
  const patch = [
    "*** Begin Patch",
    "*** Update File: index.ts",
    "@@",
    oldString,
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  const native = (tool: string, input: unknown) => ({
    message: { role: "assistant" },
    parts: [{ type: "tool", tool, state: { input, status: "completed", output: "ok" } }],
  });
  const read = async (agent: string, lines: object[]) => {
    const turns = await parseTranscriptContent(jsonl(lines), agent, crypto.randomUUID(), "1");
    return chatHistory(turns, agent).flatMap(
      (m) => m.activity?.flatMap((a) => (a.type === "tool" ? [a.input] : [])) ?? [],
    );
  };
  const [file, command, mcp, large, dense] = await read("opencode", [
    native("edit", edit),
    native("bash", edit),
    native("mcp__ext__edit", edit),
    native("write", { filePath: "huge.ts", content: "a".repeat(30000) }),
    native("edit", {
      filePath: "dense.txt",
      oldString: "a\n".repeat(1000),
      newString: "b\n".repeat(1000),
    }),
  ]);
  expect(file).toBe(JSON.stringify(edit));
  for (const preview of [command, mcp, large, dense]) expect(preview).toMatch(/more characters\]$/);
  expect(
    await read("claude", [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Edit", input: edit }] },
      },
    ]),
  ).toEqual([JSON.stringify(edit)]);
  expect(
    await read("codex", [
      {
        type: "response_item",
        payload: { type: "custom_tool_call", name: "apply_patch", input: patch },
      },
    ]),
  ).toEqual([patch]);
});

test("Codex abort applies to the answer before a paired tool result, never to the next turn", async () => {
  const message = (role: string, text: string) => ({
    type: "response_item",
    payload: { type: "message", role, content: [{ text }] },
  });
  const content = jsonl(
    [
      message("user", "first"),
      message("assistant", "checking"),
      { type: "response_item", payload: { type: "function_call", name: "read", call_id: "r" } },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "r", output: "ok" },
      },
      { type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } },
      message("user", "second"),
      message("assistant", "done"),
    ].map((item, i) => ({ ...item, timestamp: new Date(1000 * i).toISOString() })),
  );
  const turns = await parseTranscriptContent(content, "codex", crypto.randomUUID(), "1");
  expect(chatHistory(turns, "codex").flatMap((m) => (m.turn ? [m.turn.outcome] : []))).toEqual([
    "interrupted",
    "completed",
  ]);
});

test("Claude transcript keeps the answer when a tool has no input or result content", async () => {
  const content = jsonl([
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "incomplete", name: "Read" }] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "incomplete", is_error: true }] },
    },
    { type: "assistant", message: { content: "Recovered" } },
  ]);
  const turns = await parseTranscriptContent(content, "claude", crypto.randomUUID(), "1");
  expect(turns.flatMap((turn) => turn.blocks)).toMatchObject([
    { type: "tool_use", input: "", result: "" },
    { type: "text", text: "Recovered" },
  ]);
});

const CLAUDE_ID = "22222222-aaaa-bbbb-cccc-000000000001";
const claudeLines = [
  { type: "summary", summary: "ignored" },
  { type: "user", isMeta: true, message: { content: "meta ignored" } },
  {
    type: "user",
    timestamp: "2026-09-30T10:00:00Z",
    message: { content: "<system-reminder>be terse</system-reminder>" },
  },
  {
    type: "user",
    timestamp: "2026-09-30T10:00:01Z",
    message: {
      content: [{ type: "text", text: "why does the needle-abc test flake?" }],
    },
  },
  {
    type: "assistant",
    timestamp: "2026-09-30T10:00:02Z",
    message: {
      id: "m1",
      content: [{ type: "text", text: "Let me look." }],
      usage: { output_tokens: 5 },
    },
  },
  {
    type: "assistant",
    message: {
      id: "m1",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "bun test" },
        },
      ],
      usage: { output_tokens: 5 },
    },
  },
  {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", is_error: true, content: "3 pass 1 fail" },
      ],
    },
  },
  {
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "ghost", content: "orphan output" }],
    },
  },
  {
    type: "assistant",
    message: {
      id: "m2",
      content: [{ type: "text", text: "A race in the watcher." }],
    },
  },
];

beforeAll(async () => {
  app = setupTestApp();
  const projects = join(root, "projects", "-tmp-repo");
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${CLAUDE_ID}.jsonl`), jsonl(claudeLines));
  const desktop = join(root, "desktop", "o", "u");
  mkdirSync(desktop, { recursive: true });
  writeFileSync(
    join(desktop, "local_a.json"),
    JSON.stringify({
      cliSessionId: CLAUDE_ID,
      cwd: "/tmp/repo",
      title: "Flaky needle-abc investigation",
      createdAt: 1_780_000_000_000,
      lastActivityAt: 1_780_000_100_000,
    }),
  );
  writeFileSync(
    join(desktop, "local_b.json"),
    JSON.stringify({
      cliSessionId: "no-transcript-session",
      cwd: "/tmp/elsewhere",
      title: "No transcript here",
      createdAt: 1_780_000_000_000,
      lastActivityAt: 1_780_000_000_000,
    }),
  );
  await runSync(
    [
      claudeAdapter({
        registry: join(root, "none"),
        desktop: join(root, "desktop"),
        projects: join(root, "projects"),
      }),
    ],
    { force: true },
  );
  await tokensSettled();
  process.env.ORC_SESSION_SEARCH_ROOTS = join(root, "projects");
});

afterAll(() => {
  delete process.env.ORC_SESSION_SEARCH_ROOTS;
  teardownTestApp();
  // Windows keeps a just-closed fs.watch handle on the directory for a moment.
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

describe("transcript readers", () => {
  test("claude: merges one response across lines, drops meta, marks reminders and tool results", async () => {
    const page = await readTranscript(
      join(root, "projects", "-tmp-repo", `${CLAUDE_ID}.jsonl`),
      "claude",
      {
        q: "race",
      },
    );
    expect(page.turns.map((t) => t.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    const assistant = page.turns[2];
    expect(assistant?.blocks.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(assistant?.blocks[1]).toMatchObject({
      type: "tool_use",
      name: "Bash",
      result: "3 pass 1 fail",
      isError: true,
    });
    expect(page.turns[3]?.blocks[0]).toMatchObject({
      type: "tool_result",
      text: "orphan output",
    });
    expect(page.matches).toEqual([4]);
  });

  test("claude: pages with offset and limit", async () => {
    const path = join(root, "projects", "-tmp-repo", `${CLAUDE_ID}.jsonl`);
    const page = await readTranscript(path, "claude", { offset: 2, limit: 2 });
    expect(page).toMatchObject({ total: 5, offset: 2 });
    expect(page.turns.map((t) => t.index)).toEqual([2, 3]);
  });

  test("codex: native reads replace the exec wrapper once and keep its output", async () => {
    const path = join(root, "native-read.jsonl");
    const call = { type: "custom_tool_call", name: "exec", input: "wrapper", call_id: "outer" };
    const item = {
      type: "CommandExecution",
      id: "inner",
      status: "failed",
      parsed_cmd: [{ type: "read", path: "src/a.ts", cmd: "cat src/a.ts" }],
    };
    const output = { type: "custom_tool_call_output", call_id: "outer", output: "hello" };
    const event = { type: "event_msg", payload: { type: "item_completed", item } };
    const first = { type: "response_item", payload: call };
    const last = { type: "response_item", payload: output };
    writeFileSync(
      path,
      jsonl([
        first,
        event,
        last,
        { ...first, payload: { ...call, call_id: "mixed" } },
        event,
        event,
        { ...last, payload: { ...output, call_id: "mixed" } },
      ]),
    );
    const page = await readTranscript(path, "codex");
    const tools = page.turns.flatMap((t) => t.blocks).filter((b) => b.type === "tool_use");
    expect(tools.map((t) => t.name)).toEqual(["read_file", "exec"]);
    expect(tools[0]).toMatchObject({ id: "outer", result: "hello", isError: true });
    expect(tools[0]?.input).toContain("src/a.ts");
  });

  test("codex: restores separate reads inside a batch without mislabeling a mixed command", async () => {
    const path = join(root, "batch.jsonl");
    const call = (id: string) => ({
      type: "response_item",
      payload: { type: "custom_tool_call", name: "exec", input: "group", call_id: id },
    });
    const done = (id: string) => ({
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: id, output: "group result" },
    });
    const command = (id: string, type = "read") => ({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id,
          parsed_cmd: [{ type, path: id, cmd: "demo" }],
          aggregated_output: `${id} result`,
          exit_code: id === "b" ? 1 : 0,
        },
      },
    });
    writeFileSync(
      path,
      jsonl([
        call("pair"),
        command("a"),
        command("b"),
        done("pair"),
        call("mixed"),
        command("c"),
        command("d", "unknown"),
        done("mixed"),
        call("edit"),
        command("before-edit"),
        { type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange" } } },
        done("edit"),
        call("batch-edit"),
        command("first-read"),
        command("second-read"),
        { type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange" } } },
        done("batch-edit"),
        call("single"),
        command("single-read"),
        done("single"),
        command("late"),
      ]),
    );
    const tools = (await readTranscript(path, "codex")).turns
      .flatMap((t) => t.blocks)
      .filter((b) => b.type === "tool_use");
    expect(tools.filter((t) => t.isError).map((t) => t.id)).toEqual(["b"]);
    expect(tools.map((t) => [t.name, t.result])).toEqual([
      ["read_file", "a result"],
      ["read_file", "b result"],
      ["exec", "group result"],
      ["read_file", "c result"],
      ["exec", "group result"],
      ["read_file", "before-edit result"],
      ["exec", "group result"],
      ["read_file", "first-read result"],
      ["read_file", "second-read result"],
      ["read_file", "single-read result"],
      ["read_file", "late result"],
    ]);
  });

  test("claude: a compact summary does not create a user prompt between tool calls", async () => {
    const path = join(root, "compact.jsonl");
    writeFileSync(
      path,
      jsonl([
        { type: "user", message: { content: "Start" } },
        { type: "user", isCompactSummary: true, message: { content: "Summary" } },
        { type: "assistant", message: { content: "Done" } },
      ]),
    );
    const page = await readTranscript(path, "claude");
    expect(page.turns.map((t) => t.role)).toEqual(["user", "compaction", "assistant"]);
  });

  test("codex: skips developer messages, keeps calls, outputs and summaries", async () => {
    const path = join(root, "rollout.jsonl");
    writeFileSync(
      path,
      jsonl([
        { type: "session_meta", payload: { id: "x" } },
        {
          timestamp: "t1",
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "sys" }],
          },
        },
        {
          timestamp: "t2",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "review the diff" }],
          },
        },
        {
          timestamp: "t3",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [{ text: "thinking about it" }],
          },
        },
        {
          timestamp: "t4",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "c1",
            name: "shell",
            arguments: '{"cmd":"git diff"}',
          },
        },
        {
          timestamp: "t5",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "c1",
            output: "diff --git a b",
          },
        },
        {
          timestamp: "t6",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "found a bug" }],
          },
        },
      ]),
    );
    const page = await readTranscript(path, "codex", { q: "bug" });
    expect(page.turns.map((t) => [t.role, t.blocks[0]?.type])).toEqual([
      ["user", "text"],
      ["assistant", "thinking"],
      ["assistant", "tool_use"],
      ["assistant", "text"],
    ]);
    expect(page.turns[2]?.blocks[0]).toMatchObject({
      type: "tool_use",
      result: "diff --git a b",
    });
    expect(page.matches).toEqual([3]);
  });

  test("codex: a wrapped injected block is a system turn, plain user text is not", async () => {
    const path = join(root, "rollout-system.jsonl");
    writeFileSync(
      path,
      jsonl([
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<recommended_plugins>\nBox\n</recommended_plugins>",
              },
            ],
          },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "use a < b and c > d" }],
          },
        },
      ]),
    );
    const page = await readTranscript(path, "codex");
    expect(page.turns.map((t) => t.role)).toEqual(["system", "user"]);
  });

  test("codex: a spawned subagent shows only its own history, not the inherited parent turn", async () => {
    const path = join(root, "rollout-subagent.jsonl");
    writeFileSync(
      path,
      jsonl([
        { type: "session_meta", payload: { id: "child", subagent_history_start_ordinal: 4 } },
        { type: "session_meta", payload: { id: "parent" } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "spawn a helper" }],
          },
        },
        {
          type: "response_item",
          payload: { type: "function_call", name: "spawn_agent", arguments: "{}", call_id: "c1" },
        },
        {
          type: "response_item",
          payload: { type: "custom_tool_call", name: "exec", input: "cat math.js", call_id: "c2" },
        },
        {
          type: "response_item",
          payload: { type: "custom_tool_call_output", call_id: "c2", output: "2 exports" },
        },
      ]),
    );
    const page = await readTranscript(path, "codex");
    expect(page.turns.flatMap((t) => t.blocks)).toEqual([
      { type: "tool_use", name: "exec", input: "cat math.js", id: "c2", result: "2 exports" },
    ]);
  });

  test("cursor: strips the query and timestamp wrappers", async () => {
    const path = join(root, "cursor.jsonl");
    writeFileSync(
      path,
      jsonl([
        {
          role: "user",
          message: {
            content: [
              {
                type: "text",
                text: "<timestamp>Mon</timestamp>\n<user_query>\nbuild it\n</user_query>",
              },
            ],
          },
        },
        {
          role: "assistant",
          message: { content: [{ type: "text", text: "done" }] },
        },
      ]),
    );
    const page = await readTranscript(path, "cursor");
    expect(page.turns[0]?.blocks[0]).toEqual({
      type: "text",
      text: "build it",
    });
    expect(page.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
  });
});

describe("ripgrep lookup", () => {
  test("falls back to known install locations when PATH has no rg", () => {
    const fake = join(root, "fake-rg");
    writeFileSync(fake, "#!/bin/sh\n");
    const path = process.env.PATH;
    process.env.PATH = join(root, "empty-bin");
    try {
      expect(findRg([fake])).toBe(fake);
      expect(findRg([join(root, "missing-rg")])).toBeNull();
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("transcript and search routes", () => {
  const rowFor = async (sessionId: string) => {
    const res = await req(app, "GET", "/sessions/live?active=false&limit=100");
    const sessions = (await res.json()).sessions as {
      id: string;
      session_id: string;
    }[];
    return sessions.find((s) => s.session_id === sessionId);
  };

  test("GET /sessions/live/{id}/transcript returns turns", async () => {
    const row = await rowFor(CLAUDE_ID);
    const res = await req(app, "GET", `/sessions/live/${row?.id}/transcript?q=needle`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(5);
    expect(body.matches).toEqual([1]);
    expect(body.turns[1].blocks[0].text).toContain("needle-abc");
  });

  test("a job session reads its discovered transcript only on the same host", async () => {
    const db = getSqlite();
    db.exec("SAVEPOINT job_session");
    try {
      db.run(
        "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role,runtime_session_id) VALUES('jobtwn','claude','job','/tmp','Job run','__task-loop__','stopped','worker',?)",
        [CLAUDE_ID],
      );
      const res = await req(app, "GET", "/sessions/live/jobtwn/transcript");
      expect(res.status).toBe(200);
      expect((await res.json()).total).toBe(5);
      const review = db.prepare(`INSERT INTO gateway_sessions
        (id,backend,mode,chat_id,status,role,runtime_session_id,execution_host)
        VALUES (?, 'claude-cli','agent:claude-cli','__task-loop__','stopped','reviewer',?,?)`);
      review.run("local-review", CLAUDE_ID, null);
      review.run("remote-review", CLAUDE_ID, "remote");
      const local = await req(app, "GET", "/sessions/live/local-review/transcript");
      expect(local.status).toBe(200);
      expect((await local.json()).turns[1].blocks[0].text).toContain("needle-abc");
      const remote = await req(app, "GET", "/sessions/live/remote-review/transcript");
      expect(remote.status).toBe(404);
      const search = "/sessions/live/search?q=needle-abc";
      expect((await (await req(app, "GET", search)).json()).hits).toEqual([]);
      const included = await req(app, "GET", `${search}&include_hidden=true`);
      expect((await included.json()).hits).toMatchObject([
        { session_id: CLAUDE_ID, automatic: true, hidden: true },
      ]);
    } finally {
      db.exec("ROLLBACK TO job_session; RELEASE job_session");
    }
  });

  test("a session with no transcript is a 404", async () => {
    const row = await rowFor("no-transcript-session");
    expect((await req(app, "GET", `/sessions/live/${row?.id}/transcript`)).status).toBe(404);
    expect((await req(app, "GET", "/sessions/live/nope/transcript")).status).toBe(404);
  });

  test("search merges title hits with transcript hits and ranks them", async () => {
    const res = await req(app, "GET", "/sessions/live/search?q=needle-abc");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hits).toHaveLength(1);
    expect(body.hits[0]).toMatchObject({
      session_id: CLAUDE_ID,
      name: "Flaky needle-abc investigation",
    });
    expect(body.hits[0].matched).toContain("title");
    if (Bun.which("rg")) {
      expect(body.rg).toBe(true);
      expect(body.hits[0].matched).toContain("transcript");
      expect(body.hits[0].snippets[0]).toContain("needle-abc");
    }
  });

  test("a transcript-only match still finds the session", async () => {
    if (!Bun.which("rg")) return;
    const body = await (
      await req(app, "GET", "/sessions/live/search?q=race in the watcher")
    ).json();
    expect(body.hits.map((h: { session_id: string }) => h.session_id)).toEqual([CLAUDE_ID]);
    expect(body.hits[0].matched).toEqual(["transcript"]);
  });

  test("a one-character query is rejected", async () => {
    expect((await req(app, "GET", "/sessions/live/search?q=a")).status).toBe(400);
  });
});
