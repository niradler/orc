import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { hostname } from "node:os";
import { type ChatThread, parseChatThread } from "@orcai/core/chat";
import { SESSION_MESSAGE_HOURLY_LIMIT, type SessionMessage } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { reconcileChatTurnLeases } from "../chat-recovery.js";
import {
  continuesPrivateWork,
  loadHeldResults,
  recordNativeOutcome,
  releaseHeldResults,
  saveChildOutcome,
} from "../sessions/child-results.js";
import { childWorkCounts } from "../sessions/control.js";
import { formatNativeStarter } from "../sessions/native-starter.js";
import { activeTurns, chatControl, turnKey } from "../sessions/turns.js";
import { setupTestApp, teardownTestApp } from "./helpers.js";

beforeAll(() => {
  setupTestApp();
});
afterAll(teardownTestApp);

function buildChat(backend: string, extra: Record<string, unknown> = {}): ChatThread {
  const id = crypto.randomUUID();
  return parseChatThread({
    id,
    title: `${backend} chat`,
    config: { agent: backend },
    cwd: process.cwd(),
    host: null,
    backend,
    sourceId: null,
    runtimeId: `native-${id}`,
    messages: [],
    updatedAt: Date.now(),
    ...extra,
  });
}

function finishedTurn(origin: Record<string, unknown>): Record<string, unknown> {
  return { runId: crypto.randomUUID(), startedAt: 1_000, status: "completed", epoch: 1, ...origin };
}

function seedFamily(
  parentBackend: string,
  childBackend: string,
  extra: Record<string, unknown> = {},
): { parent: ChatThread; child: ChatThread; request: SessionMessage } {
  const chats = new ChatStore(getSqlite());
  const parent = buildChat(parentBackend);
  const child = buildChat(childBackend, {
    spawnedBy: { sessionId: parent.id, label: parent.title, at: 1 },
    messages: [{ id: crypto.randomUUID(), role: "assistant", content: "the answer", timestamp: 1 }],
    turn: finishedTurn({ origin: "spawn", originSessionId: parent.id }),
    ...extra,
  });
  chats.save(parent);
  chats.save(child);
  const request = new SessionMessageStore(getSqlite()).spawnRequest({
    target: { id: child.id, backend: childBackend, runtimeId: child.runtimeId },
    parent: {
      kind: "session",
      session_id: parent.id,
      native_id: parent.runtimeId ?? null,
      backend: parentBackend,
      label: parent.title,
    },
    body: "find the answer",
  });
  return { parent, child, request };
}

function notesFor(parentId: string): { body: string; state: string }[] {
  return getSqlite()
    .query<{ body: string; state: string }, [string]>(
      "SELECT body, state FROM session_messages WHERE target_session_id = ? ORDER BY created_at, id",
    )
    .all(parentId);
}

function finish(child: ChatThread): void {
  saveChildOutcome(child, { id: crypto.randomUUID(), outcome: "finished" }, () =>
    new ChatStore(getSqlite()).save(child),
  );
}

const deadTurn = (): Record<string, unknown> => ({
  turn: {
    runId: crypto.randomUUID(),
    startedAt: 1_000,
    status: "running",
    pid: 2_147_483_647,
    host: hostname(),
    lastHeartbeatAt: 2_000,
    epoch: 1,
  },
});

test.each([
  ["claude", "codex"],
  ["codex", "claude"],
  ["opencode", "pi"],
  ["pi", "opencode"],
])("a %s parent gets one saved result from a %s child", (parentBackend, childBackend) => {
  const { parent, child } = seedFamily(parentBackend, childBackend);
  finish(child);
  finish(child);
  const notes = notesFor(parent.id);
  expect(notes).toHaveLength(1);
  expect(notes[0]?.state).toBe("queued");
  expect(notes[0]?.body).toContain("outcome=finished");
  expect(notes[0]?.body).toContain("the answer");
});

