import type { Database } from "bun:sqlite";
import { changes } from "@orcai/core/changes";
import type { ChatThread, ChatTurnLease } from "@orcai/core/chat";
import { NotFoundError } from "@orcai/core/errors";
import { createLogger } from "@orcai/core/logger";
import {
  childOutcomeBody,
  childOutcomeSummary,
  type SessionDelivery,
  type SessionNoticeOutcome,
  sessionMessageBackend,
} from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { childWorkCounts, lastReply, sessionRelationship } from "./control.js";
import { observeNativeTurn } from "./native-turns.js";
import { activeTurns, chatControl, turnKey } from "./turns.js";

const logger = createLogger("api:child-results");

type ChildSession = {
  id: string;
  nativeId: string | null;
  backend: string;
  title: string;
  parentId: string;
};

type ChildEvent = {
  id: string;
  outcome: SessionNoticeOutcome;
};

type HeldNativeResult = {
  child: ChildSession;
  event: ChildEvent;
  requestIds: string[];
  reply: string;
  human: boolean;
};

/** Children whose finished result waits for their own children; reloaded from the database at boot. */
const heldChats = new Set<string>();
const heldNative = new Map<string, HeldNativeResult>();

function openRequests(
  db: Database,
  child: ChildSession,
  turnRequestIds: readonly string[] = [],
): string[] {
  const mails = new SessionMessageStore(db);
  return mails.openRequestsFrom({
    parentIds: [child.parentId, mails.sessionIdFor(child.parentId)],
    childId: child.id,
    childNativeId: child.nativeId,
    turnRequestIds,
  });
}

