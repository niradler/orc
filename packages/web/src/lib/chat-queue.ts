import type { ChatMessage } from "@orcai/core/chat";
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES } from "@orcai/core/session-file-types";
import { z } from "zod";
import { getApiUrl } from "@/api/client";
import { readActiveHostId } from "@/lib/api-hosts";

const snapshot = z.object({
  revision: z.string().uuid(),
  entries: z.array(
    z.object({
      id: z.string().uuid(),
      role: z.literal("user"),
      content: z.string().trim().min(1),
      timestamp: z.number(),
      steer: z.boolean().optional(),
      files: z
        .array(z.instanceof(File))
        .max(UPLOAD_MAX_FILES)
        .refine((files) => files.reduce((sum, file) => sum + file.size, 0) <= UPLOAD_MAX_BYTES),
    }),
  ),
});

/** `steer` marks a message meant for the running turn; without it, it waits for the turn to end. */
export type QueuedMessage = ChatMessage & { steer?: boolean | undefined };

export type PendingQueue = {
  queued: QueuedMessage[];
  queuedFiles: Record<string, File[]>;
  sendingQueued?: QueuedMessage | undefined;
  /** The queued message whose connection dropped before the server took it. */
  unsentId?: string | undefined;
  queueRevision?: string | undefined;
  queueWrite?: Promise<boolean | "memory">;
  queueWarning?: string | undefined;
};

export function hasUnsentMessage(
  tab: Pick<PendingQueue, "queued" | "sendingQueued" | "unsentId"> & { reconnecting: boolean },
): boolean {
  if (tab.reconnecting && tab.sendingQueued) return true;
  return !!tab.unsentId && tab.queued.some((entry) => entry.id === tab.unsentId);
}

let database: Promise<IDBDatabase | null> | undefined;

function queueStore() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("orc-chat-queue", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("pending");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  }).catch(() => null);
  return database;
}

export const queueScope = () => JSON.stringify([getApiUrl(), readActiveHostId()]);

// Compare and write in one transaction. A stale tab must not revive a cancelled
// item or dispatch the old version of a message edited in another tab.
export async function saveQueue(
  scope: string,
  threadId: string,
  previous: PendingQueue,
  tab: PendingQueue,
  handoffFrom?: string,
) {
  // Never compare against a revision that failed to commit.
  const prior = await previous.queueWrite;
  if (scope !== queueScope() || prior === false) return false;
  if (prior === "memory") return prior;
  const key = [scope, threadId];
  const messages = tab.sendingQueued ? [tab.sendingQueued, ...tab.queued] : tab.queued;
  const db = await queueStore();
  if (!db) return "memory";
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction("pending", "readwrite");
    const store = tx.objectStore("pending");
    // An Assistant can roll to a new thread between POST and its first response.
    // Move only our revision, without overwriting an existing destination queue.
    const source = handoffFrom ? [scope, handoffFrom] : key;
    const destination = handoffFrom ? store.getKey(key) : undefined;
    const read = store.get(source);
    let owned = false;
    read.onsuccess = () => {
      if (destination?.result !== undefined || read.result?.revision !== previous.queueRevision)
        return;
      if (handoffFrom) store.delete(source);
      owned = true;
      if (messages.length)
        store.put(
          {
            revision: tab.queueRevision,
            entries: messages.map((m) => ({ ...m, files: tab.queuedFiles[m.id] ?? [] })),
          },
          key,
        );
      else store.delete(key);
    };
    tx.oncomplete = () => resolve(owned);
    tx.onabort = () => reject(tx.error);
  });
}

export async function readQueue(
  scope: string,
  threadId: string,
  history: ChatMessage[],
): Promise<PendingQueue | undefined> {
  const db = await queueStore();
  if (!db) return;
  const request = db.transaction("pending").objectStore("pending").get([scope, threadId]);
  const raw = await new Promise<unknown>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (!raw || scope !== queueScope()) return;
  const { revision, entries } = snapshot.parse(raw);
  const seen = new Set(history.map((m) => m.id));
  const queued: QueuedMessage[] = [];
  const queuedFiles: Record<string, File[]> = {};
  for (const { files, ...message } of entries) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    queued.push(message);
    if (files.length) queuedFiles[message.id] = files;
  }
  return { queued, queuedFiles, queueRevision: revision };
}