test("a restart tells the parent once and a later result still counts", async () => {
  const { parent, child } = seedFamily("codex", "claude", deadTurn());
  await reconcileChatTurnLeases({ db: getSqlite() });
  await reconcileChatTurnLeases({ db: getSqlite() });
  expect(notesFor(parent.id)).toHaveLength(1);
  expect(notesFor(parent.id)[0]?.body).toContain("outcome=interrupted");

  const resumed = new ChatStore(getSqlite()).get(child.id);
  if (!resumed) throw new Error("child chat is missing");
  finish(resumed);
  expect(notesFor(parent.id)).toHaveLength(2);
  expect(notesFor(parent.id)[1]?.body).toContain("outcome=finished");
});

test.each([
  ["a human turn", { origin: "human" }],
  ["an unrelated session", { origin: "session", originSessionId: "stranger" }],
  ["a follow-up of a human turn", { origin: "system", continuesPrivate: true }],
  ["an unknown origin", {}],
])("%s reaches the parent without its text", (_name, origin) => {
  const { parent, child } = seedFamily("claude", "codex", { turn: finishedTurn(origin) });
  finish(child);
  const notes = notesFor(parent.id);
  expect(notes).toHaveLength(1);
  expect(notes[0]?.body).toContain("its text is not included");
  expect(notes[0]?.body).not.toContain("the answer");
});

test("a mixed batch with an unrelated sender keeps its text private", () => {
  const { parent, child, request } = seedFamily("claude", "codex");
  const stranger = buildChat("claude");
  new ChatStore(getSqlite()).save(stranger);
  const sent = new SessionMessageStore(getSqlite()).enqueue(
    { session_id: child.id, body: "unrelated question", mode: "queue" },
    { kind: "session", session_id: stranger.id, backend: "claude", label: "stranger" },
  );
  child.turn = parseChatThread({
    ...child,
    turn: finishedTurn({
      origin: "session",
      originSessionId: parent.id,
      originRequestIds: [request.id, sent.message.id],
    }),
  }).turn;
  finish(child);
  expect(notesFor(parent.id)[0]?.body).not.toContain("the answer");
});

test("a message an unrelated session slipped into the turn keeps its text private", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const stranger = buildChat("claude");
  new ChatStore(getSqlite()).save(stranger);
  const mails = new SessionMessageStore(getSqlite());
  const sent = mails.enqueue(
    { session_id: child.id, body: "unrelated question", mode: "queue" },
    { kind: "session", session_id: stranger.id, backend: "claude", label: "stranger" },
  );
  expect(mails.take(sent.message.id)).toBe(true);
  finish(child);
  expect(notesFor(parent.id)[0]?.body).not.toContain("the answer");
});

test.each([
  ["a person's turn whose background task already ended", { origin: "human" }, true],
  ["a parent's own turn", { origin: "spawn" }, false],
  ["a person's turn cut off by a restart", { origin: "human", status: "interrupted" }, true],
  [
    "a failed turn that continued a person's work",
    { origin: "system", continuesPrivate: true, status: "failed" },
    true,
  ],
  ["a parent's own failed turn", { origin: "spawn", status: "failed" }, false],
])("a parent message after %s", (_name, turn, expected) => {
  const { child } = seedFamily("claude", "codex", {
    turn: finishedTurn({ ranBackgroundTasks: !("status" in turn), ...turn }),
  });
  expect(continuesPrivateWork(child, "session")).toBe(expected);
});

test("a parent message after a person's turn without background tasks is not private", () => {
  const { child } = seedFamily("claude", "codex", { turn: finishedTurn({ origin: "human" }) });
  expect(continuesPrivateWork(child, "session")).toBe(false);
  expect(continuesPrivateWork(child, "system")).toBe(true);
});

test("a failed save leaves no note behind", () => {
  const { parent, child } = seedFamily("claude", "codex");
  expect(() =>
    saveChildOutcome(child, { id: crypto.randomUUID(), outcome: "finished" }, () => {
      throw new Error("disk full");
    }),
  ).toThrow("disk full");
  expect(notesFor(parent.id)).toEqual([]);
});

