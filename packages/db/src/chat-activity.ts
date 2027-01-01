import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { type ChatMessage, type ChatThread, parseChatMessage } from "@orcai/core/chat";
import { createLogger } from "@orcai/core/logger";

const logger = createLogger("db:chat");

const KINDS = ["activity", "providerActivity"] as const;
type Kind = (typeof KINDS)[number];
type RawMessage = { id?: unknown } & Partial<Record<Kind, unknown>>;
type Row = { message_id: string; kind: Kind; position: number; data: string };

/** Where an activity list was stored, so an unchanged one is skipped on the next save. */
type Stamp = {
  rev: string;
  threadId: string;
  messageId: string;
  kind: Kind;
  items: readonly object[];
  positions: readonly number[];
};
const listStamps = new WeakMap<object, Stamp>();
const itemStamps = new WeakMap<object, { stamp: Stamp; index: number }>();

/** Chats whose rows did not rebuild the original, kept in the old form by this process. */
const unconvertible = new WeakMap<Database, Set<string>>();

export function installChatActivity(sqlite: Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS chat_activity (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    position INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (thread_id, message_id, kind, position)
  )`);
}

const listKey = (messageId: string, kind: Kind) => `${kind}:${messageId}`;

/** Visits the lists that live in rows: a repeated message id keeps its later lists inline. */
function eachList(
  messages: readonly RawMessage[],
  visit: (list: object[], messageId: string, kind: Kind, index: number) => void,
): void {
  const seen = new Set<string>();
  messages.forEach((message, index) => {
    if (typeof message?.id !== "string" || seen.has(message.id)) return;
    seen.add(message.id);
    for (const kind of KINDS) {
      const list = message[kind];
      if (Array.isArray(list)) visit(list, message.id, kind, index);
    }
  });
}

function stamp(
  list: object[],
  positions: readonly number[],
  owner: Pick<Stamp, "rev" | "threadId" | "messageId" | "kind">,
): void {
  const entry: Stamp = { ...owner, items: [...list], positions };
  listStamps.set(list, entry);
  list.forEach((item, index) => {
    itemStamps.set(item, { stamp: entry, index });
  });
}

/** Fills the empty lists of a stored record from rows. A list with items in the record wins. */
function hydrate(messages: RawMessage[], rows: readonly Row[]): Map<string, number[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = listKey(row.message_id, row.kind);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const used = new Map<string, number[]>();
  eachList(messages, (list, messageId, kind, index) => {
    const key = listKey(messageId, kind);
    const group = groups.get(key);
    if (list.length || !group) return;
    (messages[index] as RawMessage)[kind] = JSON.parse(
      `[${group.map((row) => row.data).join(",")}]`,
    );
    used.set(
      key,
      group.map((row) => row.position),
    );
  });
  return used;
}

function readRows(db: Database, threadId: string): Row[] {
  return db
    .query<Row, [string]>(
      `SELECT message_id, kind, position, data FROM chat_activity WHERE thread_id = ?
        ORDER BY message_id, kind, position`,
    )
    .all(threadId);
}

type RawThread = { messages?: unknown; activityRev?: unknown };

/** Fills one stored record and returns what is needed to stamp its parsed form. */
export function loadActivity(
  db: Database,
  threadId: string,
  raw: unknown,
): (thread: ChatThread) => void {
  const record = raw as RawThread | null;
  if (!Array.isArray(record?.messages)) return () => {};
  const messages = record.messages as RawMessage[];
  const used = hydrate(messages, readRows(db, threadId));
  const rev = record.activityRev;
  if (typeof rev !== "string") return () => {};
  return (thread) => {
    eachList(thread.messages as RawMessage[], (list, messageId, kind, index) => {
      const positions = used.get(listKey(messageId, kind));
      // Parsing can move unknown items between lists; those are compared row by row on save.
      const intact = KINDS.every(
        (each) =>
          ((messages[index]?.[each] as unknown[] | undefined)?.length ?? 0) ===
          ((thread.messages[index]?.[each] as unknown[] | undefined)?.length ?? 0),
      );
      if (positions && intact) stamp(list, positions, { rev, threadId, messageId, kind });
    });
  };
}

/** Reads single messages, with their activity, of a thread that was loaded without rows. */
export function messageReader(
  db: Database,
  threadId: string,
  messages: readonly ChatMessage[],
): (index: number) => ChatMessage {
  const query = db.query<Row, [string, string]>(
    `SELECT message_id, kind, position, data FROM chat_activity
      WHERE thread_id = ? AND message_id = ? ORDER BY kind, position`,
  );
  const first = new Map<string, number>();
  messages.forEach((message, index) => {
    if (!first.has(message.id)) first.set(message.id, index);
  });
  return (index) => {
    const message = messages[index] as ChatMessage;
    if (first.get(message.id) !== index) return message;
    const filled = [{ ...message }] as RawMessage[];
    const used = hydrate(filled, query.all(threadId, message.id));
    return used.size ? parseChatMessage(filled[0]) : message;
  };
}

export type RestoreResult = {
  /** Chats rebuilt in the old form. */
  restored: number;
  /** Activity items written back into those chats. */
  items: number;
  /** Rows no chat showed any more, removed with the rest. */
  dropped: number;
  /** Chats whose record could not be read; they are left as they are. */
  failed: string[];
};

/** Puts all activity back into the chat records, the form older ORC versions read. */
export function restoreInlineActivity(db: Database): RestoreResult {
  const result: RestoreResult = { restored: 0, items: 0, dropped: 0, failed: [] };
  const ids = db
    .query<{ id: string }, []>("SELECT DISTINCT thread_id AS id FROM chat_activity")
    .all();
  for (const { id } of ids) {
    db.transaction(() => {
      const rows = readRows(db, id);
      const row = db
        .query<{ data: string }, [string]>("SELECT data FROM chat_threads WHERE id = ?")
        .get(id);
      if (!row) {
        deleteActivity(db, id);
        result.dropped += rows.length;
        return;
      }
      let data: string;
      let items = 0;
      try {
        const { activityRev: _rev, ...record } = JSON.parse(row.data) as RawThread;
        for (const positions of hydrate(record.messages as RawMessage[], rows).values())
          items += positions.length;
        data = JSON.stringify(record);
      } catch {
        result.failed.push(id);
        return;
      }
      db.query("UPDATE chat_threads SET data = ? WHERE id = ?").run(data, id);
      deleteActivity(db, id);
      result.restored++;
      result.items += items;
      result.dropped += rows.length - items;
    }).immediate();
  }
  return result;
}

/**
 * Runs the way back on a database file that nothing else has open. Returns null when there is
 * nothing to change: no file, or a database that never stored activity in rows.
 */
export function restoreInlineActivityFile(path: string): RestoreResult | null {
  if (!existsSync(path)) return null;
  const sqlite = new Database(path, { readwrite: true, create: false });
  try {
    // In WAL mode the first read takes the whole file, and fails while another process has it open.
    sqlite.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 2000");
    sqlite.exec("BEGIN EXCLUSIVE; COMMIT");
    const table = sqlite
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_activity'")
      .get();
    return table ? restoreInlineActivity(sqlite) : null;
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY"))
      throw new Error(
        "Another program has the ORC database open. Stop ORC (`orc daemon stop`) and close the desktop app, then run this again. Chats already changed stay readable.",
      );
    throw error;
  } finally {
    sqlite.close();
  }
}

/** Positions for a list, keeping those of items already stored so only new ones are written. */
function place(
  list: readonly object[],
  stored: readonly number[],
  known: (item: object) => number | undefined,
): { positions: number[]; keep: Set<number> } {
  const fixed = list.map(known);
  const keep = new Set<number>();
  const positions: number[] = [];
  let low = -1;
  for (let at = 0; at < list.length; ) {
    const own = fixed[at];
    if (own !== undefined) {
      if (own <= low) return renumber(list);
      positions.push(own);
      keep.add(at);
      low = own;
      at++;
      continue;
    }
    let end = at;
    while (end < list.length && fixed[end] === undefined) end++;
    const high = fixed[end] ?? Number.POSITIVE_INFINITY;
    const free = stored.filter((position) => position > low && position < high);
    const count = end - at;
    if (free.length < count && high - low - 1 < count) return renumber(list);
    for (let n = 0; n < count; n++) {
      const next =
        free.length >= count || high === Number.POSITIVE_INFINITY ? (free[n] ?? low + 1) : low + 1;
      positions.push(next);
      low = next;
    }
    at = end;
  }
  return { positions, keep };
}

function renumber(list: readonly object[]): { positions: number[]; keep: Set<number> } {
  return { positions: list.map((_, index) => index), keep: new Set() };
}

function unchanged(list: readonly object[], entry: Stamp): boolean {
  return (
    entry.items.length === list.length && entry.items.every((item, index) => item === list[index])
  );
}

type Placed = { list: object[]; messageId: string; kind: Kind; positions: readonly number[] };

/** Brings the rows of one chat in line with its messages and reports whether any row changed. */
function syncRows(
  db: Database,
  threadId: string,
  messages: readonly RawMessage[],
  rev: string | null,
): { changed: boolean; placed: Placed[] } {
  const upsert = db.query<unknown, [string, string, string, number, string]>(
    `INSERT INTO chat_activity (thread_id, message_id, kind, position, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET data = excluded.data WHERE data <> excluded.data`,
  );
  const remove = db.query<unknown, [string, string, string, number]>(
    "DELETE FROM chat_activity WHERE thread_id = ? AND message_id = ? AND kind = ? AND position = ?",
  );
  const storedPositions = db.query<{ position: number }, [string, string, string]>(
    `SELECT position FROM chat_activity WHERE thread_id = ? AND message_id = ? AND kind = ?
      ORDER BY position`,
  );
  let changed = false;
  let expected = 0;
  const placed: Placed[] = [];
  eachList(messages, (list, messageId, kind) => {
    if (!list.length) return;
    expected += list.length;
    const current = (entry: Stamp | undefined): entry is Stamp =>
      rev !== null &&
      entry?.rev === rev &&
      entry.threadId === threadId &&
      entry.messageId === messageId &&
      entry.kind === kind;
    const entry = listStamps.get(list);
    if (current(entry) && unchanged(list, entry)) {
      placed.push({ list, messageId, kind, positions: entry.positions });
      return;
    }
    const stored = storedPositions.all(threadId, messageId, kind).map((row) => row.position);
    const { positions, keep } = place(list, stored, (item) => {
      const mark = itemStamps.get(item);
      return mark && current(mark.stamp) ? mark.stamp.positions[mark.index] : undefined;
    });
    list.forEach((item, index) => {
      if (keep.has(index)) return;
      const position = positions[index] as number;
      if (upsert.run(threadId, messageId, kind, position, JSON.stringify(item)).changes)
        changed = true;
    });
    const assigned = new Set(positions);
    for (const position of stored) {
      if (assigned.has(position)) continue;
      remove.run(threadId, messageId, kind, position);
      changed = true;
    }
    placed.push({ list, messageId, kind, positions });
  });
  if (countRows(db, threadId) !== expected) {
    const wanted = new Set(placed.map((each) => listKey(each.messageId, each.kind)));
    const lists = db
      .query<{ message_id: string; kind: Kind }, [string]>(
        "SELECT DISTINCT message_id, kind FROM chat_activity WHERE thread_id = ?",
      )
      .all(threadId);
    for (const list of lists) {
      if (wanted.has(listKey(list.message_id, list.kind))) continue;
      db.query("DELETE FROM chat_activity WHERE thread_id = ? AND message_id = ? AND kind = ?").run(
        threadId,
        list.message_id,
        list.kind,
      );
      changed = true;
    }
  }
  return { changed, placed };
}

function countRows(db: Database, threadId: string): number {
  return (
    db
      .query<{ n: number }, [string]>("SELECT count(*) AS n FROM chat_activity WHERE thread_id = ?")
      .get(threadId)?.n ?? 0
  );
}

export function deleteActivity(db: Database, threadId: string): void {
  db.query("DELETE FROM chat_activity WHERE thread_id = ?").run(threadId);
}

function withoutRows(messages: readonly RawMessage[]): RawMessage[] {
  const slim = [...messages];
  eachList(messages, (list, _messageId, kind, index) => {
    if (list.length) slim[index] = { ...(slim[index] as RawMessage), [kind]: [] };
  });
  return slim;
}

export type StoredMessages = { messages: readonly ChatMessage[]; activityRev: string | null };

/**
 * Writes a chat's activity rows and hands `write` the record to store beside them, in one
 * transaction. `write` returning false means this writer lost the chat: everything rolls back.
 */
export function saveWithActivity(
  db: Database,
  threadId: string,
  messages: readonly ChatMessage[],
  write: (stored: StoredMessages) => boolean,
): boolean {
  const lost = Symbol();
  const all = messages as readonly RawMessage[];
  try {
    db.transaction(() => {
      const kept = unconvertible.get(db)?.has(threadId) ?? false;
      const rev = kept
        ? null
        : (db
            .query<{ rev: string | null }, [string]>(
              `SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.activityRev') END AS rev
                FROM chat_threads WHERE id = ?`,
            )
            .get(threadId)?.rev ?? null);
      const converting = !kept && countRows(db, threadId) === 0;
      if (kept) deleteActivity(db, threadId);
      const { changed, placed } = kept
        ? { changed: false, placed: [] }
        : syncRows(db, threadId, all, rev);
      if (!placed.length || (converting && !rebuilds(db, threadId, all))) {
        if (!write({ messages, activityRev: null })) throw lost;
        return;
      }
      const next = changed || rev === null ? crypto.randomUUID() : rev;
      if (!write({ messages: withoutRows(all) as ChatMessage[], activityRev: next })) throw lost;
      for (const { list, messageId, kind, positions } of placed) {
        const entry = listStamps.get(list);
        if (entry?.positions === positions) entry.rev = next;
        else stamp(list, positions, { rev: next, threadId, messageId, kind });
      }
    }).immediate();
    return true;
  } catch (error) {
    if (error === lost) return false;
    throw error;
  }
}

/** Rebuilds a chat from the rows just written; on any difference the rows are dropped. */
function rebuilds(db: Database, threadId: string, messages: readonly RawMessage[]): boolean {
  const copy = JSON.parse(JSON.stringify(withoutRows(messages))) as RawMessage[];
  hydrate(copy, readRows(db, threadId));
  if (JSON.stringify(copy) === JSON.stringify(messages)) return true;
  deleteActivity(db, threadId);
  const ids = unconvertible.get(db) ?? new Set<string>();
  unconvertible.set(db, ids.add(threadId));
  logger.warn(
    `Activity of chat ${threadId} did not rebuild identically; the chat stays in the old form`,
  );
  return false;
}
