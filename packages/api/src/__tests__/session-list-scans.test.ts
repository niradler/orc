import { afterEach, expect, spyOn, test } from "bun:test";
import { getDb, getSqlite } from "@orcai/db/client";
import { gateway_sessions } from "@orcai/db/schema";
import { LIVE_CHAT_ID } from "../sessions/common.js";
import { searchSessions } from "../sessions/search.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const body = "x".repeat(64 * 1024);

afterEach(teardownTestApp);

function seed() {
  const now = new Date();
  for (const id of [
    "by-source",
    "by-runtime",
    "other-host",
    "parent",
    "crowded",
    "tied",
    "42",
    "plain",
  ])
    getDb()
      .insert(gateway_sessions)
      .values({
        id,
        chat_id: LIVE_CHAT_ID,
        backend: "codex",
        mode: "direct",
        runtime_session_id: `${id}-native`,
        title: `${id} session`,
        status: "running",
        created_at: now,
        updated_at: now,
        last_activity_at: now,
      })
      .run();
  const insert = getSqlite().query("INSERT INTO chat_threads VALUES (?, ?, ?, ?)");
  const chat = (id: string, at: number, data: object) =>
    insert.run(id, `${id} chat`, at, JSON.stringify({ body, ...data }));
  getSqlite().transaction(() => {
    for (let index = 0; index < 300; index++)
      chat(`unrelated-${index}`, 1000 + index, {
        sourceId: `elsewhere-${index}`,
        runtimeId: `elsewhere-native-${index}`,
        backend: "codex-cli",
        ...(index % 100
          ? {}
          : { spawnedBy: { sessionId: `elsewhere-${index}`, prompt: "queued" } }),
      });
    insert.run("malformed", "malformed chat", 9000, `{"sourceId":"plain","body":"${body}`);
    chat("numeric", 9001, { sourceId: 42, runtimeId: 42, spawnedBy: { sessionId: 42 } });
    chat("older", 1, { sourceId: "by-source" });
    chat("linked", 2, {
      sourceId: "by-source",
      turn: { backgroundTasks: [{ id: "task", label: "Build" }] },
    });
    chat("legacy", 3, { runtimeId: "by-runtime-native", config: { agent: "codex" } });
    chat("remote", 4, {
      runtimeId: "other-host-native",
      backend: "codex-cli",
      host: "elsewhere",
    });
    chat("queued-child", 5, { spawnedBy: { sessionId: "parent", prompt: "Queued" } });
    chat("queued-native-child", 6, {
      spawnedBy: { sessionId: "parent-native", prompt: "Queued" },
    });
    chat("finished-child", 7, { spawnedBy: { sessionId: "parent" } });
    chat("tied-a", 8, { sourceId: "tied" });
    chat("tied-b", 8, { sourceId: "tied", runtimeId: "tied-native" });
    // More equally recent children than the lookup returns: the first ones written are kept.
    for (let index = 0; index < 201; index++)
      chat(`crowd-${String(index).padStart(3, "0")}`, 0, {
        spawnedBy: {
          sessionId: "crowded",
          ...(index === 200 ? { prompt: "Queued" } : {}),
        },
      });
  })();
}

/** Statements that walk every chat and read the `data` column from the table itself. */
function bodyScans(statements: string[]) {
  const db = getSqlite();
  const root = db
    .query<{ rootpage: number }, []>(
      "SELECT rootpage FROM sqlite_master WHERE name = 'chat_threads'",
    )
    .get()?.rootpage;
  const dataColumn = db
    .query<{ cid: number }, []>(
      "SELECT cid FROM pragma_table_info('chat_threads') WHERE name = 'data'",
    )
    .get()?.cid;
  return statements
    .filter((sql) => sql.includes("FROM chat_threads"))
    .filter((sql) =>
      db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .some((row) => row.detail.startsWith("SCAN chat_threads")),
    )
    .filter((sql) => {
      const steps = db
        .query<{ opcode: string; p1: number; p2: number }, []>(`EXPLAIN ${sql}`)
        .all();
      const table = steps.filter((step) => step.opcode === "OpenRead" && step.p2 === root);
      return steps.some(
        (step) =>
          step.opcode === "Column" &&
          step.p2 === dataColumn &&
          table.some((cursor) => cursor.p1 === step.p1),
      );
    });
}

for (const analyzed of [false, true])
  test(`session lists and search never scan chat transcripts (${analyzed ? "analyzed" : "fresh"} database)`, async () => {
    const app = setupTestApp();
    seed();
    if (analyzed) getSqlite().exec("ANALYZE");
    const queries = spyOn(getSqlite(), "query");
    const response = await req(app, "GET", "/sessions/live?active=false&limit=200");
    const found = await searchSessions({ q: "linked chat" });
    const statements = queries.mock.calls.map(([sql]) => sql);
    queries.mockRestore();

    expect(response.status).toBe(200);
    const { sessions } = await response.json<{
      sessions: {
        id: string;
        name: string;
        background_work: boolean;
        working_children: number;
      }[];
    }>();
    const row = (id: string) => {
      const session = sessions.find((entry) => entry.id === id);
      return session && [session.name, session.background_work, session.working_children];
    };
    expect(row("by-source")).toEqual(["linked chat", true, 0]);
    expect(row("by-runtime")).toEqual(["legacy chat", false, 0]);
    expect(row("other-host")).toEqual(["other-host session", false, 0]);
    expect(row("plain")).toEqual(["plain session", false, 0]);
    expect(row("parent")).toEqual(["parent session", false, 2]);
    expect(row("tied")).toEqual(["tied-b chat", false, 0]);
    expect(row("crowded")).toEqual(["crowded session", false, 0]);
    expect(row("42")).toEqual(["42 session", false, 0]);
    expect(found.hits.map((hit) => hit.row.id)).toEqual(["by-source"]);

    expect(statements.filter((sql) => sql.includes("FROM chat_threads")).length).toBeGreaterThan(2);
    expect(bodyScans(statements)).toEqual([]);
    expect(bodyScans(["SELECT id FROM chat_threads WHERE data LIKE 'x%'"])).toHaveLength(1);
  });