function spawnedBy(parent: ChatThread): Record<string, unknown> {
  return { spawnedBy: { sessionId: parent.id, label: parent.title, at: 1 } };
}

function sessionSender(
  chat: ChatThread,
): Parameters<SessionMessageStore["spawnRequest"]>[0]["parent"] {
  return {
    kind: "session",
    session_id: chat.id,
    native_id: chat.runtimeId ?? null,
    backend: chat.backend,
    label: chat.title,
  };
}

function seedGrandchild(child: ChatThread, extra: Record<string, unknown> = {}): ChatThread {
  const grandchild = buildChat("claude", { ...spawnedBy(child), ...extra });
  new ChatStore(getSqlite()).save(grandchild);
  return grandchild;
}

function heldBy(chatId: string): ChatThread["heldResult"] {
  return new ChatStore(getSqlite()).get(chatId)?.heldResult;
}

test("a result waits for a grandchild's held result, then for its undelivered note", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const mails = new SessionMessageStore(getSqlite());
  const grandchild = seedGrandchild(child);
  const request = mails.spawnRequest({
    target: { id: grandchild.id, backend: "claude", runtimeId: grandchild.runtimeId },
    parent: sessionSender(child),
    body: "find a part of the answer",
  });
  new ChatStore(getSqlite()).save({
    ...grandchild,
    heldResult: { eventId: "grandchild", requestIds: [request.id], human: false },
    turn: parseChatThread({
      ...grandchild,
      turn: finishedTurn({
        origin: "spawn",
        backgroundTasks: [{ kind: "shell", id: "tests", label: "tests" }],
      }),
    }).turn,
  });
  finish(child);
  releaseHeldResults();
  releaseHeldResults();
  expect(notesFor(parent.id)).toEqual([]);

  new ChatStore(getSqlite()).save({
    ...grandchild,
    heldResult: { eventId: "grandchild", requestIds: [request.id], human: false },
  });
  releaseHeldResults();
  expect(heldBy(grandchild.id)).toBeUndefined();
  expect(notesFor(child.id).filter((note) => note.state === "queued")).toHaveLength(1);
  releaseHeldResults();
  expect(notesFor(parent.id)).toEqual([]);

  const note = mails.claimTarget(child.id);
  mails.deliver(
    note.map((message) => message.id),
    "chat",
  );
  releaseHeldResults();
  releaseHeldResults();
  expect(notesFor(parent.id)).toHaveLength(1);
  expect(notesFor(parent.id)[0]?.body).toContain("the answer");
  expect(heldBy(child.id)).toBeUndefined();
});

test("a grandchild's held result whose request is gone does not block the child", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const grandchild = seedGrandchild(child, {
    heldResult: { eventId: "stale", requestIds: ["pruned-request"], human: false },
  });
  finish(child);
  releaseHeldResults();
  releaseHeldResults();
  expect(heldBy(grandchild.id)).toBeUndefined();
  expect(notesFor(parent.id)).toHaveLength(1);
});

test("a result waits for the child's background tasks", () => {
  const { parent, child } = seedFamily("claude", "codex", {
    turn: finishedTurn({
      origin: "spawn",
      backgroundTasks: [{ kind: "shell", id: "build", label: "build" }],
    }),
  });
  finish(child);
  releaseHeldResults();
  expect(notesFor(parent.id)).toEqual([]);
  expect(heldBy(child.id)).toBeDefined();

  new ChatStore(getSqlite()).save({
    ...child,
    turn: parseChatThread({ ...child, turn: finishedTurn({ origin: "spawn" }) }).turn,
  });
  releaseHeldResults();
  expect(notesFor(parent.id)).toHaveLength(1);
});

test("a result that could not be stored is kept and sent later", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const enqueue = spyOn(SessionMessageStore.prototype, "enqueue").mockImplementationOnce(() => {
    throw new Error("queue is full");
  });
  try {
    finish(child);
    expect(notesFor(parent.id)).toEqual([]);
    expect(heldBy(child.id)).toBeDefined();
    releaseHeldResults();
    expect(notesFor(parent.id)).toHaveLength(1);
  } finally {
    enqueue.mockRestore();
  }
});

