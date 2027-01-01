import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type ChatActivity,
  type ChatMessage,
  type ChatThread,
  parseChatThread,
} from "@orcai/core/chat";
import { ChatStore, installChat } from "../chat.js";
import { restoreInlineActivity, restoreInlineActivityFile } from "../chat-activity.js";
import { chatActivityBackupPath } from "../chat-activity-backup.js";
import { createDb, getSqlite } from "../client.js";
import { SessionMessageStore } from "../session-messages.js";

const uuid = (name: string) =>
  `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padStart(12, "0").slice(-12)}`;
const CHAT = uuid("chat");

const tool = (id: string, status: "running" | "done" = "done", result = "ok"): ChatActivity => ({
  type: "tool",
  id,
  name: "Read",
  input: "{}",
  ...(status === "done" ? { result } : {}),
});
const reply = (id: string, activity?: ChatActivity[], content = `Text of ${id}`): ChatMessage => ({
  id,
  role: "assistant",
  content,
  timestamp: 1,
  ...(activity ? { activity } : {}),
});
const chat = (messages: ChatMessage[], extra: Partial<ChatThread> = {}): ChatThread =>
  parseChatThread({
    id: CHAT,
    title: "Chat",
    createdAt: 1,
    updatedAt: 1,
    config: { agent: "claude", providerId: "claude" },
    cwd: "/work",
    host: null,
    runtimeId: null,
    backend: "claude",
    sourceId: null,
    messages,
    ...extra,
  });

function open() {
  const db = new Database(":memory:");
  installChat(db);
  db.exec(`CREATE TEMP TABLE writes(what TEXT, message_id TEXT, position INTEGER);
    CREATE TEMP TRIGGER w1 AFTER INSERT ON main.chat_activity BEGIN
      INSERT INTO writes VALUES('add', new.message_id, new.position); END;
    CREATE TEMP TRIGGER w2 AFTER UPDATE ON main.chat_activity BEGIN
      INSERT INTO writes VALUES('change', new.message_id, new.position); END;
    CREATE TEMP TRIGGER w3 AFTER DELETE ON main.chat_activity BEGIN
      INSERT INTO writes VALUES('remove', old.message_id, old.position); END;`);
  return {
    db,
    store: new ChatStore(db),
    writes: () => {
      const rows = db
        .query<{ w: string }, []>(
          "SELECT what || ' ' || message_id || ' ' || position AS w FROM writes ORDER BY rowid",
        )
        .all()
        .map((row) => row.w);
      db.exec("DELETE FROM writes");
      return rows;
    },
    record: (id = CHAT) =>
      db.query<{ data: string }, [string]>("SELECT data FROM chat_threads WHERE id=?").get(id)
        ?.data ?? "",
    rows: (id = CHAT) =>
      db
        .query<{ n: number }, [string]>("SELECT count(*) n FROM chat_activity WHERE thread_id=?")
        .get(id)?.n,
    putOld: (thread: ChatThread) =>
      db
        .query("INSERT OR REPLACE INTO chat_threads (id,title,updated_at,data) VALUES (?,?,?,?)")
        .run(thread.id, thread.title, thread.updatedAt, JSON.stringify(thread)),
  };
}
const update = (thread: ChatThread, at: number, activity: ChatActivity[]): ChatThread => ({
  ...thread,
  messages: thread.messages.map((m, index) => (index === at ? { ...m, activity } : m)),
});

