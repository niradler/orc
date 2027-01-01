import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { SessionMessageStore } from "../session-messages.js";

type Session = {
  id: string;
  backend?: string;
  native?: string | null;
  status?: string;
  title?: string | null;
};

function fixture(sessions: Session[] = []) {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE gateway_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    backend TEXT NOT NULL,
    runtime_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    title TEXT,
    last_activity_at INTEGER
  )`);
  for (const session of sessions) {
    db.query(
      "INSERT INTO gateway_sessions (id, backend, runtime_session_id, status, title) VALUES (?,?,?,?,?)",
    ).run(
      session.id,
      session.backend ?? "claude",
      session.native === undefined ? `native-${session.id}` : session.native,
      session.status ?? "idle",
      session.title ?? null,
    );
  }
  let time = 1_000_000;
  const store = new SessionMessageStore(db, () => time);
  return {
    db,
    store,
    now: () => time,
    advance: (milliseconds: number) => {
      time += milliseconds;
    },
  };
}

const human = { kind: "human" as const, label: "human relay (test)" };
const agent = (id: string) => ({
  kind: "session" as const,
  session_id: id,
  label: `session ${id}`,
});

test("resolves a native target id and delivers only at a claimed safe point", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude", native: "native-1" },
    { id: "s2", backend: "codex", native: "native-2" },
  ]);
  try {
    const message = store.create({ session_id: "native-2", body: "hello" }, human);
    expect(message).toMatchObject({
      target_session_id: "s2",
      target_native_id: "native-2",
      target_backend: "codex",
      state: "queued",
      hop: 0,
    });
    expect(store.claim("claude", "native-1")).toEqual([]);
    const claimed = store.claim("codex", "native-2");
    expect(claimed.map((entry) => entry.id)).toEqual([message.id]);
    expect(store.get(message.id).state).toBe("delivering");
    store.deliver([message.id], "hook");
    expect(store.get(message.id)).toMatchObject({
      state: "delivered",
      delivered_via: "hook",
    });
    expect(store.claim("codex", "native-2")).toEqual([]);
  } finally {
    db.close();
  }
});

test("finds the chat behind a session by index, past malformed rows", () => {
  const { db, store } = fixture([
    { id: "s1", native: "native-1" },
    { id: "s2", native: "native-2" },
  ]);
  try {
    const insert = db.query("INSERT INTO chat_threads VALUES (?, 'Chat', ?, ?)");
    for (let index = 0; index < 300; index++)
      insert.run(`other-${index}`, index, JSON.stringify({ sourceId: `o-${index}` }));
    insert.run("broken", 900, "{");
    insert.run("by-source", 901, JSON.stringify({ sourceId: "s1", backend: "claude" }));
    insert.run("by-native", 902, JSON.stringify({ runtimeId: "native-2", backend: "claude-cli" }));
    insert.run("chat-only", 903, JSON.stringify({ runtimeId: "native-3", backend: "claude" }));
    const queries = spyOn(db, "query");
    const targets = ["s1", "s2", "native-3"].map(
      (id) => store.create({ session_id: id, body: "hello" }, human).target_session_id,
    );
    const lookups = new Set(
      queries.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => /FROM chat_threads\s+WHERE json_/.test(sql)),
    );
    queries.mockRestore();
    expect(targets).toEqual(["by-source", "by-native", "chat-only"]);
    expect(lookups.size).toBe(3);
    for (const sql of lookups) {
      const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
      expect(plan.some((row) => row.detail.startsWith("SEARCH chat_threads USING INDEX"))).toBe(
        true,
      );
    }
  } finally {
    db.close();
  }
});

test("continues a correlated reply chain and blocks the fourth hop", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude" },
    { id: "s2", backend: "codex" },
  ]);
  try {
    const request = store.create({ session_id: "s1", body: "question" }, human);
    const first = store.create(
      { session_id: "s2", body: "one", reply_to: request.id },
      agent("s1"),
    );
    expect(first.hop).toBe(1);
    const second = store.create({ session_id: "s1", body: "two", reply_to: first.id }, agent("s2"));
    expect(second.hop).toBe(2);
    const third = store.create(
      { session_id: "s2", body: "three", reply_to: second.id },
      agent("s1"),
    );
    expect(third.hop).toBe(3);
    expect(() =>
      store.create({ session_id: "s1", body: "four", reply_to: third.id }, agent("s2")),
    ).toThrow(/hop limit/);
  } finally {
    db.close();
  }
});

test("an uncorrelated send continues the turn trigger and a fresh chain starts at hop 1", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude" },
    { id: "s2", backend: "codex" },
  ]);
  try {
    const trigger = store.create(
      { session_id: "s1", body: "trigger" },
      agent("s2"),
      null,
      undefined,
      1,
    );
    expect(trigger.hop).toBe(2);
    expect(store.triggerHopForRequests([trigger.id])).toBe(2);
    expect(store.triggerHopForRequests([])).toBe(0);
    expect(
      store.create({ session_id: "s2", body: "continues" }, agent("s1"), null, undefined, 2).hop,
    ).toBe(3);
    expect(() =>
      store.create({ session_id: "s2", body: "too deep" }, agent("s1"), null, undefined, 3),
    ).toThrow(/hop limit/);
    // No trigger request: a human-started chain begins at hop 1.
    expect(store.create({ session_id: "s2", body: "fresh" }, agent("s1")).hop).toBe(1);
  } finally {
    db.close();
  }
});

test("a correlated reply derives its depth from the answered request, not the inbox", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude" },
    { id: "s2", backend: "codex" },
  ]);
  try {
    const request = store.create({ session_id: "s1", body: "human request" }, human);
    // A higher-hop unrelated message sits in the sender's retained inbox.
    const higher = store.create(
      { session_id: "s1", body: "unrelated" },
      agent("s2"),
      null,
      undefined,
      2,
    );
    expect(higher.hop).toBe(3);
    expect(
      store.create({ session_id: "s2", body: "answer", reply_to: request.id }, agent("s1")).hop,
    ).toBe(1);
  } finally {
    db.close();
  }
});

test("counts only the proven trigger window and resets interrupted in-flight hops", () => {
  const { db, store, now } = fixture([{ id: "s1", backend: "claude" }]);
  try {
    const windowStart = now();
    const delivered = store.create(
      { session_id: "s1", body: "in window" },
      agent("s2"),
      null,
      undefined,
      2,
    );
    store.claim("claude", "native-s1");
    store.deliver([delivered.id], "hook");
    expect(store.triggerHopForTarget("s1", windowStart)).toBe(3);
    // A window that begins after delivery does not include it.
    expect(store.triggerHopForTarget("s1", (store.get(delivered.id).delivered_at ?? 0) + 1)).toBe(
      0,
    );

    // Unprovable window: only in-flight rows count.
    const inFlight = store.create(
      { session_id: "s1", body: "delivering" },
      agent("s2"),
      null,
      undefined,
      1,
    );
    expect(inFlight.hop).toBe(2);
    store.claim("claude", "native-s1");
    expect(store.triggerHopForTarget("s1", null)).toBe(2);
    // A restart interrupts in-flight rows, so a later turn starts fresh.
    store.interruptInFlight();
    expect(store.triggerHopForTarget("s1", null)).toBe(0);
  } finally {
    db.close();
  }
});

test("caps one sender and target per rolling hour", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude" },
    { id: "s2", backend: "codex" },
  ]);
  try {
    for (let index = 0; index < 20; index++)
      store.create({ session_id: "s1", body: `message ${index}` }, agent("s2"));
    expect(() => store.create({ session_id: "s1", body: "late" }, agent("s2"))).toThrow(
      /Hourly message limit/,
    );
    expect(store.create({ session_id: "s1", body: "human" }, human).state).toBe("queued");
  } finally {
    db.close();
  }
});

test("returns the same row for a retried request id", () => {
  const { db, store } = fixture([
    { id: "s1", backend: "claude" },
    { id: "s2", backend: "claude" },
  ]);
  try {
    const first = store.create(
      { session_id: "s1", body: "only once", request_id: "retry-1" },
      agent("s2"),
    );
    expect(
      store.create({ session_id: "s1", body: "only once", request_id: "retry-1" }, agent("s2")).id,
    ).toBe(first.id);
    expect(() =>
      store.create({ session_id: "s1", body: "different", request_id: "retry-1" }, agent("s2")),
    ).toThrow(/different message/);
    expect(() =>
      store.create({ session_id: "s2", body: "other", request_id: "retry-1" }, agent("s2")),
    ).toThrow(/different session/);
  } finally {
    db.close();
  }
});

test("rejects a live session without a context-capable hook but accepts a stopped one", () => {
  const { db, store } = fixture([
    { id: "cursor", backend: "cursor", status: "running" },
    { id: "ended", backend: "cursor", status: "stopped" },
  ]);
  try {
    expect(() => store.create({ session_id: "cursor", body: "hello" }, human)).toThrow(
      /cannot receive messages while running/,
    );
    expect(store.create({ session_id: "ended", body: "hello" }, human).target_session_id).toBe(
      "ended",
    );
  } finally {
    db.close();
  }
});

test("reorders and cancels queued messages while leaving delivered rows alone", () => {
  const { db, store } = fixture([{ id: "s1", backend: "claude" }]);
  try {
    const first = store.create({ session_id: "s1", body: "first" }, human);
    const second = store.create({ session_id: "s1", body: "second" }, human);
    expect(store.move(second.id, "up").position).toBe(0);
    expect(store.list("s1").map((entry) => entry.body)).toEqual(["second", "first"]);
    expect(store.cancel(first.id).state).toBe("cancelled");
    store.claim("claude", "native-s1");
    store.deliver([second.id], "hook");
    expect(() => store.cancel(second.id)).toThrow(/Only a queued message/);
    expect(() => store.move(second.id, "up")).toThrow(/Only a queued message/);
  } finally {
    db.close();
  }
});

test("marks rows abandoned by a previous process as interrupted and never retries them", () => {
  const { db, store } = fixture([{ id: "s1", backend: "claude" }]);
  try {
    const message = store.create({ session_id: "s1", body: "in flight" }, human);
    store.claim("claude", "native-s1");
    expect(store.interruptInFlight()).toBe(1);
    expect(store.get(message.id)).toMatchObject({
      state: "interrupted",
      delivery_error: "ORC restarted while delivering this message",
    });
    expect(store.claim("claude", "native-s1")).toEqual([]);
    const card = store.create({ session_id: "s1", mode: "notify", body: "brief" }, human, {
      kind: "notify",
      title: "Brief",
      summary: "brief",
    });
    expect(store.claimNotify(["s1"]).map((m) => m.id)).toEqual([card.id]);
    expect(store.interruptInFlight()).toBe(0);
    expect(store.get(card.id).state).toBe("queued");
  } finally {
    db.close();
  }
});

test("migrates a legacy session_messages table missing the delivery column", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE gateway_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      backend TEXT NOT NULL,
      runtime_session_id TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      title TEXT,
      last_activity_at INTEGER
    )`);
    db.query(
      "INSERT INTO gateway_sessions (id, backend, runtime_session_id, status) VALUES ('s1', 'claude', 'native-s1', 'running')",
    ).run();
    db.exec(`CREATE TABLE session_messages (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      target_session_id TEXT NOT NULL,
      target_native_id TEXT,
      target_backend TEXT NOT NULL,
      sender_kind TEXT NOT NULL,
      sender_session_id TEXT,
      sender_native_id TEXT,
      sender_backend TEXT,
      sender_label TEXT NOT NULL,
      sender_key TEXT NOT NULL,
      body TEXT NOT NULL,
      position INTEGER NOT NULL,
      hop INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued',
      delivered_via TEXT,
      delivery_error TEXT,
      request_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER
    )`);
    const store = new SessionMessageStore(db, () => 2_000_000);
    const created = store.create(
      { session_id: "s1", body: "done" },
      { kind: "system", session_id: "child-1", label: "child session Worker" },
      {
        kind: "child_outcome",
        session_id: "child-1",
        title: "Worker",
        outcome: "finished",
        summary: "All green",
      },
    );
    expect(store.get(created.id).delivery).toMatchObject({
      kind: "child_outcome",
      session_id: "child-1",
      title: "Worker",
      outcome: "finished",
      summary: "All green",
    });
  } finally {
    db.close();
  }
});

