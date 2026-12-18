import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { ChatStore, installChat } from "../chat.js";

test("chat summaries retain identity without exposing content and tolerate legacy or corrupt JSON", () => {
  const db = new Database(":memory:");
  installChat(db);
  const insert = db.query(
    "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)",
  );
  try {
    insert.run(
      "current",
      "Current chat",
      40,
      JSON.stringify({
        config: { agent: "codex", model: "default", system: "Private instructions" },
        runtimeId: "native-session",
        runtimeModel: "gpt-5.4",
        sourceId: "source-session",
        cwd: "/private",
        host: "remote-a",
        spawnedBy: { sessionId: "parent-chat", at: 1, notify: false },
        messages: [{ content: "Private message" }],
      }),
    );
    insert.run("legacy", "Legacy chat", 30, '{"host":null}');
    insert.run("corrupt", "Corrupt chat", 20, "{broken-json");
    insert.run(
      "wrong-types",
      "Wrong types",
      10,
      JSON.stringify({
        config: { agent: 42, model: 99 },
        runtimeId: ["not-a-string"],
        runtimeModel: { bad: true },
        sourceId: { id: "not-a-string" },
        host: 42,
        spawnedBy: { sessionId: 42 },
      }),
    );
    const summaries = new ChatStore(db).list();
    expect(summaries).toEqual([
      {
        id: "current",
        title: "Current chat",
        updatedAt: 40,
        assistantId: null,
        agent: "codex",
        backend: null,
        runtimeId: "native-session",
        runtimeModel: "gpt-5.4",
        model: "default",
        sourceId: "source-session",
        host: "remote-a",
        projectId: null,
        spawnedFrom: "parent-chat",
        resumed: 0,
      },
      {
        id: "legacy",
        title: "Legacy chat",
        updatedAt: 30,
        assistantId: null,
        agent: null,
        backend: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
      {
        id: "corrupt",
        title: "Corrupt chat",
        updatedAt: 20,
        assistantId: null,
        agent: null,
        backend: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
      {
        id: "wrong-types",
        title: "Wrong types",
        updatedAt: 10,
        assistantId: null,
        agent: null,
        backend: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
    ]);
    expect(JSON.stringify(summaries)).not.toContain("Private");
  } finally {
    db.close();
  }
});

test("chat summaries list every chat newest first when stored data is malformed", () => {
  const db = new Database(":memory:");
  installChat(db);
  try {
    const insert = db.query(
      "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)",
    );
    for (let index = 0; index < 105; index++)
      insert.run(`chat-${index}`, `Chat ${index}`, index, "not-json");
    const summaries = new ChatStore(db).list();
    expect(summaries).toHaveLength(105);
    expect(summaries[0]?.updatedAt).toBe(104);
    expect(summaries[104]?.updatedAt).toBe(0);
    expect(
      summaries.every(
        (summary) =>
          summary.agent === null &&
          summary.runtimeId === null &&
          summary.sourceId === null &&
          summary.host === null &&
          summary.projectId === null,
      ),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("chat summaries retain host identity for equal runtime IDs on different execution hosts", () => {
  const db = new Database(":memory:");
  installChat(db);
  try {
    const insert = db.query(
      "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)",
    );
    for (const [index, host] of ["host-a", "host-b"].entries()) {
      insert.run(
        `chat-${host}`,
        host,
        index,
        JSON.stringify({
          config: { agent: "codex" },
          runtimeId: "same-native-id",
          sourceId: null,
          host,
        }),
      );
    }
    expect(new ChatStore(db).list()).toEqual([
      {
        id: "chat-host-b",
        title: "host-b",
        updatedAt: 1,
        assistantId: null,
        agent: "codex",
        backend: null,
        runtimeId: "same-native-id",
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: "host-b",
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
      {
        id: "chat-host-a",
        title: "host-a",
        updatedAt: 0,
        assistantId: null,
        agent: "codex",
        backend: null,
        runtimeId: "same-native-id",
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: "host-a",
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
    ]);
  } finally {
    db.close();
  }
});

test("chat summaries expose project but not the working folder", () => {
  const db = new Database(":memory:");
  installChat(db);
  try {
    const insert = db.query(
      "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      "assigned",
      "Assigned chat",
      2,
      JSON.stringify({
        config: { agent: "codex" },
        projectId: "proj-shop",
        spawnedFrom: null,
        resumed: 0,
        cwd: "/srv/shop",
        messages: [{ content: "Private message" }],
      }),
    );
    insert.run(
      "unassigned",
      "Unassigned chat",
      1,
      JSON.stringify({ config: { agent: "codex" }, cwd: "/srv/scratch" }),
    );
    const summaries = new ChatStore(db).list();
    expect(summaries).toEqual([
      {
        id: "assigned",
        title: "Assigned chat",
        updatedAt: 2,
        assistantId: null,
        agent: "codex",
        backend: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: "proj-shop",
        spawnedFrom: null,
        resumed: 0,
      },
      {
        id: "unassigned",
        title: "Unassigned chat",
        updatedAt: 1,
        assistantId: null,
        agent: "codex",
        backend: null,
        runtimeId: null,
        runtimeModel: null,
        model: null,
        sourceId: null,
        host: null,
        projectId: null,
        spawnedFrom: null,
        resumed: 0,
      },
    ]);
    expect(JSON.stringify(summaries)).not.toContain("Private");
    expect(JSON.stringify(summaries)).not.toContain("/srv/");
  } finally {
    db.close();
  }
});

test("related session ids reach a subagent's parent and the chats that show either session", () => {
  const db = new Database(":memory:");
  installChat(db);
  db.exec(
    "CREATE TABLE gateway_sessions (id TEXT PRIMARY KEY, backend TEXT, runtime_session_id TEXT, parent_session_id TEXT, execution_host TEXT, transcript_path TEXT)",
  );
  const row = db.query("INSERT INTO gateway_sessions VALUES (?, ?, ?, ?, NULL, ?)");
  const thread = db.query(
    "INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, 'Chat', 1, ?)",
  );
  try {
    row.run("parent", "codex", "parent-native", null, null);
    row.run("child", "codex", "agent-child", "parent-native", "/t/child.jsonl");
    row.run("nested", "codex", "agent-nested", "agent-child", null);
    row.run("other", "claude", "parent-native", null, null);
    thread.run("parent-chat", JSON.stringify({ backend: "codex-cli", runtimeId: "parent-native" }));
    thread.run("child-chat", JSON.stringify({ sourceId: "child" }));
    thread.run("unrelated", JSON.stringify({ backend: "codex-cli", runtimeId: "elsewhere" }));
    thread.run(
      "other-host",
      JSON.stringify({ backend: "codex", runtimeId: "agent-child", host: "remote" }),
    );
    thread.run("other-backend", JSON.stringify({ backend: "claude", runtimeId: "agent-child" }));
    const store = new ChatStore(db);
    expect(new Set(store.relatedSessionIds([], ["/t/child.jsonl"]))).toEqual(
      new Set(["child", "agent-child", "parent-native", "parent", "parent-chat", "child-chat"]),
    );
    expect(new Set(store.relatedSessionIds(["nested"], []))).toEqual(
      new Set(["nested", "agent-nested", "agent-child", "child", "parent-native", "child-chat"]),
    );
  } finally {
    db.close();
  }
});

test("activity searches both chat indexes after upgrade and tracks identity changes", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE gateway_sessions (id TEXT PRIMARY KEY, backend TEXT, runtime_session_id TEXT, parent_session_id TEXT, execution_host TEXT, transcript_path TEXT);
      INSERT INTO gateway_sessions VALUES ('s', 'codex', 'r', NULL, NULL, NULL), ('local', 'codex', NULL, NULL, NULL, NULL);
      INSERT INTO chat_threads VALUES ('broken', 'Chat', 1, '{'), ('both', 'Chat', 2, '{"sourceId":"s","runtimeId":"r","backend":"codex"}')`);
    installChat(db);
    installChat(db);
    const store = new ChatStore(db);
    const queries = spyOn(db, "query");
    expect(store.relatedSessionIds(["s"], [])).toEqual(["s", "r", "both"]);
    const sql = queries.mock.calls.find(([query]) => query.includes("FROM chat_threads"))?.[0];
    queries.mockRestore();
    expect(sql).toBeDefined();
    const plan = db
      .query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all("s", "r")
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toContain("SEARCH chat_threads USING INDEX chat_threads_source_idx");
    expect(plan).toContain("SEARCH chat_threads USING INDEX chat_threads_runtime_idx");
    expect(plan).not.toContain("SCAN chat_threads");
    const childPlan = db
      .query<{ detail: string }, string[]>(
        `EXPLAIN QUERY PLAN SELECT id, json_extract(data, '$.spawnedBy.prompt') IS NOT NULL
         FROM chat_threads WHERE json_valid(data)
         AND json_extract(data, '$.spawnedBy.sessionId') IN (?, ?)
         ORDER BY updated_at DESC LIMIT 200`,
      )
      .all("s", "r");
    expect(
      childPlan.some((row) =>
        row.detail.includes("SEARCH chat_threads USING INDEX chat_threads_parent_idx"),
      ),
    ).toBe(true);
    db.exec(`UPDATE chat_threads SET data='{"sourceId":"local"}' WHERE id='both'`);
    expect(store.relatedSessionIds(["s"], [])).toEqual(["s", "r"]);
    expect(store.relatedSessionIds(["local"], [])).toEqual(["local", "both"]);
    expect(store.relatedSessionIds(["unknown"], [])).toEqual([]);
  } finally {
    db.close();
  }
});
