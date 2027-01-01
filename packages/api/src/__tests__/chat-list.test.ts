import { afterEach, beforeEach, expect, test } from "bun:test";
import { getSqlite } from "@orcai/db/client";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
beforeEach(() => {
  app = setupTestApp();
});
afterEach(teardownTestApp);

test("authenticated chat listing exposes only summary identity for flat history deduplication", async () => {
  const current = crypto.randomUUID();
  const legacy = crypto.randomUUID();
  const corrupt = crypto.randomUUID();
  const insert = getSqlite().query(
    "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)",
  );
  insert.run(
    current,
    "Current chat",
    300,
    JSON.stringify({
      config: {
        agent: "claude",
        model: "default",
        system: "Private instructions",
        agentOptions: { token: "Private token" },
      },
      runtimeId: "native-id",
      runtimeModel: "qwen4-max",
      sourceId: "source-id",
      cwd: "/private",
      host: "remote-a",
      messages: [{ content: "Private message" }],
    }),
  );
  insert.run(legacy, "Legacy chat", 200, "{}");
  insert.run(corrupt, "Corrupt chat", 100, "broken-json");
  const response = await req(app, "GET", "/chat/threads");
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toEqual({
    threads: [
      {
        id: current,
        title: "Current chat",
        updatedAt: 300,
        running: false,
        workingChildren: 0,
        waitingChildren: 0,
        agent: "claude",
        runtimeId: "native-id",
        runtimeModel: "qwen4-max",
        model: "default",
        sourceId: "source-id",
        host: "remote-a",
        projectId: null,
        spawnedFrom: null,
      },
      {
        id: legacy,
        title: "Legacy chat",
        updatedAt: 200,
        running: false,
        workingChildren: 0,
        waitingChildren: 0,
        agent: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
      },
      {
        id: corrupt,
        title: "Corrupt chat",
        updatedAt: 100,
        running: false,
        workingChildren: 0,
        waitingChildren: 0,
        agent: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
      },
    ],
  });
  expect(JSON.stringify(body)).not.toContain("Private");
  expect(JSON.stringify(body)).not.toContain("/private");
});

test("chat summary metadata does not bypass API authentication", async () => {
  const response = await app.request("/api/chat/threads");
  expect(response.status).toBe(401);
});

test("a chat whose session was hidden leaves the list unless hidden sessions are asked for", async () => {
  const sqlite = getSqlite();
  sqlite
    .prepare(
      "INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, title, status, created_at, hidden_at) VALUES ('hidrow', '__live-sessions__', 'claude', 'direct', 'native-hid', 'Hidden', 'stopped', 1790000000, 1790000001)",
    )
    .run();
  const id = crypto.randomUUID();
  sqlite
    .query("INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, 1, ?)")
    .run(id, "Hidden chat", JSON.stringify({ sourceId: "hidrow" }));
  const ids = async (query: string) =>
    (
      (await (await req(app, "GET", `/chat/threads${query}`)).json()).threads as { id: string }[]
    ).map((thread) => thread.id);
  expect(await ids("")).not.toContain(id);
  expect(await ids("?include_hidden=true")).toContain(id);
});

test("a chat hidden directly leaves the list unless hidden sessions are asked for", async () => {
  const sqlite = getSqlite();
  const id = crypto.randomUUID();
  sqlite
    .query("INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, 1, ?)")
    .run(id, "Hidden chat", JSON.stringify({ hidden: true }));
  const ids = async (query: string) =>
    (
      (await (await req(app, "GET", `/chat/threads${query}`)).json()).threads as { id: string }[]
    ).map((thread) => thread.id);
  expect(await ids("")).not.toContain(id);
  expect(await ids("?include_hidden=true")).toContain(id);
});

test("every saved chat is listed, not only the newest hundred", async () => {
  const insert = getSqlite().query(
    "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, '{}')",
  );
  for (let index = 0; index < 105; index++) insert.run(crypto.randomUUID(), `Chat ${index}`, index);
  const body = await (await req(app, "GET", "/chat/threads")).json();
  expect(body.threads).toHaveLength(105);
});

test("process-only native discoveries are identifiable until their transcript is indexed", async () => {
  const sqlite = getSqlite();
  const insert = sqlite.query(`INSERT INTO gateway_sessions
    (id, chat_id, backend, mode, runtime_session_id, title, status, created_at, transcript_path)
    VALUES (?, '__live-sessions__', ?, 'direct', ?, ?, ?, 1790000000, ?)`);
  insert.run(
    "claude-process",
    "claude",
    "claude-process-native",
    "Discovered Claude",
    "idle",
    null,
  );
  insert.run(
    "codex-recorded",
    "codex",
    "codex-recorded-native",
    "Indexed Codex",
    "stopped",
    "/fixtures/codex.jsonl",
  );
  insert.run(
    "cursor-recorded",
    "cursor",
    "cursor-recorded-native",
    "Cursor history",
    "stopped",
    null,
  );
  const response = await req(app, "GET", "/sessions/live?active=false");
  expect(response.status).toBe(200);
  const { sessions } = await response.json();
  expect(sessions.find((row: { id: string }) => row.id === "claude-process")).toHaveProperty(
    "transcript_pending",
    true,
  );
  for (const id of ["codex-recorded", "cursor-recorded"]) {
    const row = sessions.find((row: { id: string }) => row.id === id);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("transcript_pending");
  }
});

test("the chat list says which chats failed or were cut off", async () => {
  const insert = getSqlite().query(
    "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, 1, ?)",
  );
  for (const status of ["failed", "interrupted", "stopped", "completed"])
    insert.run(crypto.randomUUID(), status, JSON.stringify({ turn: { status } }));
  const { threads } = await (await req(app, "GET", "/chat/threads")).json<{
    threads: { title: string; outcome?: string }[];
  }>();
  expect(Object.fromEntries(threads.map((thread) => [thread.title, thread.outcome]))).toEqual({
    failed: "failed",
    interrupted: "interrupted",
    stopped: undefined,
    completed: undefined,
  });
});