function hasUnfinishedTerminalChildren(db: Database, spawnIds: readonly string[]): boolean {
  if ([...heldNative.values()].some((held) => spawnIds.includes(held.child.parentId))) return true;
  return !!db
    .query<{ id: string }, [string]>(
      `SELECT id FROM gateway_sessions WHERE status = 'running'
         AND spawned_from_session_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(JSON.stringify(spawnIds));
}

function hasUnfinishedChildren(
  db: Database,
  child: Pick<ChildSession, "id" | "nativeId">,
): boolean {
  // Runs linked only by a provider or a shell never report back, so they hold nothing.
  const { working, waiting } = childWorkCounts(child.id, { launches: false });
  if (working || waiting) return true;
  const spawnIds = [child.id, child.nativeId].filter((id): id is string => !!id);
  if (hasUnfinishedTerminalChildren(db, spawnIds)) return true;
  const chats = new ChatStore(db);
  const childIds = chats.childSpawns(spawnIds).map((grandchild) => grandchild.id);
  const held = chats.heldResults(childIds);
  // A held result can outlive its request, and only the release loop clears it.
  for (const grandchild of held) heldChats.add(grandchild.id);
  return (
    held.length > 0 || new SessionMessageStore(db).hasPendingFrom(child.id, childIds, spawnIds)
  );
}

function sendNotice(
  db: Database,
  child: ChildSession,
  event: ChildEvent,
  input: { requestIds: readonly string[]; reply: string; human: boolean },
): void {
  const { outcome } = event;
  const waitingFor = outcome === "question" || outcome === "approval" ? outcome : undefined;
  const reply = input.human || waitingFor ? "" : input.reply;
  const { body, excerpt } = childOutcomeBody({
    childId: child.id,
    title: child.title,
    outcome,
    reply,
    human: input.human,
  });
  const cardOutcome: SessionDelivery["outcome"] = waitingFor
    ? "waiting"
    : (outcome as SessionDelivery["outcome"]);
  new SessionMessageStore(db).enqueue(
    {
      session_id: child.parentId,
      body,
      mode: "queue",
      request_id: `child:${child.id}:${event.id}`.slice(0, 128),
    },
    {
      kind: "system",
      session_id: child.id,
      native_id: child.nativeId,
      backend: sessionMessageBackend(child.backend),
      label: `child session ${child.title}`.slice(0, 200),
    },
    {
      kind: "child_outcome",
      session_id: child.id,
      title: (child.title.trim() || child.id).slice(0, 200),
      outcome: cardOutcome,
      ...(waitingFor ? { waiting_for: waitingFor } : {}),
      summary: childOutcomeSummary(cardOutcome ?? "finished", reply, waitingFor),
      body: excerpt || body,
    },
    // Only a finished turn closes the request; after any other outcome a later result still counts.
    outcome === "finished" ? input.requestIds : undefined,
  );
}

function chatChild(thread: ChatThread, parentId: string): ChildSession {
  return {
    id: thread.id,
    nativeId: thread.runtimeId ?? null,
    backend: thread.backend,
    title: thread.title,
    parentId,
  };
}

function warnUnsent(child: ChildSession, error: unknown): void {
  logger.warn("Could not store the child result for its parent", {
    child: child.id,
    parent: child.parentId,
    error: error instanceof Error ? error.message : String(error),
  });
}

function isRelated(childId: string, senderId: string | null | undefined): boolean {
  const relationship = sessionRelationship(childId, senderId);
  return relationship === "parent" || relationship === "child";
}

function isFamilyInput(
  childId: string,
  input: { sender_kind: string; sender_session_id: string | null },
): boolean {
  if (input.sender_kind === "system") return true;
  return input.sender_kind === "session" && isRelated(childId, input.sender_session_id);
}

/** Whether only the child's own family line took part in the thread's latest turn. */
export function parentMayRead(thread: ChatThread, db: Database = getSqlite()): boolean {
  const turn = thread.turn;
  if (!turn?.origin || turn.origin === "human" || turn.continuesPrivate) return false;
  if (turn.origin === "session" && !isRelated(thread.id, turn.originSessionId)) return false;
  const mails = new SessionMessageStore(db);
  const inputs = [
    ...mails.sendersOf(turn.originRequestIds ?? []),
    ...mails.deliveredRequests({
      sessionId: thread.id,
      nativeId: thread.runtimeId,
      since: turn.startedAt,
    }),
  ];
  return inputs.every((input) => isFamilyInput(thread.id, input));
}

/** Whether a new turn can carry results of an earlier turn that the parent may not read. */
export function continuesPrivateWork(
  thread: ChatThread,
  origin: ChatTurnLease["origin"],
  db: Database = getSqlite(),
): boolean {
  const previous = thread.turn;
  if (!previous) return origin === "system";
  const carriesResults =
    origin === "system" ||
    previous.status !== "completed" ||
    !!previous.ranBackgroundTasks ||
    !!previous.backgroundTasks?.length;
  return carriesResults && !parentMayRead(thread, db);
}

/**
 * Tell the parent how a child's turn went, only while a request from that parent is unanswered.
 * Changes `thread.heldResult`, so call it in the transaction that saves the thread.
 */
export function recordChildOutcome(
  thread: ChatThread,
  event: ChildEvent,
  options: { db?: Database; continues?: boolean } = {},
): void {
  const spawn = thread.spawnedBy;
  if (!spawn) return;
  if (spawn.notify === false) {
    delete thread.heldResult;
    return;
  }
  const db = options.db ?? getSqlite();
  const turnRequestIds = thread.turn?.originRequestIds ?? [];
  const human = !parentMayRead(thread, db);
  // A human-only turn says nothing about the parent's result that is already waiting.
  if (thread.heldResult && thread.turn?.origin === "human" && !turnRequestIds.length) return;
  const child = chatChild(thread, spawn.sessionId);
  const requestIds = openRequests(db, child, turnRequestIds);
  const waiting = event.outcome === "question" || event.outcome === "approval";
  if (!waiting) delete thread.heldResult;
  if (!requestIds.length) return;
  const finished = event.outcome === "finished";
  const answer = [...thread.messages].reverse().find((message) => message.role === "assistant");
  const hold = (): void => {
    thread.heldResult = {
      eventId: event.id,
      requestIds: requestIds.slice(-50),
      ...(answer ? { messageId: answer.id } : {}),
      human,
    };
    heldChats.add(thread.id);
  };
  if (
    finished &&
    (options.continues || thread.turn?.backgroundTasks?.length || hasUnfinishedChildren(db, child))
  ) {
    hold();
    return;
  }
  try {
    sendNotice(db, child, event, { requestIds, reply: lastReply(thread), human });
  } catch (error) {
    warnUnsent(child, error);
    if (finished && !(error instanceof NotFoundError)) hold();
  }
}

/** Tell the parent that its child needs a person. Never fails the child's turn. */
export function reportWaitingChild(
  thread: ChatThread,
  eventId: string,
  outcome: "question" | "approval",
): void {
  try {
    recordChildOutcome(thread, { id: eventId, outcome });
    changes.publish("session-messages");
  } catch (error) {
    logger.warn("Could not report a waiting child session", {
      child: thread.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Save a child's thread and its parent's notice together, so a crash cannot keep only one. */
export function saveChildOutcome(
  thread: ChatThread,
  event: ChildEvent,
  save: () => void,
  options: { continues?: boolean } = {},
): void {
  getSqlite()
    .transaction(() => {
      recordChildOutcome(thread, event, options);
      save();
    })
    .immediate();
  changes.publish("session-messages");
}

function releaseHeldChat(threadId: string): boolean {
  const db = getSqlite();
  const chats = new ChatStore(db);
  const [waiting] = chats.heldResults([threadId]);
  if (waiting) {
    if (chatControl().running(threadId)) return false;
    if (hasUnfinishedChildren(db, { id: threadId, nativeId: waiting.runtimeId })) return false;
  }
  const thread = waiting ? chats.get(threadId) : null;
  const held = thread?.heldResult;
  if (!thread || !held || !thread.spawnedBy) {
    heldChats.delete(threadId);
    return false;
  }
  const inBackground =
    thread.turn?.status !== "interrupted" && !!thread.turn?.backgroundTasks?.length;
  if (inBackground || thread.supervision?.status === "waiting") return false;
  const child = chatChild(thread, thread.spawnedBy.sessionId);
  const open = new Set(openRequests(db, child, held.requestIds));
  const requestIds = held.requestIds.filter((id) => open.has(id));
  const source = thread.messages.find((message) => message.id === held.messageId);
  const reply = source ? lastReply({ ...thread, messages: [source] }) : "";
  db.transaction(() => {
    if (requestIds.length && thread.spawnedBy?.notify !== false) {
      try {
        sendNotice(
          db,
          child,
          { id: held.eventId, outcome: "finished" },
          { requestIds, reply, human: held.human },
        );
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        warnUnsent(child, error);
      }
    }
    chats.clearHeldResult(threadId, held.eventId);
  }).immediate();
  heldChats.delete(threadId);
  return true;
}

/** Send finished results whose own children are done. Runs on the message delivery loop. */
export function releaseHeldResults(): void {
  let released = false;
  for (const threadId of [...heldChats]) {
    try {
      released = releaseHeldChat(threadId) || released;
    } catch (error) {
      logger.warn("Could not release a held child result", {
        child: threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const result of [...heldNative.values()]) {
    try {
      released = releaseHeldNative(result) || released;
    } catch (error) {
      warnUnsent(result.child, error);
    }
  }
  if (released) changes.publish("session-messages");
}

export function loadHeldResults(): void {
  const db = getSqlite();
  const mails = new SessionMessageStore(db);
  for (const { id } of new ChatStore(db).heldResults(mails.unansweredTargets())) heldChats.add(id);
  for (const held of mails.heldResults()) {
    const row = db
      .query<NativeChildRow & { status: string }, [string]>(
        `SELECT id, backend, runtime_session_id, title, summary, spawned_from_session_id, notify, status
         FROM gateway_sessions WHERE id = ?`,
      )
      .get(held.childId);
    const child = row && nativeChild(row);
    if (!child || row.notify === "none" || row.status === "running") {
      mails.dropHeldResult(held.childId);
      continue;
    }
    const reply = row.summary ?? "";
    heldNative.set(child.id, {
      child,
      event: { id: held.eventId, outcome: "finished" },
      requestIds: held.requestIds,
      reply,
      // Text written while ORC was down may come from a turn the parent did not start.
      human: held.reply !== replyKey(reply),
    });
  }
}

function replyKey(reply: string): string {
  return new Bun.CryptoHasher("sha256").update(reply).digest("hex");
}

function nativeChild(row: NativeChildRow): ChildSession | null {
  if (!row.spawned_from_session_id) return null;
  return {
    id: row.id,
    nativeId: row.runtime_session_id,
    backend: row.backend,
    title: row.title ?? row.id,
    parentId: row.spawned_from_session_id,
  };
}

function holdNative(db: Database, result: HeldNativeResult): void {
  heldNative.set(result.child.id, result);
  new SessionMessageStore(db).holdResult(result.requestIds, {
    childId: result.child.id,
    eventId: result.event.id,
    reply: result.human ? null : replyKey(result.reply),
  });
}

function dropHeldNative(db: Database, childId: string): void {
  if (heldNative.delete(childId)) new SessionMessageStore(db).dropHeldResult(childId);
}

function releaseHeldNative(result: HeldNativeResult): boolean {
  const db = getSqlite();
  const { child, event, reply, human } = result;
  if (hasUnfinishedChildren(db, child)) return false;
  const open = new Set(openRequests(db, child));
  const requestIds = result.requestIds.filter((id) => open.has(id));
  db.transaction(() => {
    try {
      if (requestIds.length) sendNotice(db, child, event, { requestIds, reply, human });
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      warnUnsent(child, error);
    }
    new SessionMessageStore(db).dropHeldResult(child.id);
  }).immediate();
  heldNative.delete(child.id);
  return requestIds.length > 0;
}

type NativeChildRow = {
  id: string;
  backend: string;
  runtime_session_id: string | null;
  execution_host?: string | null;
  title: string | null;
  summary?: string | null;
  spawned_from_session_id?: string | null;
  notify?: string | null;
};

type NativeTransition = {
  previous: string | null;
  status: string;
  waiting: boolean;
  wasWaiting: boolean;
  waitingReason?: "question" | "permission" | "dialog" | null;
};

function nativeOutcome(transition: NativeTransition): SessionNoticeOutcome | null {
  if (transition.status === "stopped" && transition.previous !== "stopped") return "stopped";
  if (transition.waiting && !transition.wasWaiting)
    return transition.waitingReason === "permission" ? "approval" : "question";
  if (transition.previous === "running" && transition.status !== "running" && !transition.waiting)
    return "finished";
  return null;
}

function runsAsChat(row: NativeChildRow): boolean {
  const nativeId = row.runtime_session_id;
  if (!nativeId) return false;
  const host = row.execution_host ?? null;
  const backends = ["codex", "codex-cli"].includes(row.backend)
    ? ["codex", "codex-cli"]
    : [row.backend];
  const chats = new ChatStore(getSqlite());
  return backends.some(
    (backend) =>
      activeTurns.has(turnKey(host, backend, nativeId)) ||
      chats.byRuntime(backend, host, nativeId).some((thread) => activeTurns.has(thread.id)),
  );
}

/**
 * The same rule for a child that runs in a terminal, from the session watcher's status changes.
 * Never throws: one child's problem must not end the watcher's pass or undo its status write.
 */
export function recordNativeOutcome(row: NativeChildRow, transition: NativeTransition): void {
  try {
    const turnStart = observeNativeTurn(row.id, transition);
    if (transition.status === "running") dropHeldNative(getSqlite(), row.id);
    reportNativeOutcome(row, nativeOutcome(transition), turnStart);
  } catch (error) {
    logger.warn("Could not report a terminal child session", {
      child: row.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function reportNativeOutcome(
  row: NativeChildRow,
  outcome: SessionNoticeOutcome | null,
  turnStart: number | null,
): void {
  const child = nativeChild(row);
  if (!child || !outcome || row.notify === "none" || runsAsChat(row)) return;
  const db = getSqlite();
  const mails = new SessionMessageStore(db);
  const requestIds = openRequests(db, child);
  if (!requestIds.length) return;
  const inputs =
    turnStart === null
      ? []
      : mails.deliveredRequests({ sessionId: row.id, nativeId: child.nativeId, since: turnStart });
  const result: HeldNativeResult = {
    child,
    event: { id: `${outcome}:${turnStart ?? requestIds.at(-1)}`, outcome },
    requestIds,
    reply: row.summary ?? "",
    // Text typed in a terminal is not recorded, so share a reply only when ORC started the turn.
    human: !inputs.length || inputs.some((input) => !isFamilyInput(row.id, input)),
  };
  const finished = outcome === "finished";
  if (finished && hasUnfinishedChildren(db, child)) {
    holdNative(db, result);
    return;
  }
  try {
    sendNotice(db, child, result.event, result);
    changes.publish("session-messages");
  } catch (error) {
    warnUnsent(child, error);
    if (finished && !(error instanceof NotFoundError)) holdNative(db, result);
  }
}