function answered(
  store: SessionMessageStore,
  requestIds: string[],
  senderSessionId = "child",
  targetSessionId = "parent",
): boolean {
  return store.hasReplyForRequest({ senderSessionId, targetSessionId, requestIds });
}

test("only a delivered reply answers a request; queued and in-flight do not", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const first = store.create({ session_id: "child", body: "first question" }, agent("parent"));
  const second = store.create({ session_id: "child", body: "second question" }, agent("parent"));
  const reply = store.create(
    { session_id: "parent", body: "answer one", reply_to: first.id },
    agent("child"),
  );

  // Queued is durable but not delivered, so it is not an answer yet.
  expect(reply.state).toBe("queued");
  expect(answered(store, [first.id])).toBe(false);

  // In flight is still not delivered.
  store.claimTarget("parent");
  expect(store.get(reply.id).state).toBe("delivering");
  expect(answered(store, [first.id])).toBe(false);

  store.deliver([reply.id], "chat");
  expect(answered(store, [first.id])).toBe(true);

  // Answering one request in a multi-request batch is not the whole batch.
  expect(answered(store, [first.id, second.id])).toBe(false);
  // The reservation already covers the answered request; only the other is open.
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [first.id, second.id],
    }),
  ).toEqual([second.id]);
});

test("a notify-mode delivery is an FYI, never an answer", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const note = store.create(
    { session_id: "parent", body: "fyi", reply_to: request.id, mode: "notify" },
    agent("child"),
    { kind: "notify", title: "fyi", summary: "fyi" },
  );
  store.claimNotify(["parent"]);
  store.deliver([note.id], "chat");
  expect(store.get(note.id).state).toBe("delivered");
  expect(answered(store, [request.id])).toBe(false);
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([request.id]);
});

