import { permissionModeRank } from "@orcai/core/agent-run";
import { changes } from "@orcai/core/changes";
import {
  AgentInstanceIdSchema,
  ASSISTANT_ID,
  type ChatThread,
  nativeChatAgent,
} from "@orcai/core/chat";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { execHostFor, hostRuntime } from "@orcai/core/exec-host";
import { createLogger } from "@orcai/core/logger";
import {
  childOutcomeSummary,
  DEFAULT_SESSION_NOTIFY,
  deliverySummary,
  SESSION_MESSAGE_MAX_BODY,
  type SessionDelivery,
  type SessionLineage,
  type SessionMessage,
  type SessionMessageCreate,
  type SessionMessageRelationship,
  type SessionMessageResult,
  type SessionMessageSender,
  type SessionSubagents,
  sessionDeliveryFromMessage,
  sessionMessageBackend,
  sessionMessageContext,
  sessionMessageHookSupported,
  sessionMessageReceipt,
} from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { sessionWaitingForHuman } from "../session-watcher.js";
import { assistantDefinition, assistantSettings } from "./assistant.js";
import { isCoordinatorThread } from "./coordinator.js";
import { nativeLaunchFamily, resolveSessionRef, runningNativeLaunches } from "./resolve.js";
import { subagentToolCalls } from "./subagent-links.js";
import { activeTurns, chatControl, turnKey } from "./turns.js";

const logger = createLogger("session-control");
const LINEAGE_DEPTH = 8;

export type ChildOutcome =
  | "finished"
  | "failed"
  | "stopped"
  | "interrupted"
  | "question"
  | "approval";

export function spawnChain(threadId: string): string[] {
  const chats = new ChatStore(getSqlite());
  const chain: string[] = [];
  let current = chats.get(threadId)?.spawnedBy?.sessionId;
  while (current && chain.length < LINEAGE_DEPTH && !chain.includes(current)) {
    chain.push(current);
    current = chats.get(current)?.spawnedBy?.sessionId;
  }
  return chain;
}

/** The recipient's view of the sender, resolved server-side from the spawn lineage. */
export function sessionRelationship(
  targetId: string,
  senderId: string | null | undefined,
): SessionMessageRelationship | undefined {
  if (!senderId || senderId === targetId) return undefined;
  if (spawnChain(targetId).includes(senderId)) return "parent";
  if (spawnChain(senderId).includes(targetId)) return "child";
  const sqlite = getSqlite();
  const parentOf = (id: string) =>
    sqlite
      .query<{ spawned_from_session_id: string | null }, [string]>(
        "SELECT spawned_from_session_id FROM gateway_sessions WHERE id=?",
      )
      .get(id)?.spawned_from_session_id ?? null;
  if (parentOf(targetId) === senderId) return "parent";
  if (parentOf(senderId) === targetId) return "child";
  return "peer";
}

export function requireAncestor(sender: SessionMessageSender, targetId: string): void {
  if (sender.kind !== "session") return;
  if (!sender.session_id || !spawnChain(targetId).includes(sender.session_id))
    throw new ForbiddenError(
      "Only the session that started this session (or one of its ancestors) can steer, interrupt or stop it; queue a message instead",
    );
}

type SteerOutcome =
  | { status: "steered" | "unavailable" | "busy" }
  | { status: "error"; error: unknown };

async function steerQueuedMessage(
  mails: SessionMessageStore,
  message: SessionMessage,
): Promise<SteerOutcome> {
  if (!mails.take(message.id)) return { status: "busy" };
  try {
    const steered = await chatControl().steer(
      { threadId: message.target_session_id },
      sessionMessageContext([message], {
        relationshipOf: () =>
          sessionRelationship(message.target_session_id, message.sender_session_id),
      }),
      {
        deliveries: [sessionDeliveryFromMessage(message)],
        origin: "session",
        originSessionId: message.sender_session_id,
        originRequestIds: [message.id],
      },
    );
    if (!steered) {
      mails.release(message.id);
      return { status: "unavailable" };
    }
    mails.deliver([message.id], "steer");
    return { status: "steered" };
  } catch (error) {
    if (error instanceof ConflictError && error.code !== "STEER_UNCONFIRMED") {
      mails.release(message.id);
    } else {
      mails.failed([message.id], error instanceof Error ? error.message : String(error));
    }
    return { status: "error", error };
  }
}

