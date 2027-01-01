import { changes } from "@orcai/core/changes";
import { createLogger } from "@orcai/core/logger";
import {
  type SessionMessage,
  sessionDeliveryFromMessage,
  sessionMessageBackend,
  sessionMessageContext,
} from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { gateway_sessions } from "@orcai/db/schema";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { eq } from "drizzle-orm";
import { getHandoffService } from "./handoffs/service.js";
import {
  defaultDeliveryBackend,
  deliverWhenIdle,
  type PushTarget,
  pushTargetForSession,
  sessionIdle,
} from "./human-request-delivery.js";
import { loadHeldResults, releaseHeldResults } from "./sessions/child-results.js";
import { registryIdle } from "./sessions/claude.js";
import { requireAgentWake, sessionRelationship } from "./sessions/control.js";
import {
  activeTurns,
  type ChatTurnOptions,
  chatControl,
  runChatTurn,
  turnKey,
} from "./sessions/turns.js";
import { getTerminalManager } from "./terminals/service.js";

const logger = createLogger("session-message-delivery");

const SWEEP_MS = 5 * 60 * 1000;
/** Pending targets are retried this often so an idle parent wakes without waiting for the sweep. */
const RETRY_MS = 3000;

/** A result that could not be delivered is tried again after 5 s, 15 s, 45 s, up to 5 min. */
const RESULT_RETRY_MS = 5000;
const RESULT_RETRY_MAX_MS = 5 * 60 * 1000;
/** Resuming a terminal session starts a process, so an exited one is not tried forever. */
const TERMINAL_RESULT_ATTEMPTS = 5;

type ResultRetry = { attempts: number; at: number };

type DeliveryTarget = PushTarget & { managedNative?: boolean; nativeSourceId?: string };

type DeliveryDeps = {
  store: SessionMessageStore;
  authorize?(message: SessionMessage): void;
  target(sessionId: string): Promise<DeliveryTarget | null>;
  idle(target: DeliveryTarget): Promise<boolean>;
  resumed(target: PushTarget): Promise<void>;
  backend: ReturnType<typeof defaultDeliveryBackend>;
  chatTurn(target: PushTarget, prompt: string, options?: ChatTurnOptions): Promise<void> | null;
};

function chatTarget(threadId: string): DeliveryTarget | null {
  const thread = new ChatStore(getSqlite()).get(threadId);
  if (!thread || thread.spawnedBy?.prompt) return null;
  return {
    sourceId: thread.id,
    ...(thread.sourceId && thread.runtimeId ? { nativeSourceId: thread.sourceId } : {}),
    agent: thread.config.agent,
    backend: thread.backend,
    runtimeId: thread.runtimeId ?? thread.id,
    host: thread.host,
    cwd: thread.cwd,
    model: thread.config.model ?? null,
    fingerprint: `chat:${crypto.randomUUID()}`,
    threadId: thread.id,
  };
}

function deliveryKey(target: PushTarget): string {
  return target.threadId && target.runtimeId === target.threadId
    ? target.threadId
    : turnKey(target.host, target.backend, target.runtimeId);
}

async function managedNativeIdle(target: PushTarget): Promise<boolean | null> {
  const row = await getDb().query.gateway_sessions.findFirst({
    where: eq(gateway_sessions.id, target.sourceId),
  });
  if (!row || !getTerminalManager().findByLiveSession(row.id)) return null;
  // ORC launched this terminal. Claude writes a live registry file, so busy/waiting
  // means a turn is in flight; the synced gateway status can lag behind it.
  if (sessionMessageBackend(row.backend) === "claude" && row.runtime_session_id)
    return registryIdle(row.runtime_session_id);
  return row.status === "idle";
}

async function deliveryTarget(sessionId: string): Promise<DeliveryTarget | null> {
  const chat = chatTarget(sessionId);
  if (chat) return chat;
  const row = await getDb().query.gateway_sessions.findFirst({
    where: eq(gateway_sessions.id, sessionId),
  });
  // A live external session owns its inbox: its next hook delivers. Only exited
  // processes and idle ORC-managed natives are woken here, so no running turn is duplicated.
  if (!row) return null;
  if (row.status === "stopped") return pushTargetForSession(sessionId);
  if (row.status === "idle" && getTerminalManager().findByLiveSession(row.id)) {
    const target = await pushTargetForSession(sessionId);
    return target && { ...target, managedNative: true };
  }
  return null;
}

function defaultDeps(): DeliveryDeps {
  return {
    store: new SessionMessageStore(getSqlite()),
    authorize(message) {
      if (message.sender_kind !== "session") return;
      const owner = new ChatStore(getSqlite()).assistantOwner(message.target_session_id);
      if (owner)
        requireAgentWake(owner, {
          kind: message.sender_kind,
          session_id: message.sender_session_id,
          label: message.sender_label,
        });
    },
    target: deliveryTarget,
    async idle(target) {
      if (!target.threadId) return (await managedNativeIdle(target)) ?? sessionIdle(target);
      if (chatControl().running(target.threadId) || chatControl().full()) return false;
      // A resumed chat can be quiet while its original CLI still owns the writer.
      if (target.nativeSourceId && target.agent === "codex")
        return sessionIdle({ ...target, sourceId: target.nativeSourceId });
      return true;
    },
    resumed: (target) => getHandoffService().markResumed(target.sourceId),
    backend: defaultDeliveryBackend(),
    chatTurn: (target, prompt, options) =>
      runChatTurn(target.threadId ? { threadId: target.threadId } : target, prompt, options) ??
      (target.threadId
        ? Promise.reject(new Error("The chat could not start a turn; retry when it is idle"))
        : null),
  };
}

