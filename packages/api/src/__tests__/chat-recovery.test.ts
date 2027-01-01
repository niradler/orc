import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  CHAT_TURN_LEASE_STALE_MS,
  type ChatMessage,
  type ChatTurnLease,
  parseChatThread,
} from "@orcai/core/chat";
import { orcHome } from "@orcai/core/home";
import { ChatStore, installChat } from "@orcai/db/chat";
import {
  reconcileChatTurnLeases,
  TURN_INTERRUPTED_NOTICE,
  TURN_INTERRUPTED_NOTICE_NO_SESSION,
} from "../chat-recovery.js";
import { discardTurnJournal, TurnJournal } from "../chat-turn-journal.js";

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
  ["user turn", deadLease, undefined, "interrupted"],
  ["idle compaction", { ...deadLease, automation: "idle_compaction" }, {}, "stopped"],
] as const)("an abandoned %s is recorded exactly once", async (_, lease, compaction, status) => {
  const { db, id } = seed(lease);
  const first = await reconcileChatTurnLeases({ db, now: 5_000 });
  expect(first).toMatchObject({ scanned: 1, interrupted: 1, live: 0 });

  const thread = new ChatStore(db).get(id);
  expect(thread?.turn?.status).toBe(status);
  expect(thread?.updatedAt).toBe(status === "interrupted" ? 5_000 : 1);
  expect(new ChatStore(db).unfinishedOutcomes().get(id)).toBe(
    status === "interrupted" ? "interrupted" : undefined,
  );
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
      expect(thread?.turn?.status).toBe("completed");
      expect(new ChatStore(db).unfinishedOutcomes().size).toBe(0);
      expect((await reconcileChatTurnLeases({ db, now: 6000 })).interrupted).toBe(0);
    } finally {
      db.close();
    }
  }
});

test("a killed turn keeps its streamed text, steps and message boundaries exactly once", async () => {
  const { db, id } = seed(deadLease);
  const store = new ChatStore(db);
  const thread = store.get(id);
  if (!thread) throw new Error("Missing fixture");
  const message = (content: string): ChatMessage => ({
    id: crypto.randomUUID(),
    role: "assistant",
    content,
    timestamp: 1_200,
    activity: [],
  });
  const human: ChatMessage = { ...message("also check this"), role: "user" };
  const sealed = message("before the question");
  const live = { ...message(""), turn: { startedAt: deadLease.startedAt } };
  thread.messages = [human];
  store.save(thread);

  const journal = new TurnJournal(deadLease.runId, () => ({
    provider: { agent: "claude", providerId: "claude" },
    threadId: id,
    live,
    sealed: [{ message: sealed, beforeId: human.id }],
  }));
  journal.recordEvent({ type: "text", text: "first " }, 1_300);
  journal.recordEvent({ type: "text", text: "part" }, 1_400);
  journal.recordEvent(
    { type: "tool_use", data: { id: "tool-1", name: "Read", input: "{}" } },
    1_500,
  );
  journal.close();
  const path = join(orcHome(), "chat-turns", `${deadLease.runId}.jsonl`);
  appendFileSync(path, '{"type":"event","at":1600,"eve');

  await reconcileChatTurnLeases({ db, now: 5_000 });
  await reconcileChatTurnLeases({ db, now: 6_000 });
  const messages = store.get(id)?.messages;
  expect(messages?.map((entry) => [entry.id, entry.content])).toEqual([
    [sealed.id, sealed.content],
    [human.id, human.content],
    [live.id, "first part"],
  ]);
  expect(messages?.at(-1)?.turn?.outcome).toBe("interrupted");
  expect(messages?.at(-1)?.activity).toMatchObject([
    { type: "tool", id: "tool-1" },
    { type: "status", text: TURN_INTERRUPTED_NOTICE },
  ]);
  discardTurnJournal(deadLease.runId);
  db.close();
});

test.each([
  ["null", "null"],
  ["a broken snapshot", '{"type":"snapshot","threadId":"x","live":{"content":1},"sealed":[]}'],
  ["a broken event", '{"type":"event","at":1,"event":{"type":"text"}}'],
  ["an unknown kind", '{"type":"later"}'],
])("a turn record holding %s still settles the turn with the text before it", async (_, bad) => {
  const { db, id } = seed(deadLease);
  const live: ChatMessage = {
    id: crypto.randomUUID(),
    role: "assistant",
    content: "",
    timestamp: 1_200,
    activity: [],
  };
  const journal = new TurnJournal(deadLease.runId, () => ({
    provider: { agent: "claude", providerId: "claude" },
    threadId: id,
    live,
    sealed: [],
  }));
  journal.recordEvent({ type: "text", text: "kept" }, 1_300);
  journal.close();
  appendFileSync(join(orcHome(), "chat-turns", `${deadLease.runId}.jsonl`), `${bad}\n`);
  try {
    expect((await reconcileChatTurnLeases({ db, now: 5_000 })).interrupted).toBe(1);
    const thread = new ChatStore(db).get(id);
    expect(thread?.turn?.status).toBe("interrupted");
    expect(thread?.messages.at(-1)).toMatchObject({ id: live.id, content: "kept" });
  } finally {
    discardTurnJournal(deadLease.runId);
    db.close();
  }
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