export function requireAgentWake(instanceId: string, sender: SessionMessageSender): void {
  if (sender.kind !== "session") return;
  const chats = new ChatStore(getSqlite());
  const sourceId = sender.session_id;
  const lineage = sourceId ? [sourceId, ...spawnChain(sourceId)] : [];
  const owned = new Set(chats.assistantIds(instanceId));
  if (lineage.some((id) => owned.has(id))) return;
  const peer = sourceId ? chats.get(sourceId) : null;
  if (peer && isCoordinatorThread(peer)) return;
  const destination = assistantDefinition(instanceId);
  if (peer?.assistant && destination?.allowedPeers.includes(peer.assistant.id)) {
    const current = assistantSettings(peer.assistant.id).settings;
    if (
      permissionModeRank(destination.settings.permissionMode) >
      Math.min(
        permissionModeRank(peer.config.permissionMode),
        permissionModeRank(current.permissionMode),
      )
    )
      throw new ForbiddenError("An agent cannot wake a peer with higher permissions.");
    return;
  }
  throw new ForbiddenError(
    instanceId === ASSISTANT_ID
      ? "Only the Assistant's own workers, agents listed in its allowed peers, people and external MCP coordinators can wake the Assistant. Use notify for a message without a wake."
      : `Only its own workers, agents listed in its allowed peers, people and external MCP coordinators can wake agent "${instanceId}". Use notify for a message without a wake.`,
  );
}

export async function sendToSession(
  request: SessionMessageCreate,
  sender: SessionMessageSender,
  structuredDelivery?: SessionDelivery | null,
  fallbackRequests?: readonly string[],
): Promise<SessionMessageResult> {
  const mails = new SessionMessageStore(getSqlite());
  const chats = new ChatStore(getSqlite());
  const { title, summary, links, ...messageInput } = request;
  const explicitMode = messageInput.mode !== undefined;
  const notify = messageInput.mode === "notify";
  let mode = messageInput.mode ?? "steer";
  if (!notify && (title || summary || links))
    throw new ValidationError("title, summary and links are only for mode notify");
  if (!messageInput.session_id && !messageInput.reply_to)
    throw new ValidationError("session_id or reply_to is required");
  const alias =
    messageInput.session_id === ASSISTANT_ID
      ? ASSISTANT_ID
      : messageInput.session_id?.startsWith("agent:")
        ? AgentInstanceIdSchema.parse(messageInput.session_id.slice(6))
        : undefined;
  if (alias && !notify) requireAgentWake(alias, sender);
  let sessionId: string | undefined;
  if (messageInput.reply_to) {
    // Destination is the verified sender of the request, never caller-supplied.
    const source = mails.get(messageInput.reply_to);
    const addressed =
      sender.kind === "session" &&
      sender.session_id != null &&
      (source.target_session_id === sender.session_id ||
        source.target_native_id === sender.session_id);
    if (!addressed)
      throw new ForbiddenError("reply_to must name a message delivered to this session");
    if (source.sender_kind !== "session" || !source.sender_session_id)
      throw new ValidationError("That request has no session sender to reply to");
    sessionId = source.sender_session_id;
  } else {
    sessionId = alias
      ? (chats.latestAssistant(alias)?.id ??
        (alias === ASSISTANT_ID ? undefined : chatControl().currentAssistant?.(alias).id))
      : messageInput.session_id;
  }
  if (!sessionId)
    throw new NotFoundError("Session", "assistant. Open the ORC Assistant once, then retry");
  const input = { ...messageInput, session_id: sessionId };
  let target = mails.target(input.session_id);
  let chat = target.status === "chat";
  // An omitted mode follows the target chat's while-running setting (default steer).
  if (!explicitMode && chat) mode = chats.get(target.id)?.config.sendWhileRunning ?? "steer";
  if (mode !== "queue" && !notify) {
    try {
      requireAncestor(sender, target.id);
    } catch (error) {
      if (explicitMode || !(error instanceof ForbiddenError)) throw error;
      mode = "queue";
    }
  }
  const owner = chats.assistantOwner(target.id);
  if (!notify && owner && !alias) requireAgentWake(owner, sender);
  let effectiveInput = input;
  if (!chat && target.status === "stopped" && nativeChatAgent(target.backend)) {
    const adopted = await chatControl()
      .adopt?.(target.id)
      .catch(() => null);
    if (adopted) {
      effectiveInput = { ...input, session_id: adopted.id };
      target = mails.target(adopted.id);
      chat = true;
      if (!explicitMode && mode !== "queue")
        mode = chats.get(target.id)?.config.sendWhileRunning ?? "steer";
    }
  }
  if (notify && !chat)
    throw new ConflictError("mode notify only reaches ORC chat sessions; use mode queue");
  // An uncorrelated send continues the chain that triggered the sender's turn.
  // A reply derives its depth from the request it answers inside the store.
  let triggerHop = 0;
  if (!effectiveInput.reply_to && sender.kind === "session" && sender.session_id) {
    const thread = chats.get(sender.session_id);
    if (thread) {
      const lease = thread.turn;
      if (lease?.status === "running") {
        // Hook deliveries can join an active turn after its lease was claimed.
        triggerHop = Math.max(
          mails.triggerHopForRequests(lease.originRequestIds ?? []),
          mails.triggerHopForTarget(sender.session_id, lease.startedAt),
        );
      }
    } else {
      triggerHop = mails.triggerHopForTarget(
        sender.session_id,
        nativeObservations.get(sender.session_id)?.turnStart ?? null,
      );
    }
  }
  const { message, created } = mails.enqueue(
    effectiveInput,
    sender,
    notify
      ? {
          kind: "notify",
          session_id: sender.session_id ?? null,
          title: title ?? sender.label,
          summary: summary ?? deliverySummary(effectiveInput.body, 400),
          body: effectiveInput.body,
          ...(links?.length ? { links } : {}),
        }
      : (structuredDelivery ?? null),
    fallbackRequests,
    triggerHop,
  );
  let delivery: SessionMessageResult["target"]["delivery"] = chat
    ? "chat"
    : target.status === "stopped"
      ? "resume"
      : sessionMessageHookSupported(target.backend)
        ? "hook"
        : "unsupported";
  if (created && chat && mode === "steer" && message.state === "queued") {
    const outcome = await steerQueuedMessage(mails, message);
    if (outcome.status === "steered") delivery = "steer";
  }
  if (created && chat && mode === "interrupt") chatControl().stop(target.id);
  changes.publish("session-messages", "sessions");
  const saved = mails.get(message.id);
  if (saved.delivered_via === "steer") delivery = "steer";
  return {
    message: saved,
    target: {
      session_id: target.id,
      backend: sessionMessageBackend(target.backend),
      status: chat ? (chatControl().running(target.id) ? "running" : "idle") : target.status,
      delivery,
    },
    receipt:
      notify && saved.state === "queued"
        ? {
            status: "queued",
            note: "Shown in the conversation now. The agent reads it when the user next writes; it never starts a turn.",
          }
        : sessionMessageReceipt(delivery, saved.state),
  };
}