test("a human turn leaves a waiting result alone", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const held = { eventId: "first", requestIds: ["request"], human: false };
  child.heldResult = held;
  child.turn = parseChatThread({ ...child, turn: finishedTurn({ origin: "human" }) }).turn;
  finish(child);
  expect(heldBy(child.id)).toEqual(held);
  expect(notesFor(parent.id)).toEqual([]);
});

test("a held result is not sent once its request was answered", () => {
  const { parent, child, request } = seedFamily("claude", "codex");
  const running = seedGrandchild(child);
  const waiting = spyOn(chatControl(), "running").mockImplementation((id) => id === running.id);
  try {
    finish(child);
    expect(heldBy(child.id)).toBeDefined();
  } finally {
    waiting.mockRestore();
  }
  new SessionMessageStore(getSqlite()).enqueue(
    { session_id: parent.id, body: "explicit answer", mode: "queue", reply_to: request.id },
    sessionSender(child),
  );
  releaseHeldResults();
  expect(heldBy(child.id)).toBeUndefined();
  expect(notesFor(parent.id).map((note) => note.body)).toEqual(["explicit answer"]);
});

test("child notes are not held back by the hourly message limit", () => {
  const { parent, child } = seedFamily("claude", "codex");
  for (let i = 0; i <= SESSION_MESSAGE_HOURLY_LIMIT; i++)
    saveChildOutcome(child, { id: `failure-${i}`, outcome: "failed" }, () => {});
  expect(notesFor(parent.id)).toHaveLength(SESSION_MESSAGE_HOURLY_LIMIT + 1);
});

test("a follow-up cut off by a restart is reported once the child finishes it", async () => {
  const { parent, child } = seedFamily("claude", "codex");
  finish(child);
  const mails = new SessionMessageStore(getSqlite());
  const { message } = mails.enqueue(
    { session_id: child.id, body: "check again", mode: "queue" },
    sessionSender(parent),
  );
  expect(mails.take(message.id)).toBe(true);
  new ChatStore(getSqlite()).save(
    parseChatThread({
      ...child,
      messages: [
        ...child.messages,
        {
          id: crypto.randomUUID(),
          role: "user",
          content: "check again",
          timestamp: 2,
          deliveries: [{ id: message.id, kind: "relay", title: "parent", summary: "check" }],
        },
      ],
    }),
  );
  mails.interruptInFlight();
  expect(mails.get(message.id).state).toBe("interrupted");

  const resumed = new ChatStore(getSqlite()).get(child.id);
  if (!resumed) throw new Error("child chat is missing");
  resumed.turn = parseChatThread({ ...child, turn: finishedTurn({ origin: "human" }) }).turn;
  finish(resumed);
  expect(notesFor(parent.id)).toHaveLength(2);
});

test("a held result is found again after a restart", () => {
  const { parent, child, request } = seedFamily("pi", "claude");
  new ChatStore(getSqlite()).save({
    ...child,
    heldResult: { eventId: "before-restart", requestIds: [request.id], human: false },
  });
  releaseHeldResults();
  expect(notesFor(parent.id)).toEqual([]);

  loadHeldResults();
  releaseHeldResults();
  expect(notesFor(parent.id)).toHaveLength(1);
});

type NativeRow = Parameters<typeof recordNativeOutcome>[0] & { spawned_from_session_id: string };

function insertNative(
  id: string,
  extra: { runtimeId?: string; spawnedFrom?: string; backend?: string } = {},
): void {
  getSqlite()
    .query(
      `INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status, title, summary, spawned_from_session_id)
       VALUES (?, '__live-sessions__', ?, 'direct', ?, 'idle', ?, 'terminal answer', ?)`,
    )
    .run(
      id,
      extra.backend ?? "claude",
      extra.runtimeId ?? `runtime-${id}`,
      id,
      extra.spawnedFrom ?? null,
    );
}