describe("chat activity rows", () => {
  test("a new tool call and a finished one each write only their own row", () => {
    const t = open();
    let thread = chat([reply("a", [tool("1"), tool("2")]), reply("b", [tool("3", "running")])]);
    t.store.save(thread);
    expect(t.writes()).toEqual(["add a 0", "add a 1", "add b 0"]);
    expect(t.record()).not.toContain('"tool"');

    const done = tool("3");
    thread = update(thread, 1, [done]);
    t.store.save(thread);
    expect(t.writes()).toEqual(["change b 0"]);

    thread = update(thread, 1, [done, tool("4", "running")]);
    t.store.save(thread);
    expect(t.writes()).toEqual(["add b 1"]);

    t.store.save({ ...thread, title: "Renamed" });
    expect(t.writes()).toEqual([]);
    expect(t.store.get(CHAT)?.messages).toEqual(thread.messages);

    const loaded = t.store.get(CHAT) as ChatThread;
    t.store.save(update(loaded, 1, [...(loaded.messages[1]?.activity ?? []), tool("5")]));
    expect(t.writes()).toEqual(["add b 2"]);
  });

  test("the 200 item limit drops the oldest row without touching the others", () => {
    const t = open();
    const items = Array.from({ length: 200 }, (_, n) => tool(`t${n}`));
    let thread = chat([reply("a", items)]);
    t.store.save(thread);
    t.writes();
    for (let n = 200; n < 203; n++) {
      thread = update(
        thread,
        0,
        [...(thread.messages[0]?.activity ?? []), tool(`t${n}`)].slice(-200),
      );
      t.store.save(thread);
      expect(t.writes()).toEqual([`add a ${n}`, `remove a ${n - 200}`]);
    }
    expect(t.rows()).toBe(200);
    expect(t.store.get(CHAT)?.messages).toEqual(thread.messages);
  });

  test("any change to a chat reads back exactly as it was saved", () => {
    const t = open();
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    let thread = chat([reply("m0", [tool("x")])]);
    for (let step = 0; step < 600; step++) {
      const messages = [...thread.messages];
      const at = random(messages.length);
      const items = [...(messages[at]?.activity ?? [])];
      const spot = random(items.length + 1);
      const action = random(9);
      if (action < 3) items.push(tool(`s${step}`, "running"));
      else if (action === 3) items.splice(spot, 0, tool(`s${step}`), tool(`s${step}b`));
      else if (action === 4) items.splice(spot, 1);
      else if (action === 5 && items[spot]) items[spot] = tool(`s${step}`, "done", "changed");
      else if (action === 6) items.reverse();
      const message = messages[at] as ChatMessage;
      if (action === 7) messages.splice(at, 0, reply(`m${step}`, [tool(`n${step}`)]));
      else if (action === 8 && messages.length > 1) messages.splice(at, 1);
      else messages[at] = { ...message, activity: items };
      thread = { ...thread, messages };
      t.store.save(thread);
      const stored = t.store.get(CHAT) as ChatThread;
      expect(JSON.stringify(stored.messages)).toBe(JSON.stringify(thread.messages));
      const lists = thread.messages.reduce((sum, m) => sum + (m.activity?.length ?? 0), 0);
      expect(t.rows()).toBe(lists);
      if (random(3) === 0) thread = stored;
    }
  });

  test("a save from an older copy of the chat still stores exactly that copy", () => {
    const t = open();
    const first = chat([reply("a", [tool("1")])]);
    t.store.save(first);
    const other = t.store.get(CHAT) as ChatThread;
    t.store.save(update(other, 0, [tool("1", "done", "other"), tool("2")]));
    t.store.save(first);
    expect(t.store.get(CHAT)?.messages).toEqual(first.messages);
    expect(t.rows()).toBe(1);
  });

  test("unknown activity, provider activity and repeated message ids survive conversion", () => {
    const t = open();
    const odd = {
      ...chat([]),
      messages: [
        {
          ...reply("same", [tool("1")]),
          providerActivity: [{ id: "p", kind: "custom", data: { deep: [1, "two"] } }],
        },
        reply("same", [tool("2")]),
        { ...reply("new"), activity: [tool("3"), { type: "future", id: "f", value: 1 }] },
        reply("empty", []),
      ],
    } as unknown as ChatThread;
    t.putOld(odd);
    const before = t.store.get(CHAT) as ChatThread;
    expect(before.messages[2]?.providerActivity).toHaveLength(1);
    t.store.save(before);
    expect(t.rows()).toBe(4);
    expect(JSON.stringify(t.store.get(CHAT))).toBe(JSON.stringify(before));
  });

  test("a chat whose rows do not rebuild it stays in the old form", () => {
    const t = open();
    const thread = chat([reply("a", [tool("1")]), reply("b", [tool("2")])]);
    t.putOld(thread);
    t.db.exec(`CREATE TEMP TRIGGER spoil AFTER INSERT ON main.chat_activity BEGIN
      UPDATE chat_activity SET data = replace(data, 'ok', 'ko') WHERE rowid = new.rowid; END`);
    t.store.save({ ...thread, title: "Saved" });
    expect(t.rows()).toBe(0);
    expect(JSON.parse(t.record())).toEqual({ ...thread, title: "Saved" });
    const more = update(thread, 1, [tool("2"), tool("3")]);
    t.store.save(more);
    expect(t.rows()).toBe(0);
    expect(t.store.get(CHAT)?.messages).toEqual(more.messages);
  });

  test("a rolled back save leaves the next one to write everything it needs", () => {
    const t = open();
    const thread = chat([reply("a", [tool("1")])]);
    t.store.save(thread);
    const next = update(thread, 0, [tool("1"), tool("2")]);
    expect(() =>
      t.db.transaction(() => {
        t.store.save(next);
        throw new Error("stop");
      })(),
    ).toThrow("stop");
    expect(t.store.get(CHAT)?.messages).toEqual(thread.messages);
    t.store.save(next);
    expect(t.store.get(CHAT)?.messages).toEqual(next.messages);
  });

  test("a chat read for showing loads activity per message and cannot be saved", () => {
    const t = open();
    const thread = chat([reply("a", [tool("1")]), reply("b", [tool("2")])]);
    t.store.save(thread);
    t.store.view(CHAT, (text, message) => {
      expect(text.messages.map((m) => m.activity)).toEqual([[], []]);
      expect(message(1)).toEqual(thread.messages[1] as ChatMessage);
      expect(() => t.store.save(text)).toThrow("without its activity");
    });
    expect(t.store.view(uuid("none"), () => 1)).toBeNull();
  });
});