test("a parent's fallback cannot reserve a peer's request in the same turn", () => {
  const { db, store } = fixture([{ id: "parent" }, { id: "child" }, { id: "peer" }]);
  try {
    const peer = store.create({ session_id: "child", body: "peer question" }, agent("peer"));
    const parent = store.create({ session_id: "child", body: "parent question" }, agent("parent"));
    const batch = [peer.id, parent.id];
    const open = (targetSessionId: string) =>
      store.openRequestIds({ senderSessionId: "child", targetSessionId, requestIds: batch });
    expect(open("parent")).toEqual([parent.id]);
    store.create({ session_id: "parent", body: "report" }, agent("child"), null, open("parent"));
    store.claimTarget("parent");
    expect(open("parent")).toEqual([]);
    expect(open("peer")).toEqual([peer.id]);
    const answer = store.create(
      { session_id: "peer", body: "peer answer", reply_to: peer.id },
      agent("child"),
    );
    expect(answer.target_session_id).toBe("peer");
    expect(store.claimTarget("peer").map((m) => m.id)).toEqual([answer.id]);
  } finally {
    db.close();
  }
});

test("a queued automatic fallback reserves the request and an explicit reply supersedes it", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  // Fallback first: the child finished before its explicit reply was consumed.
  const fallback = store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [
    request.id,
  ]);
  expect(fallback.state).toBe("queued");
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);

  // The explicit reply wins the reservation and the queued fallback is dropped.
  const reply = store.create(
    { session_id: "parent", body: "real answer", reply_to: request.id },
    agent("child"),
  );
  expect(store.get(fallback.id).state).toBe("cancelled");
  expect(store.claimTarget("parent").map((entry) => entry.id)).toEqual([reply.id]);
});

