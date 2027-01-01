import { afterAll, beforeAll, expect, test } from "bun:test";
import { hostname } from "node:os";
import { type ChatThread, parseChatThread } from "@orcai/core/chat";
import type { SessionMessage } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { reconcileChatTurnLeases } from "../chat-recovery.js";
import {
  continuesPrivateWork,
  loadHeldResults,
  releaseHeldResults,
  saveChildOutcome,
} from "../sessions/child-results.js";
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

test("a result waits for the child's own children", () => {
  const { parent, child } = seedFamily("claude", "codex");
  const chats = new ChatStore(getSqlite());
  const grandchild = buildChat("claude", {
    spawnedBy: { sessionId: child.id, label: child.title, at: 1 },
    heldResult: { eventId: "grandchild", requestIds: [], human: false },
  });
  chats.save(grandchild);
  finish(child);
  releaseHeldResults();
  expect(notesFor(parent.id)).toEqual([]);
  expect(chats.get(child.id)?.heldResult).toBeDefined();

  chats.clearHeldResult(grandchild.id, "grandchild");
  releaseHeldResults();
  releaseHeldResults();
  expect(notesFor(parent.id)).toHaveLength(1);
  expect(notesFor(parent.id)[0]?.body).toContain("the answer");
  expect(chats.get(child.id)?.heldResult).toBeUndefined();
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
