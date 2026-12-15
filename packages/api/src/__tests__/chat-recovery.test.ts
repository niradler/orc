import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { CHAT_TURN_LEASE_STALE_MS, type ChatTurnLease, parseChatThread } from "@orcai/core/chat";
import { ChatStore, installChat } from "@orcai/db/chat";
import {
  reconcileChatTurnLeases,
  TURN_INTERRUPTED_NOTICE,
  TURN_INTERRUPTED_NOTICE_NO_SESSION,
} from "../chat-recovery.js";

function seed(lease: ChatTurnLease, runtimeId: string | null = "ses_native") {
  const db = new Database(":memory:");
  installChat(db);
  const id = crypto.randomUUID();
  const backend = lease.automation === "idle_compaction" ? "claude" : "opencode";
  new ChatStore(db).save(
    parseChatThread({
      id,
      title: "Recovered chat",
      config: { agent: backend },
      cwd: "C:/repo",
      host: null,
      backend,
      sourceId: null,
      runtimeId,
      messages: [],
      updatedAt: 1,
      turn: lease,
    }),
  );
  return { db, id };
}

const deadLease: ChatTurnLease = {
  runId: crypto.randomUUID(),
  startedAt: 1_000,
  status: "running",
  // Above every kernel's pid_max (Linux tops out at 4194304), so never live.
  pid: 2_147_483_647,
  host: hostname(),
  lastHeartbeatAt: 2_000,
  epoch: 1,
};

test.each([
  ["user turn", deadLease, undefined],
  ["idle compaction", { ...deadLease, automation: "idle_compaction" }, {}],
] as const)("an abandoned %s becomes interrupted exactly once", async (_, lease, compaction) => {
  const { db, id } = seed(lease);
  const first = await reconcileChatTurnLeases({ db, now: 5_000 });
  expect(first).toMatchObject({ scanned: 1, interrupted: 1, live: 0 });

  const thread = new ChatStore(db).get(id);
  expect(thread?.turn?.status).toBe("interrupted");
  expect(thread?.runtimeId).toBe("ses_native");
  const note = thread?.messages.at(-1);
  expect(note?.turn?.outcome).toBe("interrupted");
  expect(note?.turn?.idleCompaction).toEqual(compaction);
  expect(note?.activity?.[0]).toMatchObject({ type: "status", text: TURN_INTERRUPTED_NOTICE });

  const second = await reconcileChatTurnLeases({ db, now: 6_000 });
  expect(second).toMatchObject({ scanned: 0, interrupted: 0 });
  expect(new ChatStore(db).get(id)?.messages).toHaveLength(1);
});

test("a lease with no provider session says so instead of claiming a resume", async () => {
  const { db, id } = seed(deadLease, null);
  await reconcileChatTurnLeases({ db, now: 5_000 });
  expect(new ChatStore(db).get(id)?.messages.at(-1)?.activity?.[0]).toMatchObject({
    text: TURN_INTERRUPTED_NOTICE_NO_SESSION,
  });
});

test("a lease held by another live process on this host is left running", async () => {
  // A real second process stands in for a second daemon: only a live pid that is
  // not this one may keep a lease running.
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await Bun.sleep(200);
    const { db } = seed({ ...deadLease, pid: child.pid });
    const summary = await reconcileChatTurnLeases({ db, now: 5_000 });
    expect(summary).toMatchObject({ scanned: 1, interrupted: 0, live: 1 });
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a lease carrying this process's pid is a recycled pid, not a writer", async () => {
  const { db } = seed({ ...deadLease, pid: process.pid });
  const summary = await reconcileChatTurnLeases({ db, now: 5_000 });
  expect(summary).toMatchObject({ interrupted: 1, live: 0 });
});

test("a lease from another host is never assumed live", async () => {
  const { db } = seed({ ...deadLease, pid: process.pid, host: "some-other-machine" });
  const summary = await reconcileChatTurnLeases({ db, now: 5_000 });
  expect(summary).toMatchObject({ interrupted: 1, live: 0 });
});

test("a lease older than the turn hard limit is settled even if its pid was recycled", async () => {
  const { db } = seed({ ...deadLease, pid: process.pid });
  const summary = await reconcileChatTurnLeases({ db, now: 1_000 + CHAT_TURN_LEASE_STALE_MS + 1 });
  expect(summary).toMatchObject({ interrupted: 1, live: 0 });
});

test("restart reports lost work after a completed reply once and leaves settled work alone", async () => {
  const work = [{ kind: "shell" as const, id: "shell", label: "sleep" }];
  for (const backgroundTasks of [work, []]) {
    const { db, id } = seed({ ...deadLease, status: "completed", backgroundTasks });
    try {
      const count = backgroundTasks.length;
      expect((await reconcileChatTurnLeases({ db, now: 5000 })).interrupted).toBe(count);
      const thread = new ChatStore(db).get(id);
      expect(thread?.lostBackgroundWork?.items ?? []).toEqual(backgroundTasks);
      expect(thread?.messages).toHaveLength(count);
      expect((await reconcileChatTurnLeases({ db, now: 6000 })).interrupted).toBe(0);
    } finally {
      db.close();
    }
  }
});

test("checkpoints survive same-run saves, stay out of live history and recover exactly once", async () => {
  const { db, id } = seed(deadLease);
  const store = new ChatStore(db);
  const thread = store.get(id);
  if (!thread) throw new Error("Missing fixture");
  const reply = {
    id: crypto.randomUUID(),
    role: "assistant" as const,
    content: "first part",
    timestamp: 1200,
  };
  store.checkpointReply(id, deadLease.runId, 1, reply);
  thread.title = "Edited while streaming";
  store.save(thread);
  store.checkpointReply(id, deadLease.runId, 2, { ...reply, content: "wrong epoch" });
  expect(store.get(id)?.messages).toEqual([]);
  await reconcileChatTurnLeases({ db, now: 5000 });
  await reconcileChatTurnLeases({ db, now: 6000 });
  expect(store.get(id)?.messages).toMatchObject([
    { id: reply.id, content: reply.content, turn: { outcome: "interrupted" } },
  ]);
  expect(store.readReplyCheckpoint(id, deadLease.runId)).toBeNull();
  db.close();
});

test("a full page of live leases cannot hide an abandoned session during restart", async () => {
  const { db, id } = seed(deadLease);
  const store = new ChatStore(db);
  const thread = store.get(id);
  if (!thread) throw new Error("Missing fixture");
  for (let i = 0; i < 500; i++)
    store.save({
      ...thread,
      id: crypto.randomUUID(),
      turn: { ...deadLease, startedAt: 999, pid: undefined },
    });
  store.save({ ...thread, turn: { ...deadLease, startedAt: 1001 } });
  expect(await reconcileChatTurnLeases({ db, now: 5000 })).toMatchObject({
    scanned: 501,
    live: 500,
    interrupted: 1,
  });
  expect(store.get(id)?.turn?.status).toBe("interrupted");
  db.close();
});