for (const form of ["old", "new"] as const)
  describe(`turns on a chat in the ${form} form`, () => {
    const lease = (name: string) => ({
      runId: uuid(name),
      status: "running" as const,
      startedAt: 1,
      lastHeartbeatAt: 1,
    });
    const setup = () => {
      const t = open();
      const thread = chat([reply("a", [tool("1")])]);
      if (form === "old") t.putOld(thread);
      else t.store.save(thread);
      return t;
    };

    test("only the writer that owns the turn changes text or activity", () => {
      const t = setup();
      const mine = t.store.get(CHAT) as ChatThread;
      const theirs = t.store.get(CHAT) as ChatThread;
      const epoch = t.store.claimTurn(mine, lease("mine"));
      const before = t.store.get(CHAT);
      theirs.messages.push(reply("b", [tool("lost")]));
      expect(() => t.store.claimTurn(theirs, lease("theirs"))).toThrow("Another turn claimed");
      expect(() =>
        t.store.saveTurn({ ...theirs, turn: { ...lease("theirs"), epoch: 1 } }, 1),
      ).toThrow("Another turn claimed");
      expect(t.store.get(CHAT)).toEqual(before);
      expect(t.rows()).toBe(1);

      mine.messages.push(reply("c", [tool("2", "running")]));
      t.store.saveTurn(mine, epoch);
      expect(t.store.get(CHAT)?.messages).toEqual(mine.messages);
    });

    test("an interrupted turn keeps what the agent did, and a stale one cannot add to it", () => {
      const t = setup();
      const thread = t.store.get(CHAT) as ChatThread;
      const epoch = t.store.claimTurn(thread, lease("run"));
      const messages = [...thread.messages, reply("b", [tool("2", "running")], "So far")];
      const turn = thread.turn as NonNullable<ChatThread["turn"]>;
      t.store.persistTurnForShutdown(CHAT, uuid("run"), epoch, "native", [], turn, messages);
      const saved = t.store.get(CHAT);
      expect(saved?.messages).toEqual(messages);
      expect(saved?.runtimeId).toBe("native");
      t.store.persistTurnForShutdown(CHAT, uuid("other"), epoch, null, [], turn, [reply("z", [])]);
      expect(t.store.get(CHAT)).toEqual(saved);
      expect(t.rows()).toBe(2);
    });

    test("deleting a chat removes its activity and leaves other chats alone", () => {
      const t = setup();
      t.store.save(chat([reply("a", [tool("9")])], { id: uuid("other") }));
      expect(t.store.delete(CHAT)).toBe(true);
      expect(t.store.get(CHAT)).toBeNull();
      expect(t.rows()).toBe(0);
      expect(t.rows(uuid("other"))).toBe(1);
      expect(t.store.delete(CHAT)).toBe(false);
    });
  });