test("a superseded fallback is revived when the explicit reply fails", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const fallback = store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [
    request.id,
  ]);
  const reply = store.create(
    { session_id: "parent", body: "real answer", reply_to: request.id },
    agent("child"),
  );
  expect(store.get(fallback.id).state).toBe("cancelled");

  // The reply dies before the parent consumes it.
  const claimed = store.claimTarget("parent");
  expect(claimed.map((entry) => entry.id)).toEqual([reply.id]);
  store.failed([reply.id], "delivery failed");

  // The original turn-end card returns to the queue and owns the request again.
  expect(store.get(fallback.id).state).toBe("queued");
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);
  // Exactly that one result is delivered, with its original content.
  const delivered = store.claimTarget("parent");
  expect(delivered.map((entry) => entry.id)).toEqual([fallback.id]);
  expect(delivered[0]?.body).toBe("auto card");
});

test("a superseded fallback is revived when the explicit reply is interrupted by a restart", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const fallback = store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [
    request.id,
  ]);
  store.create({ session_id: "parent", body: "real answer", reply_to: request.id }, agent("child"));
  expect(store.get(fallback.id).state).toBe("cancelled");

  store.claimTarget("parent");
  expect(store.interruptInFlight()).toBe(1);

  expect(store.get(fallback.id).state).toBe("queued");
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);
  expect(store.claimTarget("parent").map((entry) => entry.id)).toEqual([fallback.id]);
});

test("a delivered reply keeps its request and a later failure revives nothing", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const fallback = store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [
    request.id,
  ]);
  const reply = store.create(
    { session_id: "parent", body: "real answer", reply_to: request.id },
    agent("child"),
  );
  store.claimTarget("parent");
  store.deliver([reply.id], "chat");
  expect(answered(store, [request.id])).toBe(true);

  // An unrelated message failing must not touch this request's result.
  const unrelated = store.create({ session_id: "parent", body: "other" }, agent("other-child"));
  store.claimTarget("parent");
  store.failed([unrelated.id], "delivery failed");
  // Even a late failure signal for the already-delivered reply is a no-op.
  store.failed([reply.id], "late failure");

  expect(store.get(fallback.id).state).toBe("cancelled");
  expect(answered(store, [request.id])).toBe(true);
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);
});