export async function deliverSessionMessageNow(id: string): Promise<SessionMessage> {
  const mails = new SessionMessageStore(getSqlite());
  const message = mails.get(id);
  if (message.state !== "queued" || message.delivery?.kind === "notify")
    throw new ConflictError("Only a queued message can be delivered now");
  const waiting = chatControl().waiting(message.target_session_id);
  if (waiting)
    throw new ConflictError(
      "Answer the pending prompt first. This message stays queued until then.",
    );
  if (!chatControl().canSteer({ threadId: message.target_session_id }))
    throw new ConflictError(
      "This response cannot be steered right now. The message stays queued for the next safe point.",
    );
  const outcome = await steerQueuedMessage(mails, message);
  changes.publish("session-messages", "sessions");
  if (outcome.status === "busy") {
    throw new ConflictError("This message is already being delivered");
  }
  if (outcome.status === "unavailable") {
    throw new ConflictError(
      "This response cannot be steered right now. The message stays queued for the next safe point.",
    );
  }
  if (outcome.status === "error") throw outcome.error;
  return mails.get(message.id);
}

export function lastReply(thread: ChatThread): string {
  const last = [...thread.messages].reverse().find((message) => message.role === "assistant");
  if (!last) return "";
  if (last.content.trim()) return last.content;
  if (last.turn?.error) return last.turn.error;
  const statusNote = [...(last.activity ?? [])]
    .reverse()
    .find((item) => item.type === "status" && item.text.trim());
  if (statusNote && statusNote.type === "status") return statusNote.text;
  return "";
}

export type ChildWorkCounts = { working: number; waiting: number };

export type ChildWorkParent = {
  id: string;
  nativeId?: string | null;
  backend?: string | null;
  host?: string | null;
};

const nativeBackend = (backend: string | null | undefined) =>
  backend === "codex-cli" ? "codex" : backend === "claude-cli" ? "claude" : backend;