export async function deliverIdleSessionMessages(
  deps: DeliveryDeps = defaultDeps(),
  busy = new Map<string, string>(),
  retries = new Map<string, ResultRetry>(),
): Promise<void> {
  const targets = new Map<string, DeliveryTarget>();
  for (const sessionId of deps.store.pendingTargets()) {
    if ((retries.get(sessionId)?.at ?? 0) > Date.now()) continue;
    const target = await deps.target(sessionId).catch(() => null);
    if (!target) continue;
    targets.set(deliveryKey(target), target);
  }
  await Promise.all(
    [...targets]
      // A live registry can change without a new gateway fingerprint.
      .filter(
        ([key, target]) =>
          !activeTurns.has(key) && (target.managedNative || busy.get(key) !== target.fingerprint),
      )
      .map(([key, target]) => deliver(deps, key, target, busy, retries)),
  );
}

function deliver(
  deps: DeliveryDeps,
  key: string,
  target: PushTarget,
  busy: Map<string, string>,
  retries: Map<string, ResultRetry>,
): Promise<void> {
  return deliverWhenIdle(deps, key, target, busy, {
    label: "session messages into an exited session",
    claim: () =>
      deps.store.claimTarget(target.sourceId).filter((message) => {
        try {
          deps.authorize?.(message);
          return true;
        } catch (error) {
          deps.store.failed(
            [message.id],
            error instanceof Error ? error.message : "No longer authorized",
          );
          changes.publish("session-messages");
          return false;
        }
      }),
    prompt: (messages) =>
      sessionMessageContext(messages, {
        woken: true,
        relationshipOf: (message) =>
          sessionRelationship(target.sourceId, message.sender_session_id),
        // A mixed batch that carries any human input belongs to the human, so it
        // must not claim a session started the turn (AC9).
        ...(messages.every((message) => message.sender_kind === "session")
          ? {
              turnStartedBySessionId:
                [...messages]
                  .reverse()
                  .find((message) => message.sender_kind === "session" && message.sender_session_id)
                  ?.sender_session_id ?? null,
            }
          : {}),
      }),
    deliveries: (claimed) => claimed.map(sessionDeliveryFromMessage),
    turnOptions: (messages) => {
      // Mixed turns keep human privacy while retaining their causal inputs.
      const originRequestIds = messages
        .filter((message) => message.sender_kind === "session" || message.hop > 0)
        .map((message) => message.id)
        .slice(-20);
      if (
        messages.every(
          (message) => message.sender_kind === "system" || message.sender_kind === "session",
        ) &&
        messages.some((message) => message.sender_kind === "system")
      )
        return { origin: "system", originRequestIds };
      if (!messages.every((message) => message.sender_kind === "session"))
        return { origin: "human", originRequestIds };
      const sender = [...messages]
        .reverse()
        .find((message) => message.sender_kind === "session" && message.sender_session_id);
      return sender
        ? {
            origin: "session",
            originSessionId: sender.sender_session_id,
            originRequestIds,
          }
        : { origin: "human" };
    },
    delivered: (claimed, via) => {
      retries.delete(target.sourceId);
      deps.store.deliver(
        claimed.map((message) => message.id),
        via,
      );
    },
    failed: (claimed, message) => {
      const ids = claimed.map((entry) => entry.id);
      const attempts = (retries.get(target.sourceId)?.attempts ?? 0) + 1;
      if (!target.threadId && attempts >= TERMINAL_RESULT_ATTEMPTS) {
        retries.delete(target.sourceId);
        deps.store.failed(ids, message);
        return;
      }
      const others = deps.store.requeueResults(ids);
      if (others.length) deps.store.failed(others, message);
      if (others.length < ids.length)
        retries.set(target.sourceId, {
          attempts,
          at: Date.now() + Math.min(RESULT_RETRY_MS * 3 ** (attempts - 1), RESULT_RETRY_MAX_MS),
        });
    },
    changed: () => changes.publish("session-messages"),
  });
}

export function startSessionMessageDelivery(): () => void {
  const deps = defaultDeps();
  const busy = new Map<string, string>();
  const retries = new Map<string, ResultRetry>();
  if (deps.store.interruptInFlight()) changes.publish("session-messages", "sessions");
  loadHeldResults();
  let check: ReturnType<typeof setTimeout> | undefined;
  let sweep: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setInterval> | undefined;
  const run = () => {
    chatControl().startPending();
    releaseHeldResults();
    deliverIdleSessionMessages(deps, busy, retries).catch((err) =>
      logger.error("Session message delivery failed", err),
    );
  };
  const schedule = () => {
    clearTimeout(check);
    check = setTimeout(run, 250);
  };
  const unsubscribe = changes.subscribe(({ resources }) => {
    if (resources.includes("session-messages") || resources.includes("sessions")) schedule();
  });
  sweep = setInterval(run, SWEEP_MS);
  sweep.unref();
  retry = setInterval(() => {
    try {
      if (deps.store.pendingTargets().length) run();
    } catch (error) {
      logger.error("Session message retry failed", error);
    }
  }, RETRY_MS);
  retry.unref();
  schedule();
  return () => {
    unsubscribe();
    clearTimeout(check);
    clearInterval(sweep);
    clearInterval(retry);
  };
}
