import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentBackend } from "@orcai/agent-runtime";
import { SessionMessageStore } from "@orcai/db/session-messages";
import type { PushTarget } from "../human-request-delivery.js";
import { deliverIdleSessionMessages } from "../session-message-delivery.js";
import { registryIdle } from "../sessions/claude.js";
import type { ChatTurnOptions } from "../sessions/turns.js";

const target: PushTarget = {
  sourceId: "session-a",
  agent: "claude",
  backend: "claude",
  runtimeId: "native-a",
  host: null,
  cwd: process.cwd(),
  model: null,
  fingerprint: "stopped",
};

function fixture(sessionBackend = "claude", runtimeBackend = sessionBackend) {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE gateway_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    backend TEXT NOT NULL,
    runtime_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    title TEXT,
    last_activity_at INTEGER,
    spawned_from_session_id TEXT
  )`);
  db.query(
    "INSERT INTO gateway_sessions (id, backend, runtime_session_id, status) VALUES ('session-a',?,'native-a','stopped')",
  ).run(sessionBackend);
  const store = new SessionMessageStore(db);
  const prompts: string[] = [];
  const options: (ChatTurnOptions | undefined)[] = [];
  const resumed: string[] = [];
  const deps = {
    store,
    target: async () => ({ ...target, agent: sessionBackend, backend: runtimeBackend }),
    idle: async () => true,
    resumed: async (entry: PushTarget) => {
      resumed.push(entry.sourceId);
    },
    backend: () => ({}) as AgentBackend,
    chatTurn: (_target: PushTarget, prompt: string, turn?: ChatTurnOptions) => {
      prompts.push(prompt);
      options.push(turn);
      return Promise.resolve();
    },
  };
  return { db, store, deps, prompts, options, resumed };
}

const human = { kind: "human" as const, label: "human relay (test)" };

test("rechecks a managed terminal when its live registry changes before gateway sync", async () => {
  const { db, store, deps, prompts } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "orc-registry-idle-"));
  const write = (status: string, waitingFor?: string) =>
    writeFileSync(
      join(dir, "worker.json"),
      JSON.stringify({
        pid: process.pid,
        sessionId: "native-a",
        cwd: process.cwd(),
        status,
        ...(waitingFor ? { waitingFor } : {}),
      }),
    );
  try {
    const message = store.create({ session_id: "session-a", body: "resume after busy" }, human);
    const busy = new Map<string, string>();
    const managed = {
      ...deps,
      target: async () => ({ ...target, managedNative: true, fingerprint: "idle:123:1" }),
      idle: async () => registryIdle("native-a", dir) === true,
    };
    write("busy");
    expect(registryIdle("native-a", dir)).toBe(false);
    await deliverIdleSessionMessages(managed, busy);
    expect(store.get(message.id).state).toBe("queued");
    write("waiting", "input needed");
    expect(registryIdle("native-a", dir)).toBe(false);
    await deliverIdleSessionMessages(managed, busy);
    expect(store.get(message.id).state).toBe("queued");
    write("idle");
    expect(registryIdle("native-a", dir)).toBe(true);
    await deliverIdleSessionMessages(managed, busy);
    expect(store.get(message.id).state).toBe("delivered");
    expect(prompts).toHaveLength(1);
    write("shell");
    expect(registryIdle("native-a", dir)).toBe(true);
    expect(registryIdle("missing", dir)).toBeNull();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivers queued messages to an exited session through a chat turn", async () => {
  const { db, store, deps, prompts } = fixture();
  try {
    const message = store.create({ session_id: "session-a", body: "Resume the review" }, human);
    await deliverIdleSessionMessages(deps);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Resume the review");
    expect(prompts[0]).toContain("Delivery is not approval");
    expect(store.get(message.id)).toMatchObject({
      state: "delivered",
      delivered_via: "chat",
    });
  } finally {
    db.close();
  }
});

test("delivers to a stopped session whose chat runtime name differs from its backend", async () => {
  const { db, store, deps, prompts } = fixture("gemini", "acpx");
  try {
    const message = store.create({ session_id: "session-a", body: "Resume Gemini" }, human);
    await deliverIdleSessionMessages(deps);
    expect(prompts[0]).toContain("Resume Gemini");
    expect(store.get(message.id).state).toBe("delivered");
  } finally {
    db.close();
  }
});

test("keeps a queued message when the target is still live", async () => {
  const { db, store, deps, prompts } = fixture();
  try {
    const message = store.create({ session_id: "session-a", body: "Stay queued" }, human);
    await deliverIdleSessionMessages({ ...deps, target: async () => null });
    expect(prompts).toEqual([]);
    expect(store.get(message.id).state).toBe("queued");
  } finally {
    db.close();
  }
});

test("a queued monitor wake is an automated turn", async () => {
  const { db, store, deps, options } = fixture();
  try {
    store.create(
      { session_id: "session-a", body: "Checks finished" },
      { kind: "system", session_id: "monitor-1", label: "ORC monitor" },
    );
    await deliverIdleSessionMessages(deps);
    expect(options[0]).toMatchObject({ origin: "system" });
  } finally {
    db.close();
  }
});
test("attributes the whole batch to the human in either order when a human relay is present", async () => {
  const relay = { session_id: "session-a", body: "human relay note" };
  const request = {
    session_id: "session-a",
    body: "session request",
  };
  const sender = { kind: "session" as const, session_id: "parent-1", label: "session parent-1" };

  for (const humanFirst of [true, false]) {
    const { db, store, deps, prompts, options } = fixture();
    try {
      if (humanFirst) {
        store.create(relay, human);
        store.create(request, sender);
      } else {
        store.create(request, sender);
        store.create(relay, human);
      }
      await deliverIdleSessionMessages(deps);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("human relay note");
      expect(prompts[0]).toContain("session request");
      // A human relay anywhere in the batch keeps the turn human (AC9).
      expect(prompts[0]).not.toContain("This turn was started by session");
      expect(options[0]).toMatchObject({ origin: "human" });
      expect(options[0]?.originRequestIds).toEqual(
        store
          .list("session-a")
          .filter((m) => m.sender_kind === "session")
          .map((m) => m.id),
      );
    } finally {
      db.close();
    }
  }
});

test("keeps a session-started batch attributed to its session", async () => {
  const { db, store, deps, prompts, options } = fixture();
  const sender = { kind: "session" as const, session_id: "parent-1", label: "session parent-1" };
  try {
    store.create({ session_id: "session-a", body: "request one" }, sender);
    store.create({ session_id: "session-a", body: "request two" }, sender);
    await deliverIdleSessionMessages(deps);
    expect(prompts[0]).toContain("This turn was started by session `parent-1`");
    expect(options[0]).toMatchObject({ origin: "session", originSessionId: "parent-1" });
  } finally {
    db.close();
  }
});

test("marks a message failed when the turn cannot be delivered", async () => {
  const { db, store, deps } = fixture();
  try {
    const message = store.create({ session_id: "session-a", body: "Will fail" }, human);
    await deliverIdleSessionMessages({
      ...deps,
      chatTurn: () => Promise.reject(new Error("backend unavailable")),
    });
    expect(store.get(message.id)).toMatchObject({
      state: "failed",
      delivery_error: "backend unavailable",
    });
  } finally {
    db.close();
  }
});

test("a child result that could not be delivered is tried again later", async () => {
  const { db, store, deps, prompts } = fixture();
  try {
    store.enqueue(
      { session_id: "session-a", body: "child finished", mode: "queue", request_id: "child:1" },
      { kind: "system", session_id: "child-a", label: "child" },
      {
        kind: "child_outcome",
        session_id: "child-a",
        title: "child",
        outcome: "finished",
        summary: "done",
        body: "done",
      },
    );
    const id = db.query<{ id: string }, []>("SELECT id FROM session_messages").get()?.id ?? "";
    const retries = new Map<string, { attempts: number; at: number }>();
    const failing = { ...deps, chatTurn: () => Promise.reject(new Error("backend unavailable")) };
    await deliverIdleSessionMessages(failing, new Map(), retries);
    expect(store.get(id).state).toBe("queued");
    const retry = retries.get("session-a");
    expect(retry?.at).toBeGreaterThan(Date.now());

    await deliverIdleSessionMessages(deps, new Map(), retries);
    expect(prompts).toHaveLength(0);

    retries.set("session-a", { attempts: 1, at: 0 });
    await deliverIdleSessionMessages(deps, new Map(), retries);
    expect(prompts).toHaveLength(1);
    expect(store.get(id).state).toBe("delivered");
    expect(retries.size).toBe(0);
  } finally {
    db.close();
  }
});

test("a terminal parent's child result fails for good after five attempts", async () => {
  const { db, store, deps } = fixture();
  try {
    const { message } = store.enqueue(
      { session_id: "session-a", body: "child finished", mode: "queue", request_id: "child:1" },
      { kind: "system", session_id: "child-a", label: "child" },
      {
        kind: "child_outcome",
        session_id: "child-a",
        title: "child",
        outcome: "finished",
        summary: "done",
      },
    );
    const failing = { ...deps, chatTurn: () => Promise.reject(new Error("backend unavailable")) };
    const retries = new Map<string, { attempts: number; at: number }>();
    const states: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      await deliverIdleSessionMessages(failing, new Map(), retries);
      states.push(store.get(message.id).state);
      const retry = retries.get("session-a");
      if (retry) retries.set("session-a", { ...retry, at: 0 });
    }
    expect(states).toEqual(["queued", "queued", "queued", "queued", "failed"]);
    expect(retries.size).toBe(0);
  } finally {
    db.close();
  }
});