/**
 * Active work under sessions: chats they spawned plus the native subagents their provider
 * started. A parent reads as working while any of these hold a turn, and as needing a
 * human when one is parked on a question or approval. Direct children only — a child
 * with its own running children is itself running, so the rollup stays honest without
 * walking the whole tree on every status read. Batched: two queries for any list size.
 */
export function childWorkCountsMany(parents: ChildWorkParent[]): Map<string, ChildWorkCounts> {
  const sqlite = getSqlite();
  const counts = new Map<string, ChildWorkCounts>(
    parents.map((parent) => [parent.id, { working: 0, waiting: 0 }]),
  );
  const add = (ownerId: string, waiting: boolean) => {
    const count = counts.get(ownerId);
    if (!count) return;
    if (waiting) count.waiting++;
    else count.working++;
  };

  // Chats spawned by any parent id (a spawn records the chat id or the native id).
  const ownersBySpawnId = new Map<string, string[]>();
  for (const parent of parents) {
    for (const key of [parent.id, parent.nativeId]) {
      if (!key) continue;
      const owners = ownersBySpawnId.get(key) ?? [];
      owners.push(parent.id);
      ownersBySpawnId.set(key, owners);
    }
  }
  const spawnIds = [...ownersBySpawnId.keys()];
  if (spawnIds.length) {
    // Raw summaries, not parsed threads: a legacy or corrupt child row must not
    // take down the status read that lists it.
    const marks = spawnIds.map(() => "?").join(",");
    const children = sqlite
      .query<{ id: string; spawnedFrom: string | null; hasPrompt: number }, string[]>(
        `SELECT id, json_extract(data, '$.spawnedBy.sessionId') AS spawnedFrom,
           json_extract(data, '$.spawnedBy.prompt') IS NOT NULL AS hasPrompt
         FROM chat_threads WHERE json_valid(data)
           AND json_extract(data, '$.spawnedBy.sessionId') IN (${marks})
         ORDER BY updated_at DESC LIMIT 200`,
      )
      .all(...spawnIds);
    for (const child of children) {
      const running = chatControl().running(child.id);
      // A queued spawn holds work the parent is waiting on even before its first turn.
      if (!running && !child.hasPrompt) continue;
      const waiting = running && chatControl().waiting(child.id) !== null;
      for (const owner of ownersBySpawnId.get(child.spawnedFrom ?? "") ?? []) {
        add(owner, waiting);
      }
    }
  }

  // Both native subagents and independent provider launches can be busy.
  const nativeParents = parents.filter((parent) => parent.nativeId && parent.backend);
  if (nativeParents.length) {
    const ownerByKey = new Map(
      nativeParents.map((parent) => [
        `${nativeBackend(parent.backend)}\u0000${parent.nativeId}\u0000${parent.host ?? ""}`,
        parent.id,
      ]),
    );
    const nativeIds = [...new Set(nativeParents.map((parent) => parent.nativeId as string))];
    const marks = nativeIds.map(() => "?").join(",");
    const children = sqlite
      .query<
        {
          backend: string;
          parent_session_id: string;
          host: string;
          runtime_session_id: string | null;
        },
        string[]
      >(
        `SELECT backend, parent_session_id, coalesce(execution_host, '') AS host, runtime_session_id
         FROM gateway_sessions WHERE status = 'running' AND parent_session_id IN (${marks})`,
      )
      .all(...nativeIds);
    for (const child of [...children, ...runningNativeLaunches(nativeIds)]) {
      const owner = ownerByKey.get(
        `${child.backend}\u0000${child.parent_session_id}\u0000${child.host}`,
      );
      if (!owner) continue;
      const waiting =
        !!child.runtime_session_id &&
        sessionWaitingForHuman(child.backend, child.host || null, child.runtime_session_id);
      add(owner, waiting);
    }
  }
  return counts;
}

export function childWorkCounts(id: string): ChildWorkCounts {
  const sqlite = getSqlite();
  const thread = threadWorkFields(sqlite, id);
  const lookup = sqlite.query<
    { backend: string; runtime_session_id: string | null; execution_host: string | null },
    [string]
  >(
    "SELECT backend, runtime_session_id, execution_host FROM gateway_sessions WHERE id = ?1 OR runtime_session_id = ?1 ORDER BY updated_at DESC LIMIT 1",
  );
  // A running chat may not have its runtime id yet; the discovered source links it.
  const native = lookup.get(id) ?? (thread?.sourceId ? lookup.get(thread.sourceId) : undefined);
  return (
    childWorkCountsMany([
      {
        id,
        nativeId: thread?.runtimeId ?? native?.runtime_session_id ?? null,
        backend: thread?.backend ?? native?.backend ?? null,
        host: thread?.host ?? native?.execution_host ?? null,
      },
    ]).get(id) ?? { working: 0, waiting: 0 }
  );
}