/** A parent and a child that both run in a terminal, with one request the child was given. */
function seedNative(name: string): { parentId: string; row: NativeRow; requestId: string } {
  const parentId = `${name}-parent`;
  const id = `${name}-child`;
  insertNative(parentId);
  insertNative(id, { spawnedFrom: parentId });
  const row = {
    id,
    backend: "claude",
    runtime_session_id: `runtime-${id}`,
    title: id,
    summary: "terminal answer",
    spawned_from_session_id: parentId,
    notify: "all",
  };
  observe(row, "idle", "idle");
  observe(row, "idle", "running");
  const mails = new SessionMessageStore(getSqlite());
  const { message } = mails.enqueue(
    { session_id: id, body: "find the answer", mode: "queue" },
    { kind: "session", session_id: parentId, backend: "claude", label: "parent" },
  );
  mails.deliver(
    mails.claim("claude", row.runtime_session_id).map((entry) => entry.id),
    "hook",
  );
  return { parentId, row, requestId: message.id };
}

function observe(row: NativeRow, previous: string, status: string): void {
  recordNativeOutcome(row, { previous, status, waiting: false, wasWaiting: false });
}

test("a terminal child that also runs as a chat is reported only by its chat", () => {
  const { parentId, row } = seedNative("double");
  const key = turnKey(null, "claude", row.runtime_session_id ?? "");
  activeTurns.add(key);
  try {
    observe(row, "running", "idle");
    expect(notesFor(parentId)).toEqual([]);
  } finally {
    activeTurns.delete(key);
  }
  const chat = buildChat("claude", { runtimeId: row.runtime_session_id });
  new ChatStore(getSqlite()).save(chat);
  activeTurns.add(chat.id);
  try {
    observe(row, "running", "idle");
    expect(notesFor(parentId)).toEqual([]);
  } finally {
    activeTurns.delete(chat.id);
  }
  observe(row, "running", "idle");
  expect(notesFor(parentId)).toHaveLength(1);
});

test("a terminal child's held result is saved with its request", () => {
  const { parentId, row, requestId } = seedNative("saved");
  const grandchild = buildChat("claude", {
    spawnedBy: { sessionId: row.id, label: row.id, at: 1 },
  });
  new ChatStore(getSqlite()).save(grandchild);
  const running = spyOn(chatControl(), "running").mockImplementation((id) => id === grandchild.id);
  try {
    observe(row, "running", "idle");
  } finally {
    running.mockRestore();
  }
  const mails = new SessionMessageStore(getSqlite());
  const saved = () => mails.heldResults().filter((held) => held.childId === row.id);
  expect(notesFor(parentId)).toEqual([]);
  expect(saved()).toMatchObject([{ requestIds: [requestId] }]);

  releaseHeldResults();
  expect(saved()).toEqual([]);
  expect(notesFor(parentId)).toHaveLength(1);
  expect(notesFor(parentId)[0]?.body).toContain("terminal answer");
});

test.each([
  ["unchanged", "terminal answer", true],
  ["changed while ORC was down", "typed by a person", false],
])("a terminal result held before a restart is sent when its text is %s", (name, text, shared) => {
  const { parentId, row, requestId } = seedNative(`restart-${name}`);
  const mails = new SessionMessageStore(getSqlite());
  mails.holdResult([requestId], {
    childId: row.id,
    eventId: "finished:1",
    reply: new Bun.CryptoHasher("sha256").update("terminal answer").digest("hex"),
  });
  getSqlite().query("UPDATE gateway_sessions SET summary = ? WHERE id = ?").run(text, row.id);
  releaseHeldResults();
  expect(notesFor(parentId)).toEqual([]);

  loadHeldResults();
  releaseHeldResults();
  releaseHeldResults();
  expect(notesFor(parentId)).toHaveLength(1);
  expect(notesFor(parentId)[0]?.body.includes(text)).toBe(shared);
  expect(mails.heldResults().some((held) => held.childId === row.id)).toBe(false);
});

