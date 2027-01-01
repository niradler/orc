import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import {
  type ChatMessage,
  type ChatThread,
  type ChatTurnLease,
  ChatTurnLeaseSchema,
} from "@orcai/core/chat";
import { chatTurnLeaseIsLive } from "@orcai/core/chat-lease";
import { createLogger } from "@orcai/core/logger";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { readTurnJournal, type SealedSegment } from "./chat-turn-journal.js";
import { recordChildOutcome } from "./sessions/child-results.js";

const logger = createLogger("api:chat-recovery");

/** Shown in the transcript of a turn the daemon restart cut short. The native
 *  session behind the thread survives; the next send resumes it. */
export const TURN_INTERRUPTED_NOTICE =
  "The daemon restarted mid-turn; continuing resumes the same native session.";
export const TURN_INTERRUPTED_NOTICE_NO_SESSION =
  "The daemon restarted mid-turn, before this chat established a provider session.";

export type ChatLeaseReconcileSummary = {
  scanned: number;
  interrupted: number;
  live: number;
};

export type ChatLeaseReconcileOptions = {
  /** Injectable for tests; production reads the daemon's database. */
  db?: Database;
  now?: number;
};

/**
 * Boot-time reconcile for chat turn leases, modeled on a provider-runtime
 * recovery sweep: a `running` lease whose owning process is gone belongs to a
 * turn the previous daemon could not finish. Mark it `interrupted` (never
 * `failed` — the native session survives), record one transcript note, and
 * keep runtimeId and providerRefs untouched so the next send resumes.
 *
 * Runs before the API port opens, and is safe to run on every boot and under
 * concurrent boots: the write is a transaction guarded on the lease's runId, so
 * a second reconcile sees the settled lease and appends nothing.
 */
export async function reconcileChatTurnLeases(
  options: ChatLeaseReconcileOptions = {},
): Promise<ChatLeaseReconcileSummary> {
  const db = options.db ?? getSqlite();
  const now = options.now ?? Date.now();
  const rows = db
    .query<{ id: string; data: string }, []>(
      `SELECT id, json_extract(data, '$.turn') AS data FROM chat_threads
        WHERE json_valid(data) AND (json_extract(data, '$.turn.status') = 'running'
          OR (json_extract(data, '$.turn.status') IN ('completed', 'failed') AND json_array_length(data, '$.turn.backgroundTasks') > 0))`,
    )
    .all();
  const summary: ChatLeaseReconcileSummary = { scanned: rows.length, interrupted: 0, live: 0 };
  const me = hostname();
  for (const row of rows) {
    let lease: ChatTurnLease;
    try {
      lease = ChatTurnLeaseSchema.parse(JSON.parse(row.data));
    } catch (error) {
      // An unreadable row is left for the reconcile of a build that can read it.
      logger.warn("Skipping an unparsable chat thread during lease reconcile", {
        error,
        threadId: row.id,
      });
      continue;
    }
    if (chatTurnLeaseIsLive({ ...lease, status: "running" }, { now, host: me })) {
      summary.live++;
      continue;
    }
    if (interruptStaleLease(db, row.id, lease.runId, now)) {
      summary.interrupted++;
      logger.info("Reconciled a chat turn lease left running by the previous daemon", {
        threadId: row.id,
        runId: lease.runId,
      });
    }
  }
  return summary;
}

function restoreSealedSegments(thread: ChatThread, sealed: SealedSegment[]): void {
  for (const { message, beforeId } of sealed) {
    const saved = thread.messages.findIndex((entry) => entry.id === message.id);
    const before = thread.messages.findIndex((entry) => entry.id === beforeId);
    if (saved >= 0) thread.messages[saved] = message;
    else if (before >= 0) thread.messages.splice(before, 0, message);
    else thread.messages.push(message);
  }
}

/**
 * Settles one stale lease: `interrupted` status plus a single transcript note
 * explaining it. Guarded on the lease epoch and runId inside the write, so a
 * concurrent boot — or a new turn that claimed the thread meanwhile — makes
 * this a no-op instead of a duplicate record.
 */
function interruptStaleLease(db: Database, threadId: string, runId: string, now: number): boolean {
  const store = new ChatStore(db);
  let applied = false;
  try {
    db.transaction(() => {
      const thread = store.get(threadId);
      if (thread?.turn?.runId !== runId) return;
      const parked =
        ["completed", "failed"].includes(thread.turn.status) &&
        !!thread.turn.backgroundTasks?.length;
      if (!parked && thread.turn.status !== "running") return;
      const lease = thread.turn;
      // Only a turn the user was waiting on becomes unfinished work in the session list.
      if (parked) thread.turn = { ...lease, backgroundTasks: undefined };
      else if (lease.automation === "idle_compaction")
        thread.turn = { ...lease, status: "stopped" };
      else {
        thread.turn = { ...lease, status: "interrupted" };
        thread.updatedAt = now;
      }
      if (thread.supervision) thread.supervision.status = "paused";
      if (lease.backgroundTasks?.length) {
        thread.lostBackgroundWork = {
          at: now,
          cause: "server_restart",
          items: lease.backgroundTasks,
        };
      }
      // The turn died somewhere between its last heartbeat and this boot; the
      // note is recorded now, below anything the dead turn persisted itself.
      const finishedAt = Math.min(now, Math.max(lease.startedAt, lease.lastHeartbeatAt ?? now));
      const baseNotice = parked
        ? "The daemon restarted after the reply."
        : thread.runtimeId
          ? TURN_INTERRUPTED_NOTICE
          : TURN_INTERRUPTED_NOTICE_NO_SESSION;
      const lostNotice = lease.backgroundTasks?.length
        ? ` Background work cancelled by restart: ${lease.backgroundTasks.map((item) => item.label).join(", ")}.`
        : "";
      const recorded = parked ? undefined : readTurnJournal(runId);
      const live = recorded?.threadId === threadId ? recorded.live : undefined;
      if (live) restoreSealedSegments(thread, recorded?.sealed ?? []);
      const note: ChatMessage = {
        id: live?.id ?? crypto.randomUUID(),
        role: "assistant",
        content: live?.content ?? "",
        ...(live?.model ? { model: live.model } : {}),
        timestamp: now,
        agent: thread.config.agent,
        activity: [
          ...(live?.activity ?? []).slice(-199),
          {
            type: "status",
            id: crypto.randomUUID(),
            text: `${baseNotice}${lostNotice}`,
          },
        ],
        turn: {
          startedAt: lease.startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - lease.startedAt),
          outcome: "interrupted",
          ...(lease.automation === "idle_compaction" ? { idleCompaction: {} } : {}),
        },
      };
      thread.messages.push(note);
      if (lease.automation !== "idle_compaction" && !(parked && thread.heldResult))
        recordChildOutcome(thread, { id: runId, outcome: "interrupted" }, { db });
      // Fenced by the epoch read in this same transaction: a newer turn that
      // claimed the thread makes this a no-op, not an overwrite.
      store.saveTurn(thread, lease.epoch ?? 0);
      applied = true;
    })();
  } catch (error) {
    // A newer turn claimed the thread between the scan and this write, or the
    // row is unreadable. Settling it is another turn's business now.
    logger.warn("Chat turn lease reconcile skipped a thread", { error, threadId });
    return false;
  }
  return applied;
}