/**
 * The thread fields the rollup needs, read without the strict thread parse: the
 * chat list must keep answering for legacy, minimal or corrupt rows.
 */
function threadWorkFields(
  sqlite: ReturnType<typeof getSqlite>,
  id: string,
): {
  runtimeId: string | null;
  backend: string | null;
  host: string | null;
  sourceId: string | null;
} | null {
  const row = sqlite
    .query<{ data: string }, [string]>("SELECT data FROM chat_threads WHERE id = ?")
    .get(id);
  if (!row) return null;
  let data: unknown;
  try {
    data = JSON.parse(row.data);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : null);
  return {
    runtimeId: text("runtimeId"),
    backend: text("backend"),
    host: text("host"),
    sourceId: text("sourceId"),
  };
}

function outcomeText(outcome: ChildOutcome): string {
  if (outcome === "question" || outcome === "approval")
    return `is waiting for a human ${outcome}; you cannot answer it, a human must`;
  if (outcome === "interrupted") return "was interrupted";
  return outcome;
}

/** Whether this turn was started by the spawn request or by a parent/ancestor session. */
function turnStartedByParent(thread: ChatThread): boolean {
  const lease = thread.turn;
  // A turn that predates origin tracking keeps the old forwarding behavior.
  if (!lease?.origin) return true;
  if (lease.origin === "spawn") return true;
  if (lease.origin !== "session") return false;
  const sender = lease.originSessionId;
  if (!sender) return false;
  const parent = thread.spawnedBy?.sessionId;
  return sender === parent || spawnChain(thread.id).includes(sender);
}