describe("going back to the old form", () => {
  test("every chat returns to the exact record an older version wrote", () => {
    const t = open();
    const threads = ["one", "two", "plain"].map((name) =>
      chat(name === "plain" ? [reply("a")] : [reply("a", [tool(name)]), reply("b", [tool("x")])], {
        id: uuid(name),
      }),
    );
    for (const thread of threads) {
      t.putOld(thread);
      t.store.save(t.store.get(thread.id) as ChatThread);
    }
    expect(restoreInlineActivity(t.db)).toEqual({ restored: 2, items: 4, dropped: 0, failed: [] });
    for (const thread of threads) expect(t.record(thread.id)).toBe(JSON.stringify(thread));
    expect(restoreInlineActivity(t.db).restored).toBe(0);
  });

  test("text and activity an older version saved over the new form are kept", () => {
    const t = open();
    t.store.save(chat([reply("a", [tool("1")])]));
    const { activityRev: _, ...old } = JSON.parse(t.record());
    old.messages.push(reply("b", [tool("2")]));
    t.putOld(old);
    const merged = t.store.get(CHAT) as ChatThread;
    expect(merged.messages.map((m) => m.activity?.length)).toEqual([1, 1]);
    t.store.save(merged);
    expect(t.rows()).toBe(2);
    expect(t.store.get(CHAT)?.messages).toEqual(merged.messages);
  });

  test("rows without a chat are dropped and an unreadable record is left alone", () => {
    const t = open();
    t.store.save(chat([reply("a", [tool("1")])], { id: uuid("gone"), title: "gone" }));
    t.store.save(chat([reply("a", [tool("1")])], { id: uuid("broken"), title: "broken" }));
    t.db.exec("DELETE FROM chat_threads WHERE title='gone'");
    t.db.exec("UPDATE chat_threads SET data='{nope' WHERE title='broken'");
    expect(restoreInlineActivity(t.db)).toEqual({
      restored: 0,
      items: 0,
      dropped: 1,
      failed: [uuid("broken")],
    });
    expect(t.rows(uuid("broken"))).toBe(1);
  });
});

test("a request id that only appears in activity still counts as shown", () => {
  const sqlite = getSqlite(createDb(":memory:"));
  const messages = new SessionMessageStore(sqlite);
  const store = new ChatStore(sqlite);
  store.save(chat([reply("a", [tool("1")])], { id: uuid("target") }));
  const sent = messages.create(
    { session_id: uuid("target"), body: "Done" },
    { kind: "system", label: "ORC" },
    { kind: "child_outcome", title: "Child", summary: "Done" },
  );
  store.save(chat([reply("a", [tool(sent.id)])], { id: uuid("target") }));
  sqlite.query("UPDATE session_messages SET state='delivering' WHERE id=?").run(sent.id);
  messages.requeueResults([sent.id]);
  expect(messages.get(sent.id)?.state).toBe("delivered");
});