test("a terminal result that could not be stored is kept and sent later", () => {
  const { parentId, row } = seedNative("unsent");
  const enqueue = spyOn(SessionMessageStore.prototype, "enqueue").mockImplementationOnce(() => {
    throw new Error("queue is full");
  });
  try {
    observe(row, "running", "idle");
    expect(notesFor(parentId)).toEqual([]);
    releaseHeldResults();
    expect(notesFor(parentId)).toHaveLength(1);
  } finally {
    enqueue.mockRestore();
  }
});

test("a terminal held result is not sent once its request was answered", () => {
  const { parentId, row, requestId } = seedNative("answered");
  const mails = new SessionMessageStore(getSqlite());
  mails.holdResult([requestId], { childId: row.id, eventId: "finished:1", reply: null });
  loadHeldResults();
  mails.enqueue(
    { session_id: parentId, body: "explicit answer", reply_to: requestId },
    mails.resolveSender(row.id),
  );
  releaseHeldResults();
  expect(notesFor(parentId).map((note) => note.body)).toEqual(["explicit answer"]);
  expect(mails.heldResults().some((held) => held.childId === row.id)).toBe(false);
});

test("a parent id that matches several sessions ends neither the watcher's pass nor a turn", () => {
  insertNative("twin-a", { runtimeId: "twin" });
  insertNative("twin-b", { runtimeId: "twin", backend: "codex" });
  const row = { id: "twin-child", backend: "claude", runtime_session_id: "twin-child-runtime" };
  insertNative(row.id, { runtimeId: row.runtime_session_id, spawnedFrom: "twin" });
  const native = { ...row, title: "twin child", spawned_from_session_id: "twin" };
  expect(() => observe(native, "running", "idle")).not.toThrow();

  const child = buildChat("claude", {
    spawnedBy: { sessionId: "twin", label: "twin", at: 1 },
    turn: finishedTurn({ origin: "spawn", originSessionId: "twin" }),
  });
  finish(child);
  expect(new ChatStore(getSqlite()).get(child.id)).not.toBeNull();
});

function buildNativeRow(id: string, parentId: string): NativeRow {
  return {
    id,
    backend: "claude",
    runtime_session_id: `runtime-${id}`,
    title: id,
    summary: "terminal answer",
    spawned_from_session_id: parentId,
    notify: "all",
  };
}

function setStatus(id: string, status: string): void {
  getSqlite().query("UPDATE gateway_sessions SET status = ? WHERE id = ?").run(status, id);
}

/** A parent, a middle child in a chat or a terminal, and a terminal grandchild with one request. */
function seedTerminalGrandchild(name: string, middle: string, spawnId: string) {
  const mails = new SessionMessageStore(getSqlite());
  let family: {
    parentId: string;
    middleId: string;
    middleNativeId: string;
    finishMiddle: () => void;
  };
  if (middle === "chat") {
    const { parent, child } = seedFamily("claude", "codex");
    family = {
      parentId: parent.id,
      middleId: child.id,
      middleNativeId: child.runtimeId ?? "",
      finishMiddle: () => finish(child),
    };
  } else {
    const { parentId, row } = seedNative(name);
    family = {
      parentId,
      middleId: row.id,
      middleNativeId: row.runtime_session_id ?? "",
      finishMiddle: () => observe(row, "running", "idle"),
    };
  }
  const id = `${name}-grandchild`;
  const spawnedFrom = spawnId === "native" ? family.middleNativeId : family.middleId;
  insertNative(id, { spawnedFrom });
  const grandchild = buildNativeRow(id, spawnedFrom);
  const request = mails.spawnRequest({
    target: { id, backend: "claude", runtimeId: grandchild.runtime_session_id },
    parent: {
      kind: "session",
      session_id: family.middleId,
      native_id: family.middleNativeId,
      backend: "claude",
      label: "middle",
    },
    body: "find a part of the answer",
  });
  return { ...family, grandchild, request };
}

function deliverNotes(targetId: string): number {
  const mails = new SessionMessageStore(getSqlite());
  const ids = mails.claimTarget(targetId).map((message) => message.id);
  mails.deliver(ids, "chat");
  return ids.length;
}