test("a pruned superseded fallback leaves the request open when the reply dies", () => {
  const { store, advance } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const fallback = store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [
    request.id,
  ]);
  const reply = store.create(
    { session_id: "parent", body: "real answer", reply_to: request.id },
    agent("child"),
  );
  expect(store.get(fallback.id).state).toBe("cancelled");

  // Age the cancelled fallback past retention and let a create trigger prune().
  advance(7 * 24 * 60 * 60 * 1000 + 1_000);
  store.create({ session_id: "parent", body: "trigger prune" }, agent("parent"));
  expect(() => store.get(fallback.id)).toThrow();

  store.claimTarget("parent");
  store.failed([reply.id], "delivery failed");
  // Nothing to revive: the request is simply open for a later notification.
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([request.id]);
});

test("a reply queued before the fallback leaves no open request", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  store.create({ session_id: "parent", body: "answer", reply_to: request.id }, agent("child"));
  // The caller must see nothing open, so no fallback is queued behind the reply.
  expect(
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);
});

test("a failed, cancelled or interrupted reply releases its request", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const open = () =>
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    });
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));

  const failed = store.create(
    { session_id: "parent", body: "answer", reply_to: request.id },
    agent("child"),
  );
  store.claimTarget("parent");
  store.failed([failed.id], "delivery failed");
  expect(answered(store, [request.id])).toBe(false);
  expect(open()).toEqual([request.id]);

  const interrupted = store.create(
    { session_id: "parent", body: "answer two", reply_to: request.id },
    agent("child"),
  );
  store.claimTarget("parent");
  store.interrupted([interrupted.id]);
  expect(open()).toEqual([request.id]);

  const cancelled = store.create(
    { session_id: "parent", body: "answer three", reply_to: request.id },
    agent("child"),
  );
  store.cancel(cancelled.id);
  expect(open()).toEqual([request.id]);
});

test("a second explicit reply for one request returns the existing receipt", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const first = store.create(
    { session_id: "parent", body: "answer", reply_to: request.id },
    agent("child"),
  );
  const second = store.create(
    { session_id: "parent", body: "answer", reply_to: request.id },
    agent("child"),
  );
  expect(second.id).toBe(first.id);
  expect(store.list("parent").filter((entry) => entry.reply_to === request.id)).toHaveLength(1);
});

test("a reply arriving after the fallback is claimed returns that result, not a duplicate", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  store.create({ session_id: "parent", body: "auto card" }, agent("child"), null, [request.id]);
  const claimed = store.claimTarget("parent");
  expect(claimed.map((entry) => entry.state)).toEqual(["delivering"]);
  const reply = store.create(
    { session_id: "parent", body: "explicit answer", reply_to: request.id },
    agent("child"),
  );
  expect(claimed[0]?.id).toBe(reply.id);
  expect(store.list("parent").filter((entry) => entry.state === "queued")).toHaveLength(0);
});

test("a reply interrupted by a restart releases its request and a later reply takes over", () => {
  const { store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const open = () =>
    store.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    });
  const first = store.create(
    { session_id: "parent", body: "answer", reply_to: request.id },
    agent("child"),
  );
  store.claimTarget("parent");
  expect(store.interruptInFlight()).toBe(1);
  expect(store.get(first.id).state).toBe("interrupted");
  expect(open()).toEqual([request.id]);

  // The stale reservation must not swallow the retry; the new reply owns it.
  const retry = store.create(
    { session_id: "parent", body: "answer again", reply_to: request.id },
    agent("child"),
  );
  expect(open()).toEqual([]);
  store.claimTarget("parent");
  store.deliver([retry.id], "chat");
  expect(answered(store, [request.id])).toBe(true);
});

test("a queued reply stays reserved across a restart", () => {
  const { db, store } = fixture([
    { id: "parent", backend: "claude", native: "native-parent" },
    { id: "child", backend: "claude", native: "native-child" },
  ]);
  const request = store.create({ session_id: "child", body: "question" }, agent("parent"));
  const reply = store.create(
    { session_id: "parent", body: "answer", reply_to: request.id },
    agent("child"),
  );
  const restarted = new SessionMessageStore(db, () => 2_000_000);
  expect(restarted.get(reply.id).state).toBe("queued");
  expect(
    restarted.openRequestIds({
      senderSessionId: "child",
      targetSessionId: "parent",
      requestIds: [request.id],
    }),
  ).toEqual([]);
});