describe("backup before the table is added", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    Bun.gc(true);
    for (const dir of dirs.splice(0))
      for (let attempt = 0; ; attempt++)
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt >= 100) throw error;
          await Bun.sleep(100);
        }
  });
  const oldDatabase = () => {
    const dir = mkdtempSync(join(tmpdir(), "orc-chat-activity-"));
    dirs.push(dir);
    const path = join(dir, "orc.db");
    const db = new Database(path);
    installChat(db);
    db.exec("DROP TABLE chat_activity");
    const thread = chat([reply("a", [tool("1")])]);
    db.query("INSERT INTO chat_threads (id,title,updated_at,data) VALUES (?,?,?,?)").run(
      thread.id,
      thread.title,
      1,
      JSON.stringify(thread),
    );
    db.close();
    return { dir, path, thread };
  };

  test("an existing database is copied once, unchanged", () => {
    const { dir, path, thread } = oldDatabase();
    const db = getSqlite(createDb(path));
    const backup = chatActivityBackupPath(path);
    expect(readdirSync(join(dir, "backups"))).toEqual(["orc-before-chat-activity.db"]);
    new ChatStore(db).save({ ...thread, title: "Later" });
    db.close();
    getSqlite(createDb(path)).close();
    const copy = new Database(backup, { readonly: true });
    expect(copy.query("SELECT data FROM chat_threads").get()).toEqual({
      data: JSON.stringify(thread),
    });
    expect(copy.query("SELECT 1 FROM sqlite_master WHERE name='chat_activity'").get()).toBeNull();
    copy.close();
  });

  test("the way back runs on a stopped install only, and gives back the old records", () => {
    const { dir, path, thread } = oldDatabase();
    expect(restoreInlineActivityFile(join(dir, "missing.db"))).toBeNull();
    expect(restoreInlineActivityFile(path)).toBeNull();
    const db = getSqlite(createDb(path));
    new ChatStore(db).save({ ...thread, title: "Later" });
    expect(() => restoreInlineActivityFile(path)).toThrow("Another program has the ORC database");
    expect(db.query("SELECT count(*) n FROM chat_activity").get()).toEqual({ n: 1 });
    db.close();
    Bun.gc(true);
    expect(restoreInlineActivityFile(path)).toEqual({
      restored: 1,
      items: 1,
      dropped: 0,
      failed: [],
    });
    const after = new Database(path, { readonly: true });
    const record = after.query<{ data: string }, []>("SELECT data FROM chat_threads").get();
    expect(JSON.parse(record?.data ?? "").messages).toEqual(thread.messages);
    after.close();
  });

  test("a process killed in the middle of a conversion leaves every chat whole", async () => {
    const { path } = oldDatabase();
    const items = Array.from({ length: 200 }, (_, i) => tool(`t${i}`, "done", "x".repeat(4_000)));
    const ids = ["one", "two", "three"].map(uuid);
    const seeded = new Database(path);
    for (const id of ids) {
      const thread = chat([reply("a", items)], { id });
      seeded
        .query("INSERT INTO chat_threads (id,title,updated_at,data) VALUES (?,?,1,?)")
        .run(id, thread.title, JSON.stringify(thread));
    }
    seeded.close();
    const script = `
      const { createDb, getSqlite } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../client.ts")).href)});
      const { ChatStore } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../chat.ts")).href)});
      const db = getSqlite(createDb(${JSON.stringify(path)}));
      const store = new ChatStore(db);
      const [one, two, three] = ${JSON.stringify(ids)};
      store.save({ ...store.get(one), title: "Later" });
      db.exec("PRAGMA cache_size=10; BEGIN IMMEDIATE");
      store.save({ ...store.get(two), title: "Later" });
      console.log("converting " + db.query("SELECT count(*) n FROM chat_activity WHERE thread_id=?").get(two).n);
      await Bun.sleep(60_000);`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "inherit",
      windowsHide: true,
    });
    const reader = child.stdout.getReader();
    let output = "";
    while (!output.includes("converting")) {
      const { value, done } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    child.kill("SIGKILL");
    await child.exited;
    expect(output).toContain("converting 200");

    const db = getSqlite(createDb(path));
    const store = new ChatStore(db);
    const count = (id: string) =>
      db
        .query<{ n: number }, [string]>("SELECT count(*) n FROM chat_activity WHERE thread_id=?")
        .get(id)?.n;
    expect(ids.map(count)).toEqual([200, 0, 0]);
    expect(ids.map((id) => store.get(id)?.title)).toEqual(["Later", "Chat", "Chat"]);
    for (const id of ids) {
      const thread = store.get(id);
      expect(thread?.messages).toEqual([reply("a", items)]);
      if (thread) store.save(thread);
    }
    expect(ids.map(count)).toEqual([200, 200, 200]);
    db.close();
  }, 30_000);

  test("copies left by a killed backup are removed, and nothing else is", async () => {
    const { dir, path } = oldDatabase();
    const gone = Bun.spawn([process.execPath, "--version"], {
      stdout: "ignore",
      windowsHide: true,
    });
    await gone.exited;
    const live = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
      windowsHide: true,
    });
    const partial = (pid: number, name = "orc") =>
      `${name}-before-chat-activity.db.${pid}-${crypto.randomUUID()}.partial`;
    const dead = partial(gone.pid);
    const kept = [
      partial(live.pid),
      partial(gone.pid, "other"),
      "other-before-chat-activity.db",
      "orc-before-chat-activity.db.partial",
    ];
    mkdirSync(join(dir, "backups"));
    for (const name of [dead, `${dead}-journal`, partial(process.pid), ...kept])
      writeFileSync(join(dir, "backups", name), "x");
    try {
      getSqlite(createDb(path)).close();
      expect(readdirSync(join(dir, "backups")).sort()).toEqual(
        [...kept, "orc-before-chat-activity.db"].sort(),
      );
    } finally {
      live.kill();
      await live.exited;
    }
  });

  test("a failed backup stops the start and leaves the database as it was", () => {
    const { dir, path } = oldDatabase();
    writeFileSync(join(dir, "backups"), "in the way");
    expect(() => createDb(path)).toThrow("could not back up its database");
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='chat_activity'").get()).toBeNull();
    db.close();
  });

  test("a new database needs no backup", () => {
    const dir = mkdtempSync(join(tmpdir(), "orc-chat-activity-"));
    dirs.push(dir);
    mkdirSync(join(dir, "home"));
    const path = join(dir, "home", "orc.db");
    getSqlite(createDb(path)).close();
    expect(existsSync(join(dir, "home", "backups"))).toBe(false);
  });
});