const MIDDLES = [
  ["chat", "ORC"],
  ["chat", "native"],
  ["terminal", "ORC"],
  ["terminal", "native"],
];

test.each(MIDDLES)(
  "a %s child waits for a terminal grandchild's held result and note (%s id)",
  (middle, spawnId) => {
    const family = seedTerminalGrandchild(`held-${middle}-${spawnId}`, middle, spawnId);
    const { parentId, middleId, grandchild } = family;
    const ownChild = buildChat("claude", {
      spawnedBy: { sessionId: grandchild.id, label: grandchild.id, at: 1 },
    });
    new ChatStore(getSqlite()).save(ownChild);
    const running = spyOn(chatControl(), "running").mockImplementation((id) => id === ownChild.id);
    try {
      observe(grandchild, "running", "idle");
      expect(notesFor(middleId).filter((note) => note.state === "queued")).toEqual([]);
      family.finishMiddle();
      releaseHeldResults();
      releaseHeldResults();
      expect(notesFor(parentId)).toEqual([]);
    } finally {
      running.mockRestore();
    }

    releaseHeldResults();
    releaseHeldResults();
    expect(notesFor(middleId).filter((note) => note.state === "queued")).toHaveLength(1);
    expect(notesFor(parentId)).toEqual([]);

    expect(deliverNotes(middleId)).toBe(1);
    releaseHeldResults();
    releaseHeldResults();
    expect(notesFor(parentId)).toHaveLength(1);
    expect(notesFor(parentId)[0]?.body).toContain("outcome=finished");
  },
);

test.each(MIDDLES)(
  "a %s child waits for a running terminal grandchild (%s id)",
  (middle, spawnId) => {
    const family = seedTerminalGrandchild(`running-${middle}-${spawnId}`, middle, spawnId);
    setStatus(family.grandchild.id, "running");
    family.finishMiddle();
    releaseHeldResults();
    expect(notesFor(family.parentId)).toEqual([]);

    setStatus(family.grandchild.id, "idle");
    observe(family.grandchild, "running", "idle");
    releaseHeldResults();
    expect(notesFor(family.parentId)).toEqual([]);
    expect(deliverNotes(family.middleId)).toBe(1);
    releaseHeldResults();
    releaseHeldResults();
    expect(notesFor(family.parentId)).toHaveLength(1);
  },
);

test.each(["chat", "terminal"])(
  "a stale held result of a terminal grandchild does not block a %s child",
  (middle) => {
    const family = seedTerminalGrandchild(`stale-${middle}`, middle, "ORC");
    const mails = new SessionMessageStore(getSqlite());
    mails.holdResult([family.request.id], {
      childId: family.grandchild.id,
      eventId: "finished:1",
      reply: null,
    });
    loadHeldResults();
    mails.enqueue(
      { session_id: family.middleId, body: "explicit answer", reply_to: family.request.id },
      mails.resolveSender(family.grandchild.id),
    );
    deliverNotes(family.middleId);
    family.finishMiddle();
    releaseHeldResults();
    releaseHeldResults();
    expect(mails.heldResults().some((held) => held.childId === family.grandchild.id)).toBe(false);
    expect(notesFor(family.parentId)).toHaveLength(1);
  },
);

test.each([
  ["a shell", "shell" as const],
  ["the provider's app", "app" as const],
])("a run the child started from %s does not hold its result back", (_name, kind) => {
  const { parentId, row } = seedNative(`launch-${kind}`);
  insertNative(`launch-${kind}-run`);
  getSqlite()
    .query("UPDATE gateway_sessions SET status = 'running', native_starter_id = ? WHERE id = ?")
    .run(formatNativeStarter({ kind, id: row.runtime_session_id ?? "" }), `launch-${kind}-run`);
  expect(childWorkCounts(row.id).working).toBe(1);
  observe(row, "running", "idle");
  expect(notesFor(parentId)).toHaveLength(1);
});