export function notifySpawner(thread: ChatThread, eventId: string, outcome: ChildOutcome): void {
  const spawn = thread.spawnedBy;
  if (!spawn) return;
  const policy = spawn.notify ?? DEFAULT_SESSION_NOTIFY;
  if (policy === "none") return;
  const waiting = outcome === "question" || outcome === "approval";
  // `final` reports once, at session termination. Completing an ordinary turn
  // (`finished`) is not termination; only a failure, stop or interruption is.
  const terminal = outcome === "failed" || outcome === "stopped" || outcome === "interrupted";
  const parentStarted = turnStartedByParent(thread);
  // Human-started finished turns are never forwarded.
  if (policy === "auto" && outcome === "finished" && !parentStarted) return;
  // final reports only the terminal session outcome, once.
  if (policy === "final" && !terminal) return;
  // A finished result that already has a delivered (or queued) answer must not
  // be forwarded again. Failure, stop and waiting cards always reach the parent.
  const triggers = thread.turn?.originRequestIds ?? [];
  let reserve: string[] = [];
  if (policy !== "final" && outcome === "finished" && parentStarted && triggers.length > 0) {
    reserve = new SessionMessageStore(getSqlite()).openRequestIds({
      senderSessionId: thread.id,
      targetSessionId: spawn.sessionId,
      requestIds: triggers,
    });
    if (!reserve.length) return;
  }
  // auto: excerpts only for parent-started turns. all: today's behavior. final: compact.
  const includeReply =
    policy === "all" ? !waiting : policy === "final" ? false : parentStarted && !waiting;
  const card = childOutcomeCard({
    childId: thread.id,
    title: thread.title,
    outcome,
    reply: includeReply ? lastReply(thread) : "",
  });
  sendToSession(
    {
      session_id: spawn.sessionId,
      body: card.body,
      mode: "queue",
      // `final` sends one report per child; a stable request id dedupes later turns.
      request_id:
        policy === "final"
          ? `child:${thread.id}:final`.slice(0, 128)
          : `child:${thread.id}:${eventId}`.slice(0, 128),
    },
    {
      kind: "system",
      session_id: thread.id,
      native_id: thread.runtimeId,
      backend: sessionMessageBackend(thread.backend),
      label: `child session ${thread.title}`.slice(0, 200),
    },
    card.delivery,
    reserve.length ? reserve : undefined,
  ).catch((error) =>
    logger.warn("Could not notify the parent session", {
      child: thread.id,
      parent: spawn.sessionId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

function childOutcomeCard(input: {
  childId: string;
  title: string;
  outcome: ChildOutcome;
  reply: string;
}): { body: string; delivery: SessionDelivery } {
  const { childId, outcome, reply } = input;
  const waiting = outcome === "question" || outcome === "approval";
  const head = `[orc child-session id=${childId} outcome=${outcome}]\nChild session "${input.title}" ${outcomeText(outcome)}.`;
  const tail = `Read more with session_status {"session_id":"${childId}"}.`;
  const room = SESSION_MESSAGE_MAX_BODY - head.length - tail.length - 40;
  const trimmedReply = reply
    ? reply.length > room
      ? `${reply.slice(0, room)}\n[truncated]`
      : reply
    : "";
  const body = [head, trimmedReply ? `Last reply:\n${trimmedReply}` : "", tail]
    .filter(Boolean)
    .join("\n\n");
  const normalizedOutcome = waiting ? "waiting" : outcome;
  const waitingFor = waiting ? (outcome as "question" | "approval") : undefined;
  return {
    body,
    delivery: {
      kind: "child_outcome",
      session_id: childId,
      title: (input.title.trim() || childId).slice(0, 200),
      outcome: normalizedOutcome,
      ...(waitingFor ? { waiting_for: waitingFor } : {}),
      summary: childOutcomeSummary(normalizedOutcome, reply, waitingFor),
      body: trimmedReply || body,
    },
  };
}

/**
 * Per-native session observation, so turn attribution can fail closed. A turn is
 * only attributed when this process saw the non-running boundary it started from;
 * after a restart or a gap the window is unknown and the turn stays status-only.
 */
const nativeObservations = new Map<
  string,
  { lastStatus: string; turnStart: number | null; lastNonRunningAt: number | null }
>();

/**
 * D4 native reader: a gateway child's notify policy is consumed here, on the
 * watcher's observed status/waiting transitions, and reports to its ORC parent.
 */
export function notifyNativeParent(
  row: {
    id: string;
    backend: string;
    runtime_session_id: string | null;
    execution_host?: string | null;
    title: string | null;
    summary?: string | null;
    spawned_from_session_id?: string | null;
    notify?: string | null;
  },
  transition: {
    previous: string | null;
    status: string;
    waiting: boolean;
    wasWaiting: boolean;
    waitingReason?: "question" | "permission" | "dialog" | null;
  },
): void {
  const observed = nativeObservations.get(row.id);
  // A running turn's window starts only if this process observed the non-running
  // boundary it came from. Anything else (first sight, restart, dropped event)
  // is unattributable and must not read as parent-started.
  const boundaryObserved =
    observed !== undefined &&
    transition.previous !== null &&
    observed.lastStatus === transition.previous;
  const now = Date.now();
  let turnStart: number | null = null;
  if (transition.status === "running")
    turnStart =
      transition.previous === "running"
        ? (observed?.turnStart ?? null)
        : boundaryObserved
          ? // Start where the turn really began: the last observed non-running
            // boundary, not the moment we noticed it running. Requests delivered
            // between the real turn start and this observation (e.g. the human
            // relay that woke the turn) stay inside the attribution window, so a
            // mixed batch is still read as human and stays private.
            (observed?.lastNonRunningAt ?? now)
          : null;
  else if (transition.previous === "running") turnStart = observed?.turnStart ?? null;
  if (transition.status === "stopped") nativeObservations.delete(row.id);
  else
    nativeObservations.set(row.id, {
      lastStatus: transition.status,
      turnStart: transition.status === "running" ? turnStart : null,
      lastNonRunningAt:
        transition.status !== "running" ? now : (observed?.lastNonRunningAt ?? null),
    });
  // Only the ORC spawn marker counts; native process parentage is not a spawn.
  const parent = row.spawned_from_session_id;
  if (!parent) return;
  const policy =
    row.notify === "all" || row.notify === "final" || row.notify === "none"
      ? row.notify
      : DEFAULT_SESSION_NOTIFY;
  if (policy === "none") return;
  const host = row.execution_host ?? null;
  const nativeId = row.runtime_session_id;
  // An ORC chat turn on this native session reports through notifySpawner instead.
  const backends =
    row.backend === "codex" || row.backend === "codex-cli" ? ["codex", "codex-cli"] : [row.backend];
  const chats = new ChatStore(getSqlite());
  const managed = backends.some(
    (backend) =>
      (nativeId && activeTurns.has(turnKey(host, backend, nativeId))) ||
      (nativeId
        ? chats.byRuntime(backend, host, nativeId).some((thread) => activeTurns.has(thread.id))
        : false),
  );
  if (managed) return;
  const waiting = transition.waiting;
  let outcome: ChildOutcome;
  // The adapter's SessionStatus is running|idle|stopped; a gateway "error" status
  // never reaches this classifier, so there is no error outcome to restore.
  if (transition.status === "stopped" && transition.previous !== "stopped") outcome = "stopped";
  else if (waiting && !transition.wasWaiting)
    outcome = transition.waitingReason === "permission" ? "approval" : "question";
  else if (transition.previous === "running" && transition.status !== "running" && !waiting)
    outcome = "finished";
  else return;
  const mails = new SessionMessageStore(getSqlite());
  // Without a provable turn window no request is parent-started, so private
  // human text stays private (fail closed).
  const requests =
    turnStart === null
      ? []
      : mails.deliveredRequests({ sessionId: row.id, nativeId, since: turnStart });
  // A batch that carries any human input belongs to the human: even a parent
  // request alongside it must not make the turn parent-started (AC9).
  const mixed = requests.some((request) => request.sender_kind !== "session");
  const fromParent = mixed
    ? []
    : requests.filter(
        (request) =>
          request.sender_session_id &&
          (request.sender_session_id === parent ||
            spawnChain(parent).includes(request.sender_session_id) ||
            sessionRelationship(row.id, request.sender_session_id) === "parent"),
      );
  const parentStarted = fromParent.length > 0;
  if (policy === "auto" && outcome === "finished" && !parentStarted) return;
  // `final` reports once, at session termination. A native session returning to
  // idle after a turn (`finished`) is an ordinary turn boundary, not termination.
  const terminal = outcome === "stopped";
  if (policy === "final" && !terminal) return;
  const triggers = fromParent.map((request) => request.id);
  let reserve: string[] = [];
  if (policy !== "final" && outcome === "finished" && parentStarted && triggers.length > 0) {
    reserve = mails.openRequestIds({
      senderSessionId: row.id,
      targetSessionId: parent,
      requestIds: triggers,
    });
    if (!reserve.length) return;
  }
  const includeReply =
    policy === "all" ? !waiting : policy === "final" ? false : parentStarted && !waiting;
  const card = childOutcomeCard({
    childId: row.id,
    title: row.title ?? row.id,
    outcome,
    reply: includeReply ? (row.summary ?? "") : "",
  });
  sendToSession(
    {
      session_id: parent,
      body: card.body,
      mode: "queue",
      request_id:
        policy === "final"
          ? `child-final:${row.id}`.slice(0, 128)
          : `child:${row.id}:${outcome}:${turnStart ?? 0}`.slice(0, 128),
    },
    {
      kind: "system",
      session_id: row.id,
      native_id: nativeId,
      backend: sessionMessageBackend(row.backend),
      label: `child session ${row.title ?? row.id}`.slice(0, 200),
    },
    card.delivery,
    reserve.length ? reserve : undefined,
  ).catch((error) =>
    logger.warn("Could not notify the parent session", {
      child: row.id,
      parent,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

type LineageRow = {
  id: string;
  title: string | null;
  status: string;
  task_id: string | null;
  runtime_session_id: string | null;
  backend: string;
  execution_host: string | null;
  parent_session_id?: string | null;
  spawned_from_session_id?: string | null;
};

const LINEAGE_COLUMNS =
  "id, coalesce(display_title, title) AS title, status, task_id, runtime_session_id, backend, execution_host, parent_session_id, spawned_from_session_id";

function chatNode(thread: ChatThread): SessionLineage["children"][number] {
  const last = [...thread.messages].reverse().find((message) => message.role === "assistant");
  return {
    id: thread.id,
    title: thread.title,
    kind: "chat",
    status: chatControl().running(thread.id) ? "running" : (last?.turn?.outcome ?? "idle"),
    task_id: null,
  };
}

function sessionNode(row: LineageRow): SessionLineage["children"][number] {
  return {
    id: row.id,
    title: row.title ?? row.id,
    kind: "session",
    status: row.status,
    task_id: row.task_id,
  };
}

export function sessionLineage(
  id: string,
  resolved = resolveSessionRef(id),
  allows?: (projectId: string | null) => boolean,
): SessionLineage {
  const sqlite = getSqlite();
  const chats = new ChatStore(sqlite);
  const own = chats.get(id);
  const row = resolved?.gateway ?? null;
  const threads = own
    ? [own]
    : row?.runtime_session_id
      ? chats.byRuntime(row.backend, row.execution_host, row.runtime_session_id)
      : [];
  const ids = [
    ...new Set(
      [id, row?.id, row?.runtime_session_id, ...threads.map((thread) => thread.id)].filter(
        (value): value is string => !!value,
      ),
    ),
  ];
  const marks = ids.map(() => "?").join(",");
  const delegated = sqlite
    .query<LineageRow, string[]>(
      `SELECT g.id, g.title, g.status, g.task_id, g.runtime_session_id, g.backend, g.execution_host
       FROM gateway_sessions g JOIN tasks t ON t.id = g.task_id
       WHERE t.origin_session_id IN (${marks}) ORDER BY g.created_at DESC LIMIT 200`,
    )
    .all(...ids);
  const parentId =
    threads.find((thread) => thread.spawnedBy)?.spawnedBy?.sessionId ??
    (row?.task_id
      ? sqlite
          .query<{ origin_session_id: string | null }, [string]>(
            "SELECT origin_session_id FROM tasks WHERE id = ?",
          )
          .get(row.task_id)?.origin_session_id
      : null) ??
    row?.parent_session_id ??
    row?.spawned_from_session_id;
  const parentChat = parentId ? chats.get(parentId) : null;
  const { starter, children: nativeChildren } = nativeLaunchFamily(row, allows);
  const relatives =
    nativeChildren.length || starter
      ? sqlite
          .query<LineageRow, [string]>(
            `SELECT ${LINEAGE_COLUMNS} FROM gateway_sessions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC`,
          )
          .all(JSON.stringify([...nativeChildren, starter]))
      : [];
  const parentRow =
    parentId && !parentChat
      ? sqlite
          .query<LineageRow, [string, string | null]>(
            `SELECT ${LINEAGE_COLUMNS} FROM gateway_sessions WHERE (id = ?1 OR runtime_session_id = ?1) AND (?2 IS NULL OR backend = ?2) ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(parentId, row?.backend ?? null)
      : relatives.find((relative) => relative.id === starter);
  return {
    parent: parentChat ? chatNode(parentChat) : parentRow ? sessionNode(parentRow) : null,
    children: [
      ...chats.children(ids).map(chatNode),
      ...delegated.map(sessionNode),
      ...relatives
        .filter((r) => r.id !== starter && !delegated.some((d) => d.id === r.id))
        .map(sessionNode),
    ],
  };
}

type SubagentRow = LineageRow & { transcript_path: string | null; created_at: number };

export async function sessionSubagents(id: string): Promise<SessionSubagents> {
  const sqlite = getSqlite();
  const thread = new ChatStore(sqlite).get(id);
  const parent = sqlite
    .query<SubagentRow, [string, string | null, string | null]>(
      `SELECT ${LINEAGE_COLUMNS}, transcript_path, created_at FROM gateway_sessions
       WHERE (id = ?1 OR runtime_session_id = ?1 OR (runtime_session_id = ?2 AND backend = ?3))
       AND parent_session_id IS NULL ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(
      id,
      thread?.runtimeId ?? null,
      thread?.backend === "codex-cli"
        ? "codex"
        : thread?.backend === "claude-cli"
          ? "claude"
          : (thread?.backend ?? null),
    );
  if (!parent?.runtime_session_id) return { subagents: [] };
  const children = sqlite
    .query<SubagentRow, [string, string, string]>(
      `WITH RECURSIVE tree(id, runtime_session_id) AS (
         SELECT id, runtime_session_id FROM gateway_sessions
         WHERE backend = ?1 AND parent_session_id = ?2 AND coalesce(execution_host, '') = ?3
         UNION
         SELECT g.id, g.runtime_session_id FROM gateway_sessions g JOIN tree t
         ON g.parent_session_id = t.runtime_session_id
         WHERE g.backend = ?1 AND coalesce(g.execution_host, '') = ?3
       )
       SELECT ${LINEAGE_COLUMNS}, transcript_path, created_at FROM gateway_sessions
       WHERE id IN (SELECT id FROM tree) ORDER BY created_at, id LIMIT 500`,
    )
    .all(parent.backend, parent.runtime_session_id, parent.execution_host ?? "");
  const byNative = new Map(children.map((child) => [child.runtime_session_id, child.id]));
  const calls = await subagentToolCalls(
    hostRuntime(execHostFor(parent.execution_host)),
    parent,
    children,
  );
  return {
    subagents: children.map((child) => ({
      id: child.id,
      parent_id: byNative.get(child.parent_session_id ?? null) ?? null,
      session_id: child.runtime_session_id,
      title: child.title ?? "Subagent",
      status: child.status,
      tool_call_id: (child.runtime_session_id && calls.get(child.runtime_session_id)) || null,
      created_at: child.created_at,
    })),
  };
}
