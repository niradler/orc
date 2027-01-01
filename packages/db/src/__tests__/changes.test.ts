import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes, type ResourceChange } from "@orcai/core/changes";
import { installChangeTracking, stopChangeTracking } from "../changes.js";
import { HumanRequestStore } from "../human-requests.js";
import { installKnowledgeBases } from "../kb.js";

const tempDirs: string[] = [];
afterEach(async () => {
  // The fs-watch test closes sqlite (and its watcher) right before removal;
  // Windows lags the handle release. Bun ignores rmSync maxRetries, so retry.
  Bun.gc(true);
  for (const dir of tempDirs.splice(0)) {
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 100) throw error;
        await Bun.sleep(100);
      }
    }
  }
}, 15_000);

describe("database change notifications", () => {
  test("should publish human request transitions but ignore waiting-owner heartbeats", async () => {
    const sqlite = new Database(":memory:");
    let now = 1000;
    const store = new HumanRequestStore(sqlite, () => now);
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      const request = store.create(
        {
          origin: { session_id: "s", backend: "claude", request_id: "q" },
          kind: "question",
          prompt: "Choose",
        },
        "owner",
      );
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["audit", "human-requests"] }]);
      events.length = 0;
      now += 1000;
      store.heartbeat(request.id, "owner");
      await Bun.sleep(50);
      expect(events).toEqual([]);
      store.respond(request.id, 1, { kind: "question", answer: "Blue" });
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["audit", "human-requests"] }]);
    } finally {
      unsubscribe();
      sqlite.close();
    }
  });
  test("should publish a move that arrives or is answered but ignore unchanged retries", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE orc_moves(id TEXT, state TEXT, note TEXT, updated INTEGER)");
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      sqlite.query("INSERT INTO orc_moves VALUES ('m', 'waiting', NULL, 1)").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["moves"] }]);
      events.length = 0;
      sqlite.query("UPDATE orc_moves SET state = 'waiting', note = NULL, updated = 2").run();
      await Bun.sleep(50);
      expect(events).toEqual([]);
      sqlite.query("UPDATE orc_moves SET state = 'accepted', updated = 3").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["moves"] }]);
    } finally {
      unsubscribe();
      sqlite.close();
    }
  });
  test("should notify a column added after the triggers were first installed", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE skill_usage(skill_name TEXT)");
    installChangeTracking(sqlite, ":memory:");
    stopChangeTracking(sqlite);
    sqlite.exec("ALTER TABLE skill_usage ADD COLUMN read_count INTEGER");
    sqlite.query("INSERT INTO skill_usage VALUES ('example', 1)").run();
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      sqlite.query("UPDATE skill_usage SET read_count = 2").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["skill-usage"] }]);
    } finally {
      unsubscribe();
      sqlite.close();
    }
  });
  test("should identify skill counter updates separately from skill content changes", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE skill_usage(skill_name TEXT, read_count INTEGER)");
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      sqlite.query("INSERT INTO skill_usage VALUES ('example', 1)").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["skill-usage"] }]);
    } finally {
      unsubscribe();
      sqlite.close();
    }
  });
  test("should report session activity apart from listed session changes", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(
      "CREATE TABLE gateway_sessions(id TEXT PRIMARY KEY, status TEXT, last_activity_at INTEGER, tokens_used INTEGER, updated_at INTEGER)",
    );
    sqlite.exec("INSERT INTO gateway_sessions VALUES ('s', 'idle', 1, 0, 1)");
    sqlite.exec("CREATE TABLE bridge_messages(id TEXT PRIMARY KEY, body TEXT)");
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    const next = async (): Promise<ResourceChange[]> => {
      await Bun.sleep(50);
      return events.splice(0);
    };
    try {
      sqlite
        .query(
          "UPDATE gateway_sessions SET status = status, last_activity_at = last_activity_at, tokens_used = tokens_used",
        )
        .run();
      expect(await next()).toEqual([]);
      sqlite.query("UPDATE gateway_sessions SET last_activity_at = 2, updated_at = 2").run();
      expect(await next()).toEqual([{ resources: ["session-activity"] }]);
      sqlite.query("UPDATE gateway_sessions SET tokens_used = 5").run();
      expect(await next()).toEqual([{ resources: ["sessions", "session-activity"] }]);
      sqlite.query("UPDATE gateway_sessions SET tokens_used = 9").run();
      expect(await next()).toEqual([{ resources: ["session-activity"] }]);
      sqlite.query("UPDATE gateway_sessions SET status = 'running'").run();
      expect(await next()).toEqual([{ resources: ["sessions"] }]);
      sqlite.query("INSERT INTO bridge_messages VALUES ('m', 'hi')").run();
      expect(await next()).toEqual([{ resources: ["session-messages"] }]);
    } finally {
      unsubscribe();
      stopChangeTracking(sqlite);
      sqlite.close();
    }
  });
  test("should list a new or renamed chat but not every turn it saves", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(
      "CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL)",
    );
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    const next = async (): Promise<ResourceChange[]> => {
      await Bun.sleep(50);
      return events.splice(0);
    };
    try {
      sqlite.query("INSERT INTO chat_threads VALUES ('t', 'New chat', 1, '{}')").run();
      expect(await next()).toEqual([{ resources: ["sessions"] }]);
      sqlite.query("UPDATE chat_threads SET updated_at = 2, data = '{\"a\":1}'").run();
      expect(await next()).toEqual([]);
      sqlite.query("UPDATE chat_threads SET title = 'Fix the login flow'").run();
      expect(await next()).toEqual([{ resources: ["sessions"] }]);
      sqlite.query("DELETE FROM chat_threads").run();
      expect(await next()).toEqual([{ resources: ["sessions"] }]);
    } finally {
      unsubscribe();
      stopChangeTracking(sqlite);
      sqlite.close();
    }
  });

  test("should notify knowledge base writes but not the usage recorded by reads", async () => {
    const sqlite = new Database(":memory:");
    installKnowledgeBases(sqlite);
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      sqlite
        .query(
          "INSERT INTO kb_usage_totals (document_id, kb_id, source, kind, count, last_at) VALUES ('d', 'kb1', 'ui', 'fetch', 1, 1)",
        )
        .run();
      await Bun.sleep(50);
      expect(events).toEqual([]);
      sqlite
        .query(
          "INSERT INTO knowledge_bases (id, name, created_at, updated_at) VALUES ('kb1', 'Runbooks', 1, 1)",
        )
        .run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["knowledge"] }]);
    } finally {
      unsubscribe();
      sqlite.close();
    }
  });
  test("should notify committed changes, ignore reads, no-op updates and rollbacks", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT, updated_at INTEGER)");
    installChangeTracking(sqlite, ":memory:");
    const events: ResourceChange[] = [];
    const unsubscribe = changes.subscribe((event) => events.push(event));
    try {
      sqlite.query("INSERT INTO tasks VALUES ('one', 'First', 1)").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["tasks"] }]);
      events.length = 0;
      sqlite.query("SELECT * FROM tasks").all();
      sqlite.query("UPDATE tasks SET title='First',updated_at=2").run();
      expect(() =>
        sqlite.transaction(() => {
          sqlite.query("UPDATE tasks SET title='Rolled back'").run();
          throw new Error("rollback");
        })(),
      ).toThrow("rollback");
      await Bun.sleep(50);
      expect(events).toEqual([]);
      sqlite.exec("BEGIN");
      sqlite.query("UPDATE tasks SET title='Uncommitted'").run();
      await Bun.sleep(50);
      expect(events).toEqual([]);
      sqlite.exec("ROLLBACK");
      await Bun.sleep(50);
      expect(events).toEqual([]);
      sqlite.query("UPDATE tasks SET title='Second'").run();
      await Bun.sleep(50);
      expect(events).toEqual([{ resources: ["tasks"] }]);
    } finally {
      unsubscribe();
      stopChangeTracking(sqlite);
      sqlite.close();
    }
  });
  test("should observe writes from a separate database connection through filesystem events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orc-change-watch-"));
    tempDirs.push(dir);
    const path = join(dir, "state.db");
    const sqlite = new Database(path);
    sqlite.exec("PRAGMA journal_mode=WAL; CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT)");
    installChangeTracking(sqlite, path);
    const writer = new Database(path);
    let unsubscribe = (): void => {};
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const notification = new Promise<void>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("External write did not notify")), 2000);
        unsubscribe = changes.subscribe((event) => {
          if (event.resources.includes("tasks")) resolve();
        });
      });
      writer.query("INSERT INTO tasks VALUES ('external','Created outside API')").run();
      await notification;
      expect(sqlite.query("SELECT title FROM tasks").get()).toEqual({
        title: "Created outside API",
      });
    } finally {
      clearTimeout(timeout);
      unsubscribe();
      writer.close();
      stopChangeTracking(sqlite);
      sqlite.close();
    }
  });
});
