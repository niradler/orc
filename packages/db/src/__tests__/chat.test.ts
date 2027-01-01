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

test("session lists and queue sweeps use indexed metadata and follow chat updates", () => {
  const db = new Database(":memory:");
  try {
    installChat(db);
    const store = new ChatStore(db);
    const insert = db.query("INSERT INTO chat_threads VALUES (?, 'Chat', ?, ?)");
    insert.run("damaged", 0, "{");
    insert.run("legacy", 0, '{"cwd":42,"issueStart":{"sendAt":"100"},"hidden":"1"}');
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
    for (const [index, id] of ids.entries()) {
      insert.run(
        id,
        index + 1,
        JSON.stringify({
          id,
          title: "Chat",
          updatedAt: index + 1,
          messages: [],
          config: { agent: "codex", model: "default" },
          backend: "codex-cli",
          cwd: "/somewhere",
          host: null,
          sourceId: null,
          runtimeId: null,
          hidden: index === 0,
          issueStart: { prompt: "private issue", sendAt: 100 - index },
          spawnedBy: { sessionId: "parent", at: 1, prompt: "private spawn" },
        }),
      );
    }
    const queries = spyOn(db, "query");
    const sessions = store.listSessions();
    expect(sessions[0]).toMatchObject({ id: ids[5], queued: 1, hidden: 0, cwd: "/somewhere" });
    expect(sessions.find((row) => row.id === "legacy")?.cwd).toBeNull();
    expect(JSON.stringify(sessions)).not.toContain("private");
    expect(store.list()).toHaveLength(8);
    expect(store.hiddenIds()).toEqual(new Set<string>(ids.slice(0, 1)));
    expect(store.pendingIssueStarts().map((t) => t.id)).toEqual(ids.slice(2).reverse());
    expect(store.pendingSpawns().map((t) => t.id)).toEqual(ids);
    const statements = queries.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => !/^SELECT (data|message_id)/.test(sql));
    queries.mockRestore();
    expect(statements).toHaveLength(5);
    for (const sql of statements) {
      const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
      expect(plan.some((row) => row.detail.includes("INDEX chat_threads_summary_idx"))).toBe(true);
    }
    db.exec(
      "UPDATE chat_threads SET data=json_remove(data, '$.hidden', '$.spawnedBy.prompt', '$.issueStart') WHERE updated_at > 0",
    );
    expect(store.hiddenIds().size).toBe(0);
    expect(store.pendingSpawns()).toEqual([]);
    expect(store.pendingIssueStarts()).toEqual([]);
    expect(store.listSessions().every((row) => !row.queued)).toBe(true);
  } finally {
    db.close();
  }
});

test("first-send recovery verifies the user ID even with escaped JSON or misleading content", () => {
  const db = new Database(":memory:");
  try {
    installChat(db);
    const store = new ChatStore(db);
    const target = "a0199a9c-b116-42cd-a65a-4fe3e565d33c";
    const legacy = "legacy\nline";
    const insert = db.query("INSERT INTO chat_threads VALUES (?, 'Chat', ?, ?)");
    function add(updatedAt: number, messageId: string, role: string, escaped = false) {
      const id = crypto.randomUUID();
      const data = JSON.stringify({
        id,
        title: "Chat",
        updatedAt,
        config: { agent: "codex", model: "default" },
        backend: "codex-cli",
        cwd: "/somewhere",
        host: null,
        sourceId: null,
        runtimeId: null,
        messages: [{ id: messageId, role, content: "demo", timestamp: 1 }],
      });
      insert.run(id, updatedAt, escaped ? data.replace(target, `\\u0061${target.slice(1)}`) : data);
      return id;
    }
    const first = add(1, target, "user");
    expect(store.byMessage(target)?.id).toBe(first);
    const recovered = add(2, target, "user", true);
    add(3, target, "assistant");
    add(4, `${target}-suffix`, "user");
    insert.run("broken", 5, `{${target}`);
    expect(store.byMessage(target)?.id).toBe(recovered);
    expect(store.byMessage(crypto.randomUUID())).toBeNull();
    const old = add(6, legacy, "user");
    expect(store.byMessage(legacy)?.id).toBe(old);
  } finally {
    db.close();
  }
});

test("Assistant lookups filter indexed owners before reading conversation bodies", () => {
  const db = new Database(":memory:");
  try {
    installChat(db);
    const store = new ChatStore(db);
    const insert = db.query("INSERT INTO chat_threads VALUES (?, 'History', ?, ?)");
    insert.run("broken", 9, "{");
    const root = crypto.randomUUID();
    const head = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const [index, id] of [root, head, other].entries()) {
      insert.run(
        id,
        index + 1,
        JSON.stringify({
          id,
          title: "History",
          updatedAt: index + 1,
          config: { agent: "codex", model: "default" },
          backend: "codex-cli",
          host: null,
          cwd: "/demo",
          runtimeId: null,
          sourceId: null,
          messages: [
            {
              id: crypto.randomUUID(),
              role: "user",
              timestamp: 1,
              content: id === root ? "Original question" : "Continuation",
            },
          ],
          assistant: {
            id: id === other ? "other" : "assistant",
            startedOrder: index + 1,
            ...(id === head ? { previous: root } : {}),
          },
        }),
      );
    }
    const queries = spyOn(db, "query");
    expect(store.latestAssistant()?.id).toBe(head);
    expect(store.assistantConversations("assistant")).toEqual([
      { id: head, updatedAt: 2, title: "Original question" },
    ]);
    expect(new Set(store.assistantIds())).toEqual(new Set([root, head]));
    expect(() => store.activateAssistant("assistant", root)).toThrow("Conversation unavailable");
    const reads = queries.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes("$.assistant.id"));
    queries.mockRestore();
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const sql of reads) {
      const params = sql.includes("$.assistant.previous') = ?")
        ? ["assistant", root]
        : ["assistant"];
      const plan = db
        .query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params);
      expect(plan.some((row) => row.detail.includes("INDEX chat_threads_summary_idx"))).toBe(true);
    }
  } finally {
    db.close();
  }
});

test("unfinished outcomes list only failed and interrupted chats, through their index", () => {
  const db = new Database(":memory:");
  try {
    installChat(db);
    const insert = db.query("INSERT INTO chat_threads VALUES (?, 'Chat', 1, ?)");
    for (const status of ["failed", "interrupted", "stopped", "completed"])
      insert.run(status, JSON.stringify({ turn: { status } }));
    insert.run("legacy", "{}");
    insert.run("broken", "{");
    const queries = spyOn(db, "query");
    expect(new ChatStore(db).unfinishedOutcomes()).toEqual(
      new Map([
        ["failed", "failed"],
        ["interrupted", "interrupted"],
      ]),
    );
    const sql = queries.mock.calls.map(([query]) => query).at(-1) ?? "";
    queries.mockRestore();
    const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
    expect(plan.some((row) => row.detail.includes("chat_threads_outcome_idx"))).toBe(true);
    db.query("UPDATE chat_threads SET data = ? WHERE id = 'failed'").run(
      JSON.stringify({ turn: { status: "completed" } }),
    );
    expect([...new ChatStore(db).unfinishedOutcomes().keys()]).toEqual(["interrupted"]);
  } finally {
    db.close();
  }
});
