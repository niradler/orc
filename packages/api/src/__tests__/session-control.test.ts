import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  type AgentUnexpectedExit,
  createBackend,
  registerBackend,
  SteerNotConsumedError,
} from "@orcai/agent-runtime";
import type { ChatEvent, ChatThread } from "@orcai/core/chat";
import { resetConfig, updateGlobalConfig } from "@orcai/core/config";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import type {
  SessionLineage,
  SessionMessage,
  SessionMessageResult,
  SessionStatus,
} from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { deliverIdleAnswers } from "../human-request-delivery";
import { checkMonitors } from "../monitors";
import type { createApp } from "../server";
import {
  deliverIdleSessionMessages,
  startSessionMessageDelivery,
} from "../session-message-delivery";
import { recordNativeOutcome } from "../sessions/child-results";
import { chatControl } from "../sessions/turns";
import { req, setupTestApp, teardownTestApp } from "./helpers";

type Turn = { prompt: string; steers: string[]; release: () => void; cwd: string };

let slow: Promise<void> = Promise.resolve();
let failPreflight = false;
let fakeBackend: () => AgentBackend;
let app: ReturnType<typeof createApp>;
let original: AgentBackend;
const turns: Turn[] = [];
const home = mkdtempSync(join(tmpdir(), "orc-session-control-"));
const repo = realpathSync(mkdtempSync(join(tmpdir(), "orc-session-control-repo-")));
const oldHome = process.env.HOME;
const oldProfile = process.env.USERPROFILE;
const oldMock = process.env.ORC_E2E_CHAT_MOCK;

function fakeSession(cwd: string, runtimeId: string): AgentSession {
  let turn: Turn | undefined;
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  return {
    id: runtimeId,
    capabilities: createBackend("claude").capabilities,
    send: async (prompt) => {
      turn = { prompt, steers: [], release, cwd };
      turns.push(turn);
    },
    steer: async (text) => {
      turn?.steers.push(text);
    },
    interrupt: async () => release(),
    respondPermission: () => {},
    alive: () => true,
    close: async () => release(),
    async *events(): AsyncIterable<AgentEvent> {
      yield { type: "text", data: "working" };
      await gate;
      const prompt = turn?.prompt ?? "";
      if (prompt.includes("AC9-FAIL")) {
        yield { type: "error", data: "AC9 simulated failure" };
        return;
      }
      const marker = prompt.match(/AC9-MARKER-[A-Za-z0-9-]+/)?.[0];
      const shown = (
        /^Session `[^`]+`.* started you with the task below/.test(prompt)
          ? prompt.split("\n\n").slice(1).join("\n\n")
          : prompt
      ).slice(0, 40);
      yield { type: "text", data: marker ? ` ${marker}-reply` : ` done: ${shown}` };
      yield { type: "result", data: { runtimeSessionId: runtimeId } };
    },
  };
}

async function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function turnFor(prompt: string): Promise<Turn> {
  return until(() => turns.find((turn) => turn.prompt.includes(prompt)), prompt);
}

/**
 * Poll the delivery loop until the expected turn appears. A single pass can race the
 * previous turn's lease release, so retry instead of relying on one wake.
 */
async function wakeUntil<T>(read: () => T | undefined | false, label: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    void deliverIdleSessionMessages();
    const value = read();
    if (value) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startParent(
  prompt: string,
  cwd: string,
  extra: Record<string, unknown> = {},
): Promise<ChatThread> {
  const response = await app.request("/api/chat/stream", {
    method: "POST",
    headers: { Authorization: "Bearer test-secret", "Content-Type": "application/json" },
    body: JSON.stringify({
      agent: "claude",
      workspace: { cwd },
      messages: [{ role: "user", content: prompt }],
      ...extra,
    }),
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No chat stream");
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
    const event = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as ChatEvent)
      .find((entry) => entry.type === "thread");
    if (event?.type === "thread") {
      void reader.cancel().catch(() => {});
      return event.thread;
    }
  }
  throw new Error("Chat stream ended without a thread");
}

const as = (sessionId: string) => ({ "X-ORC-Session": sessionId });

/** Send a message from the human into an existing chat and stop reading at its thread event. */
async function humanSend(
  threadId: string,
  content: string,
  desktopClientId?: string,
): Promise<ChatThread> {
  const response = await app.request("/api/chat/stream", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-secret",
      "Content-Type": "application/json",
      ...(desktopClientId ? { "X-Orc-Desktop-Client": desktopClientId } : {}),
    },
    body: JSON.stringify({ threadId, messages: [{ role: "user", content }] }),
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No chat stream");
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
    const event = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as ChatEvent)
      .find((entry) => entry.type === "thread");
    if (event?.type === "thread") {
      void reader.cancel().catch(() => {});
      return event.thread;
    }
  }
  throw new Error("Chat stream ended without a thread");
}

/**
 * Release every gated turn and sweep queued messages until a pass starts nothing.
 * A leftover queued notification would otherwise start a gated turn in the next test
 * and hold one of the four chat workers, so every describe gets this cleanup.
 */
async function drainSessionTurns(): Promise<void> {
  for (const turn of turns) turn.release();
  for (let pass = 0; pass < 10; pass++) {
    const before = turns.length;
    const swept = deliverIdleSessionMessages();
    const releaser = setInterval(() => {
      for (const turn of turns.slice(before)) turn.release();
    }, 10);
    await swept;
    clearInterval(releaser);
    for (const turn of turns.slice(before)) turn.release();
    if (turns.length === before) break;
  }
}

afterEach(drainSessionTurns);

async function status(id: string): Promise<SessionStatus> {
  return (await req(app, "GET", `/sessions/live/${id}/status`)).json<SessionStatus>();
}

async function inbox(id: string): Promise<SessionMessage[]> {
  return (await req(app, "GET", `/sessions/live/${id}/messages`))
    .json<{
      messages: SessionMessage[];
    }>()
    .then((body) => body.messages);
}

beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.ORC_E2E_CHAT_MOCK;
  app = setupTestApp();
  updateGlobalConfig((raw) => {
    raw.preferences = { chat: { agent: "claude", model: "fixture", autoApprove: false } };
  });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  original = createBackend("claude");
  let count = 0;
  fakeBackend = () => ({
    ...original,
    preflight: async () => {
      await slow;
      return failPreflight ? { ok: false, error: "agent unavailable" } : { ok: true };
    },
    startSession: async (opts) => fakeSession(opts.cwd, `native-${++count}`),
    resumeSession: async (id, opts) => fakeSession(opts.cwd, id),
  });
  registerBackend("claude", fakeBackend);
});

afterAll(() => {
  for (const turn of turns) turn.release();
  registerBackend("claude", () => original);
  teardownTestApp();
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  if (oldProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = oldProfile;
  if (oldMock !== undefined) process.env.ORC_E2E_CHAT_MOCK = oldMock;
  resetConfig();
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("agent session control", () => {
  test("desktop routing belongs to one turn, even when web resumes the same conversation", async () => {
    const thread = await startParent("routing: start", repo);
    const first = await turnFor("routing: start");
    expect(chatControl().desktopClient?.(thread.id)).toBeUndefined();
    first.release();
    await until(() => !chatControl().running(thread.id), "initial turn idle");
    const clientId = crypto.randomUUID();
    await humanSend(thread.id, "routing: desktop", clientId);
    const desktop = await turnFor("routing: desktop");
    expect(chatControl().desktopClient?.(thread.id)).toBe(clientId);
    expect(desktop.prompt).not.toContain(clientId);
    desktop.release();
    await until(() => !chatControl().running(thread.id), "desktop turn idle");
    await humanSend(thread.id, "routing: web");
    const web = await turnFor("routing: web");
    expect(chatControl().desktopClient?.(thread.id)).toBeUndefined();
    expect(JSON.stringify(new ChatStore(getSqlite()).get(thread.id))).not.toContain(clientId);
    web.release();
  });
  test("should launch an inventory specialist as a temporary child without rebinding its parent", async () => {
    const parent = await startParent("inventory-parent: check patch", repo);
    const directory = join(repo, ".apm", "agents");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "specialist.agent.md"),
      "---\ndescription: Specialist\n---\nReview invariants independently.",
    );
    const launch = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "specialist: review", inventory_agent: "specialist", notify: false },
      as(parent.id),
    );
    expect(launch.status).toBe(200);
    const child = await launch.json<SessionStatus>();
    const turn = await turnFor("specialist: review");
    const store = new ChatStore(getSqlite());
    expect(store.get(child.session_id)?.config.system).toContain(
      "Review invariants independently.",
    );
    expect(store.get(child.session_id)?.assistant).toBeUndefined();
    expect(store.get(parent.id)?.config.system).not.toContain("Review invariants independently.");
    expect(
      (
        await req(
          app,
          "POST",
          "/sessions/live/spawn",
          { prompt: "bad", inventory_agent: "missing-specialist" },
          as(parent.id),
        )
      ).status,
    ).toBe(400);
    turn.release();
    (await turnFor("inventory-parent:")).release();
  });

  test("a managed build wakes its busy owner once only after the current turn finishes", async () => {
    const owner = await startParent("working while building", repo, {
      permissionMode: "bypassPermissions",
    });
    const current = await turnFor("working while building");
    const result = await req(
      app,
      "POST",
      "/monitors",
      {
        session_id: owner.id,
        source: { kind: "command", command: "echo build-complete", cwd: repo },
        timeout_secs: 60,
        delivery: "queue",
      },
      as(owner.id),
    );
    expect(result.status).toBe(201);
    const { monitor } = await result.json();
    const job = { id: monitor.source.job_id };
    const command = await until(async () => {
      const response = await req(app, "GET", `/monitors/${monitor.id}`);
      expect(response.status).toBe(200);
      const { command } = await response.json();
      return command.status === "running" ? false : command;
    }, "detached build to exit");
    expect({ status: command.status, exit: command.exit_code }).toEqual({
      status: "completed",
      exit: 0,
    });
    await checkMonitors();
    await deliverIdleSessionMessages();
    const marker = `Monitor ${monitor.id} reported`;
    expect(turns.filter((turn) => turn.prompt.includes(marker))).toHaveLength(0);
    expect(current.steers).toHaveLength(0);
    expect((await inbox(owner.id)).find((row) => row.body.includes(marker))?.state).toBe("queued");
    current.release();
    await until(() => !chatControl().running(owner.id), "owner idle");
    const delivering = deliverIdleSessionMessages();
    const wake = await turnFor(marker);
    expect(wake.prompt).toContain(`Command ${job.id} completed (exit 0)`);
    wake.release();
    await delivering;
    await checkMonitors();
    await deliverIdleSessionMessages();
    expect(turns.filter((turn) => turn.prompt.includes(marker))).toHaveLength(1);
    expect((await inbox(owner.id)).find((row) => row.body.includes(marker))?.state).toBe(
      "delivered",
    );
  });

  test("should spawn a child in the parent's folder, steer it, and push its result back into the busy parent", async () => {
    const parent = await startParent("parent: coordinate the work", repo);
    const parentTurn = await turnFor("parent: coordinate");

    const spawned = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "child: fix the flaky test", title: "Fix flaky test", request_id: "spawn-1" },
      as(parent.id),
    );
    expect(spawned.status).toBe(200);
    const child = await spawned.json<SessionStatus>();
    expect(child).toMatchObject({
      title: "Fix flaky test",
      status: "running",
      parent_session_id: parent.id,
      cwd: repo,
    });
    const childTurn = await turnFor("child: fix the flaky");
    expect(childTurn.cwd).toBe(repo);

    const again = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "child: fix the flaky test", request_id: "spawn-1" },
      as(parent.id),
    );
    expect((await again.json<SessionStatus>()).session_id).toBe(child.session_id);
    const escalated = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "child: run free", permission_mode: "bypassPermissions", request_id: "spawn-2" },
      as(parent.id),
    );
    expect(escalated.status).toBe(403);
    expect(await escalated.text()).toContain("cannot start a session in bypassPermissions");
    const settings = readProviderSettings();
    const template = settings.providers.find((item) => item.agent === "claude");
    if (!template) throw new Error("Missing built-in Claude fixture profile");
    saveProviderSettings({
      ...settings,
      providers: [
        ...settings.providers,
        {
          ...template,
          id: "claude-bypass",
          name: "Claude bypass",
          enabled: true,
          options: { runtime: "claude-sdk", options: { permissionMode: "bypassPermissions" } },
        },
      ],
    });
    const viaProvider = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "child: run free", provider_id: "claude-bypass", request_id: "spawn-3" },
      as(parent.id),
    );
    expect(viaProvider.status).toBe(403);
    expect(await viaProvider.text()).toContain("agent options approve more than that");

    const steered = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "Also check the retry path", mode: "steer" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(steered.target.delivery).toBe("steer");
    expect(steered.receipt).toMatchObject({ status: "steered" });
    expect(steered.receipt?.note).toContain("Do not poll");
    expect(steered.message).toMatchObject({ state: "delivered", delivered_via: "steer" });
    expect(childTurn.steers.join("\n")).toContain("Also check the retry path");
    const childThread = await (await req(app, "GET", `/chat/threads/${child.session_id}`)).json<{
      messages: { role: string; deliveries?: { kind: string; summary: string }[] }[];
    }>();
    expect(
      childThread.messages.some(
        (m) =>
          m.role === "user" &&
          m.deliveries?.some(
            (d) => d.kind === "relay" && d.summary.includes("Also check the retry path"),
          ),
      ),
    ).toBe(true);

    const waiting = req(
      app,
      "POST",
      `/sessions/live/${child.session_id}/wait`,
      { until: "idle", timeout_s: 5 },
      as(parent.id),
    );
    childTurn.release();
    const waited = await (await waiting).json<SessionStatus & { timed_out: boolean }>();
    expect(waited).toMatchObject({ status: "idle", timed_out: false });
    expect(waited.last_message).toContain("done: child: fix the flaky");
    expect(
      getSqlite()
        .query(
          "SELECT 1 FROM notifications WHERE source_id=? AND type IN ('agent.finished','agent.failed')",
        )
        .get(child.session_id),
    ).toBeNull();
    const mails = new SessionMessageStore(getSqlite());
    const inFlight = mails.create(
      { session_id: child.session_id, body: "external follow-up", mode: "queue" },
      { kind: "human", label: "external" },
    );
    expect(mails.take(inFlight.id)).toBe(true);
    expect((await status(child.session_id)).status).toBe("running");
    mails.release(inFlight.id);
    mails.cancel(inFlight.id);
    expect((await status(child.session_id)).status).toBe("idle");

    const queuedNotice = await until(
      async () =>
        (await inbox(parent.id)).find((message) => message.sender_session_id === child.session_id),
      "parent notice queued",
    );
    expect(parentTurn.steers).toEqual([]);
    expect(queuedNotice).toMatchObject({
      sender_kind: "system",
      sender_session_id: child.session_id,
      state: "queued",
      delivery: {
        kind: "child_outcome",
        session_id: child.session_id,
        title: "Fix flaky test",
        outcome: "finished",
      },
    });
    expect(queuedNotice.body).toContain("done: child: fix the flaky");

    const deliveredNow = await req(app, "POST", `/session-messages/${queuedNotice.id}/deliver`);
    expect(deliveredNow.status).toBe(200);
    expect(await deliveredNow.json()).toMatchObject({
      id: queuedNotice.id,
      state: "delivered",
      delivered_via: "steer",
    });
    const steeredNotice = await until(
      () => parentTurn.steers.find((text) => text.includes("Fix flaky test")),
      "parent steer after deliver now",
    );
    expect(steeredNotice).toContain("Delivery is not approval");
    expect(steeredNotice).toContain("done: child: fix the flaky");
    const parentThread = await (await req(app, "GET", `/chat/threads/${parent.id}`)).json<{
      messages: {
        role: string;
        deliveries?: { kind: string; session_id?: string | null; outcome?: string }[];
      }[];
    }>();
    expect(
      parentThread.messages.some(
        (m) =>
          m.role === "user" &&
          m.deliveries?.some(
            (d) =>
              d.kind === "child_outcome" &&
              d.session_id === child.session_id &&
              d.outcome === "finished",
          ),
      ),
    ).toBe(true);

    const lineage = await (
      await req(app, "GET", `/sessions/live/${parent.id}/lineage`)
    ).json<SessionLineage>();
    expect(lineage.children.map((node) => node.id)).toEqual([child.session_id]);
    const up = await (
      await req(app, "GET", `/sessions/live/${child.session_id}/lineage`)
    ).json<SessionLineage>();
    expect(up.parent?.id).toBe(parent.id);

    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");
  });

  test("should refuse steer, interrupt and stop from a session that did not start the target", async () => {
    const owner = await startParent("owner: plan", repo);
    (await turnFor("owner: plan")).release();
    const stranger = await startParent("stranger: plan", repo);
    (await turnFor("stranger: plan")).release();
    await until(async () => (await status(owner.id)).status === "idle", "owner idle");
    const child = await (
      await req(app, "POST", "/sessions/live/spawn", { prompt: "child: audit" }, as(owner.id))
    ).json<SessionStatus>();
    const childTurn = await turnFor("child: audit");

    for (const mode of ["steer", "interrupt"] as const)
      expect(
        (
          await req(
            app,
            "POST",
            "/session-messages",
            { session_id: child.session_id, body: "take over", mode },
            as(stranger.id),
          )
        ).status,
      ).toBe(403);
    expect(
      (
        await req(
          app,
          "POST",
          `/sessions/live/${child.session_id}/stop`,
          undefined,
          as(stranger.id),
        )
      ).status,
    ).toBe(403);

    const queued = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "stranger: please also lint" },
        as(stranger.id),
      )
    ).json<SessionMessageResult>();
    expect(queued.message.state).toBe("queued");
    expect(queued.target.delivery).toBe("chat");
    expect(queued.receipt?.status).toBe("queued");

    childTurn.release();
    await until(() => !chatControl().running(child.session_id), "child turn ended");
    expect((await status(child.session_id)).status).toBe("running");
    const delivering = deliverIdleSessionMessages();
    (await turnFor("stranger: please also lint")).release();
    (await turnFor(`Child session "child: audit"`)).release();
    await delivering;
    expect((await inbox(child.session_id)).find((m) => m.body.includes("lint"))).toMatchObject({
      state: "delivered",
      delivered_via: "chat",
    });
  });

  test("should steer by default when an ancestor messages a running child", async () => {
    const parent = await startParent("default-steer parent", repo);
    (await turnFor("default-steer parent")).release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");
    const child = await (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "default-steer child", notify: false },
        as(parent.id),
      )
    ).json<SessionStatus>();
    const childTurn = await turnFor("default-steer child");
    const sent = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "steer by default note" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(sent.target.delivery).toBe("steer");
    expect(sent.receipt).toMatchObject({ status: "steered" });
    expect(sent.message).toMatchObject({ state: "delivered", delivered_via: "steer" });
    expect(childTurn.steers.join("\n")).toContain("steer by default note");
    childTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");
  });

  test("should fall back to queue by default when the running turn refuses steering", async () => {
    registerBackend("claude", () => ({
      ...fakeBackend(),
      startSession: async (opts) => {
        const base = fakeSession(opts.cwd, `native-default-fallback-${crypto.randomUUID()}`);
        return {
          ...base,
          steer: async () => {
            throw new SteerNotConsumedError();
          },
        };
      },
    }));
    try {
      const parent = await startParent("default-fallback parent", repo);
      const parentTurn = await turnFor("default-fallback parent");
      await until(() => chatControl().canSteer({ threadId: parent.id }), "parent steerable");
      const sent = await (
        await req(app, "POST", `/sessions/live/${parent.id}/messages`, {
          body: "default fallback note",
        })
      ).json<SessionMessageResult>();
      expect(sent.message.state).toBe("queued");
      expect(sent.receipt?.status).toBe("queued");
      expect(parentTurn.steers).toEqual([]);
      parentTurn.release();
      await until(() => !chatControl().running(parent.id), "parent turn ended");
      const delivering = deliverIdleSessionMessages();
      (await turnFor("default fallback note")).release();
      await delivering;
      expect(
        (await inbox(parent.id)).find((m) => m.body.includes("default fallback note")),
      ).toMatchObject({ state: "delivered", delivered_via: "chat" });
    } finally {
      registerBackend("claude", fakeBackend);
    }
  });

  test("should interrupt a running child and deliver the message as its next turn", async () => {
    const parent = await startParent("boss: plan", repo);
    (await turnFor("boss: plan")).release();
    await until(async () => (await status(parent.id)).status === "idle", "boss idle");
    const child = await (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: long refactor", notify: false },
        as(parent.id),
      )
    ).json<SessionStatus>();
    await turnFor("child: long refactor");
    const interrupt = () =>
      req(
        app,
        "POST",
        "/session-messages",
        {
          session_id: child.session_id,
          body: "stop and fix the build first",
          mode: "interrupt",
          request_id: "interrupt-once",
        },
        as(parent.id),
      );
    const sent = await (await interrupt()).json<SessionMessageResult>();
    expect(sent.message.state).toBe("queued");
    await until(() => !chatControl().running(child.session_id), "child turn stopped");
    const delivering = deliverIdleSessionMessages();
    const replacement = await turnFor("stop and fix the build first");
    const retry = await (await interrupt()).json<SessionMessageResult>();
    expect(retry.message.id).toBe(sent.message.id);
    expect((await status(child.session_id)).stopping).toBe(false);
    replacement.release();
    await delivering;
    expect((await status(child.session_id)).status).toBe("idle");
    expect((await inbox(child.session_id))[0]).toMatchObject({
      state: "delivered",
      delivered_via: "chat",
    });
  });

  test("should create a worktree, use a project's folder, and let cwd override it", async () => {
    const parent = await startParent("lead: split work", repo);
    (await turnFor("lead: split work")).release();
    await until(async () => (await status(parent.id)).status === "idle", "lead idle");
    const child = await (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: isolated change", worktree: true, notify: false },
        as(parent.id),
      )
    ).json<SessionStatus>();
    expect(child.cwd.startsWith(join(repo, ".orc", "worktrees"))).toBe(true);
    // git prints forward slashes even on Windows.
    const listed = execFileSync("git", ["-C", repo, "worktree", "list"]).toString();
    expect(listed.replaceAll("\\", "/")).toContain(child.cwd.replaceAll("\\", "/"));
    (await turnFor("child: isolated change")).release();

    const other = mkdtempSync(join(tmpdir(), "orc-session-control-other-"));
    try {
      getSqlite()
        .query("INSERT INTO projects (id, name, scope) VALUES ('other-project', 'other', ?)")
        .run(other);
      const elsewhere = await (
        await req(
          app,
          "POST",
          "/sessions/live/spawn",
          { prompt: "child: in the other project", project_id: "other-project", notify: false },
          as(parent.id),
        )
      ).json<SessionStatus>();
      expect(elsewhere).toMatchObject({ project_id: "other-project", cwd: other });
      (await turnFor("child: in the other project")).release();

      const overridden = await (
        await req(
          app,
          "POST",
          "/sessions/live/spawn",
          {
            prompt: "child: cwd wins",
            project_id: "other-project",
            cwd: repo,
            notify: false,
          },
          as(parent.id),
        )
      ).json<SessionStatus>();
      expect(overridden).toMatchObject({ project_id: "other-project", cwd: repo });
      (await turnFor("child: cwd wins")).release();

      const unknownHost = await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: bad host", host: "session-control-missing-host", notify: false },
        as(parent.id),
      );
      expect(unknownHost.status).toBe(400);
      expect(await unknownHost.text()).toContain("Unknown SSH host");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("should steer a human answer into the asking chat's running turn", async () => {
    const asker = await startParent("asker: needs a decision", repo);
    const turn = await turnFor("asker: needs a decision");
    const requests = new HumanRequestStore(getSqlite());
    const asked = requests.create({
      origin: {
        session_id: "native-asker",
        backend: "claude",
        request_id: "ask-1",
        chat_thread_id: asker.id,
      },
      kind: "question",
      prompt: "Which database should I use?",
    });
    requests.respond(asked.id, asked.version, { kind: "question", answer: "Use Postgres" });
    getSqlite()
      .query("UPDATE human_requests SET answered_at = answered_at - 60000 WHERE id = ?")
      .run(asked.id);
    await deliverIdleAnswers();
    expect(turn.steers.join("\n")).toContain("Answer: Use Postgres");
    expect(requests.get(asked.id).status).toBe("delivered");
    turn.release();
  });

  test("should start a child with the parent's permission mode and report a queued child as running", async () => {
    const parent = await startParent("cautious: plan", repo, { permissionMode: "acceptEdits" });
    (await turnFor("cautious: plan")).release();
    await until(async () => (await status(parent.id)).status === "idle", "cautious idle");
    const child = await (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: careful edit", notify: false },
        as(parent.id),
      )
    ).json<SessionStatus>();
    const thread = await (
      await req(app, "GET", `/chat/threads/${child.session_id}`)
    ).json<ChatThread>();
    expect(thread.config.permissionMode).toBe("acceptEdits");
    (await turnFor("child: careful edit")).release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");

    await req(
      app,
      "POST",
      "/session-messages",
      { session_id: child.session_id, body: "one more pass" },
      as(parent.id),
    );
    expect((await status(child.session_id)).status).toBe("running");
    const waited = await (
      await req(
        app,
        "POST",
        `/sessions/live/${child.session_id}/wait`,
        { timeout_s: 1 },
        as(parent.id),
      )
    ).json<SessionStatus & { timed_out: boolean }>();
    expect(waited.timed_out).toBe(true);
  });

  test("should queue a child while every chat worker is busy, wait on several children, and stop a whole tree", async () => {
    const lead = await startParent("lead: fan out", repo);
    const leadTurn = await turnFor("lead: fan out");
    const spawn = async (prompt: string) =>
      (
        await req(app, "POST", "/sessions/live/spawn", { prompt, notify: true }, as(lead.id))
      ).json<SessionStatus>();
    const first = await spawn("worker one");
    const second = await spawn("worker two");
    const third = await spawn("worker three");
    const queued = await spawn("worker four");
    expect(queued.status).toBe("queued");
    const firstTurn = await turnFor("worker one");

    const any = req(
      app,
      "POST",
      "/sessions/live/wait",
      { session_ids: [first.session_id, second.session_id], mode: "any", timeout_s: 5 },
      as(lead.id),
    );
    firstTurn.release();
    const anyResult = await (await any).json<{ sessions: SessionStatus[]; timed_out: boolean }>();
    expect(anyResult.timed_out).toBe(false);
    expect(anyResult.sessions[0]?.status).toBe("idle");
    await turnFor("worker four");
    expect((await status(queued.session_id)).status).toBe("running");
    const notice = await until(
      async () =>
        (await inbox(lead.id)).find((message) => message.sender_session_id === first.session_id),
      "lead notified",
    );
    expect(leadTurn.steers).toEqual([]);
    expect(notice.state).toBe("queued");
    expect(notice.body).toContain(`[orc child-session id=${first.session_id} outcome=finished]`);

    leadTurn.release();
    await until(() => !chatControl().running(lead.id), "lead finished turn");
    const delivering = deliverIdleSessionMessages();
    const followup = await turnFor(`[orc child-session id=${first.session_id} outcome=finished]`);
    expect(followup.prompt).toContain("Delivery is not approval");
    followup.release();
    await delivering;
    const leadThread = await (await req(app, "GET", `/chat/threads/${lead.id}`)).json<{
      messages: {
        role: string;
        deliveries?: { kind: string; session_id?: string | null; outcome?: string }[];
      }[];
    }>();
    expect(
      leadThread.messages.some(
        (m) =>
          m.role === "user" &&
          m.deliveries?.some(
            (d) =>
              d.kind === "child_outcome" &&
              d.session_id === first.session_id &&
              d.outcome === "finished",
          ),
      ),
    ).toBe(true);

    const stopped = await req(app, "POST", `/sessions/live/${lead.id}/stop`);
    expect(stopped.status).toBe(200);
    await until(
      () =>
        [lead.id, second.session_id, third.session_id, queued.session_id].every(
          (id) => !chatControl().running(id),
        ),
      "tree stopped",
    );
  });
  test("should keep a cascade-stopped parent stopped instead of waking it with child notes", async () => {
    const lead = await startParent("calm lead: fan out", repo);
    await turnFor("calm lead: fan out");
    const child = (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "calm worker", notify: true },
        as(lead.id),
      )
    ).json<SessionStatus>();
    const { session_id } = await child;
    await turnFor("calm worker");
    expect((await req(app, "POST", `/sessions/live/${lead.id}/stop`)).status).toBe(200);
    await until(
      () => !chatControl().running(lead.id) && !chatControl().running(session_id),
      "tree stopped",
    );
    await Bun.sleep(50);
    const before = turns.length;
    void deliverIdleSessionMessages();
    await Bun.sleep(200);
    expect((await inbox(lead.id)).filter((message) => message.state !== "delivered")).toEqual([]);
    expect(chatControl().running(lead.id)).toBe(false);
    expect(turns.some((turn) => turn.prompt.includes(`id=${session_id}`))).toBe(false);
    for (const turn of turns.slice(before)) turn.release();
    await until(() => !chatControl().full(), "workers free");
  });

  test("should stop a queued child caught while it starts, report cancelled ones as stopped, and queue racing spawns", async () => {
    const lead = await startParent("race lead: fan out", repo);
    await turnFor("race lead: fan out");
    const spawn = async (prompt: string) =>
      (
        await req(app, "POST", "/sessions/live/spawn", { prompt }, as(lead.id))
      ).json<SessionStatus>();
    const prompts = ["race one", "race two", "race three", "race four"];
    const started = await Promise.all(prompts.map(spawn));
    expect(started.map((child) => child.status).sort()).toEqual([
      "queued",
      "running",
      "running",
      "running",
    ]);
    const index = started.findIndex((child) => child.status === "queued");
    const queued = started[index] as SessionStatus;
    const queuedPrompt = prompts[index] as string;
    const runningPrompt = prompts[
      started.findIndex((child) => child.status === "running")
    ] as string;
    const cancelled = await spawn("race cancelled");
    expect(cancelled.status).toBe("queued");
    const send = await app.request("/api/chat/stream", {
      method: "POST",
      headers: { Authorization: "Bearer test-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: queued.session_id,
        messages: [{ role: "user", content: "jump the queue" }],
      }),
    });
    expect(send.status).toBe(409);
    expect((await req(app, "POST", `/sessions/live/${cancelled.session_id}/stop`)).status).toBe(
      200,
    );
    expect((await status(cancelled.session_id)).status).toBe("stopped");

    let open = () => {};
    slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    (await turnFor(runningPrompt)).release();
    await until(() => chatControl().running(queued.session_id), "queued child dequeued");
    expect((await req(app, "POST", `/sessions/live/${queued.session_id}/stop`)).status).toBe(200);
    open();
    slow = Promise.resolve();
    await until(() => !chatControl().running(queued.session_id), "dequeued child stopped");
    expect(turns.some((turn) => turn.prompt.includes(queuedPrompt))).toBe(false);
    expect((await status(queued.session_id)).status).toBe("stopped");
    expect(turns.filter((turn) => turn.prompt === "jump the queue")).toEqual([]);
    for (const turn of turns) turn.release();
    await req(app, "POST", `/sessions/live/${lead.id}/stop`);
  });
  test("should show a notify to the assistant alias without starting a turn, then hand it over once on claim", async () => {
    const card = {
      session_id: "assistant",
      body: "## Morning digest\n\nThree PRs merged overnight.",
      mode: "notify",
      title: "Morning digest",
      summary: "Three PRs merged overnight",
      links: [
        { kind: "pad", id: "pad-1", label: "Digest pad" },
        { kind: "url", url: "https://example.com/report" },
      ],
    };
    const missing = await req(app, "POST", "/session-messages", card);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Open the ORC Assistant once");

    const assistant = await startParent("assistant home", repo);
    (await turnFor("assistant home")).release();
    await until(() => !chatControl().running(assistant.id), "assistant idle");
    const chats = new ChatStore(getSqlite());
    chats.save({
      ...(chats.get(assistant.id) as ChatThread),
      assistant: { id: "assistant", startedOrder: 1 },
    });
    const routine = await startParent("routine sender", repo);
    (await turnFor("routine sender")).release();
    await until(() => !chatControl().running(routine.id), "routine idle");
    const before = chats.get(assistant.id)?.messages.length;
    const turnCount = turns.length;

    const misuse = await req(
      app,
      "POST",
      "/session-messages",
      { ...card, mode: "queue" },
      as(routine.id),
    );
    expect(misuse.status).toBe(400);

    const sent = await req(app, "POST", "/session-messages", card, as(routine.id));
    expect(sent.status).toBe(200);
    const result = await sent.json<SessionMessageResult>();
    expect(result.target.session_id).toBe(assistant.id);
    expect(result.receipt?.note).toContain("never starts a turn");
    expect(result.message).toMatchObject({
      state: "queued",
      sender_session_id: routine.id,
      delivery: {
        kind: "notify",
        session_id: routine.id,
        title: "Morning digest",
        summary: "Three PRs merged overnight",
        body: card.body,
        links: card.links,
      },
    });

    await deliverIdleSessionMessages();
    await Bun.sleep(200);
    expect(turns.length).toBe(turnCount);
    expect(chatControl().running(assistant.id)).toBe(false);
    expect(chats.get(assistant.id)?.messages.length).toBe(before);
    expect((await status(assistant.id)).queue).toEqual([]);
    expect((await inbox(assistant.id)).find((m) => m.id === result.message.id)?.state).toBe(
      "queued",
    );
    expect((await req(app, "POST", `/session-messages/${result.message.id}/deliver`)).status).toBe(
      409,
    );

    const mails = new SessionMessageStore(getSqlite());
    const claimed = mails.claimNotify([assistant.id, "unrelated"]);
    expect(claimed.map((m) => [m.id, m.state, m.delivered_via])).toEqual([
      [result.message.id, "delivering", null],
    ]);
    expect(mails.claimNotify([assistant.id])).toEqual([]);
    mails.deliver([result.message.id], "chat");
    expect((await inbox(assistant.id)).find((m) => m.id === result.message.id)?.state).toBe(
      "delivered",
    );
    expect(turns.length).toBe(turnCount);
  });
  test("should withdraw messages queued for a stopped tree and deliver ones sent after the stop", async () => {
    const lead = await startParent("withdraw lead", repo);
    await turnFor("withdraw lead");
    const child = await (
      await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "withdraw child", notify: true },
        as(lead.id),
      )
    ).json<SessionStatus>();
    await turnFor("withdraw child");
    const early = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "stale followup", mode: "queue" },
        as(lead.id),
      )
    ).json<SessionMessageResult>();
    expect((await req(app, "POST", `/sessions/live/${lead.id}/stop`)).status).toBe(200);
    await until(
      () => !chatControl().running(lead.id) && !chatControl().running(child.session_id),
      "tree stopped",
    );
    void deliverIdleSessionMessages();
    await Bun.sleep(200);
    expect(turns.some((turn) => turn.prompt.includes("stale followup"))).toBe(false);
    expect((await inbox(child.session_id)).find((m) => m.id === early.message.id)?.state).toBe(
      "cancelled",
    );
    expect((await status(child.session_id)).status).toBe("stopped");

    await req(app, "POST", `/sessions/live/${child.session_id}/messages`, { body: "fresh work" });
    void deliverIdleSessionMessages();
    (await turnFor("fresh work")).release();
    await until(() => !chatControl().running(child.session_id), "fresh work done");
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(lead.id), "lead idle");
  });
  test("should stop a child whose spawn was still starting when the parent's tree was stopped", async () => {
    const lead = await startParent("inflight lead", repo);
    await turnFor("inflight lead");
    let open = () => {};
    slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    const spawning = req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "inflight child", notify: true },
      as(lead.id),
    );
    await Bun.sleep(20);
    expect((await req(app, "POST", `/sessions/live/${lead.id}/stop`)).status).toBe(200);
    open();
    slow = Promise.resolve();
    const child = await (await spawning).json<SessionStatus>();
    await until(() => !chatControl().running(child.session_id), "in-flight child stopped");
    await Bun.sleep(50);
    expect((await status(child.session_id)).status).toBe("stopped");
    expect((await inbox(lead.id)).filter((message) => message.state === "queued")).toEqual([]);
    expect(chatControl().running(lead.id)).toBe(false);
    const late = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "late child", notify: true },
      as(lead.id),
    );
    expect(late.status).toBe(409);
  });
  test("should report a queued child that fails to start as failed, and tell the parent about a human stop during its start", async () => {
    const lead = await startParent("gaps lead", repo);
    await turnFor("gaps lead");
    const spawn = async (prompt: string) =>
      (
        await req(app, "POST", "/sessions/live/spawn", { prompt, notify: true }, as(lead.id))
      ).json<SessionStatus>();
    const running = [await spawn("gaps one"), await spawn("gaps two"), await spawn("gaps three")];
    expect(running.map((child) => child.status)).toEqual(["running", "running", "running"]);
    const broken = await spawn("gaps broken");
    const stoppedByHuman = await spawn("gaps stopped");
    expect([broken.status, stoppedByHuman.status]).toEqual(["queued", "queued"]);

    failPreflight = true;
    (await turnFor("gaps one")).release();
    await until(async () => (await status(broken.session_id)).status === "failed", "broken failed");
    failPreflight = false;

    let open = () => {};
    slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    (await turnFor("gaps two")).release();
    await until(() => chatControl().running(stoppedByHuman.session_id), "stopped child dequeued");
    expect(
      (await req(app, "POST", `/sessions/live/${stoppedByHuman.session_id}/stop`)).status,
    ).toBe(200);
    failPreflight = true;
    open();
    slow = Promise.resolve();
    await until(() => !chatControl().running(stoppedByHuman.session_id), "start failed");
    failPreflight = false;
    expect((await status(stoppedByHuman.session_id)).status).toBe("stopped");
    const notes = (await inbox(lead.id)).map((message) => message.body.split("\n")[0]);
    expect(notes).toContain(`[orc child-session id=${broken.session_id} outcome=failed]`);
    expect(notes).toContain(`[orc child-session id=${stoppedByHuman.session_id} outcome=stopped]`);
    for (const turn of turns) turn.release();
    await req(app, "POST", `/sessions/live/${lead.id}/stop`);
  });

  test("keeps queued messages waiting while parent holds a human approval prompt and rejects Deliver now with 409", async () => {
    let releaseApproval = () => {};
    let releaseTurn = () => {};
    registerBackend("claude", () => ({
      ...fakeBackend(),
      startSession: async (opts) => {
        const base = fakeSession(opts.cwd, `native-perm-${crypto.randomUUID()}`);
        const approvalGate = new Promise<void>((resolve) => {
          releaseApproval = resolve;
        });
        const turnGate = new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        return {
          ...base,
          respondPermission: () => releaseApproval(),
          interrupt: async () => {
            releaseApproval();
            releaseTurn();
          },
          close: async () => {
            releaseApproval();
            releaseTurn();
          },
          async *events(): AsyncIterable<AgentEvent> {
            yield {
              type: "permission_request",
              data: { requestId: "perm-1", tool: "bash", command: "rm -rf /tmp/x" },
            };
            await approvalGate;
            yield { type: "text", data: "approved and finished" };
            await turnGate;
            yield { type: "result", data: { runtimeSessionId: base.id } };
          },
        };
      },
    }));
    try {
      const parent = await startParent("parent: needs human approval", repo);
      await until(() => Boolean(chatControl().waiting(parent.id)), "parent waiting on approval");

      const queued = await (
        await req(app, "POST", `/sessions/live/${parent.id}/messages`, {
          body: "Child completed while you wait",
          mode: "queue",
        })
      ).json<SessionMessageResult>();
      expect(queued.message.state).toBe("queued");

      const deliverNow = await req(app, "POST", `/session-messages/${queued.message.id}/deliver`);
      expect(deliverNow.status).toBe(409);
      expect(turns.some((turn) => turn.prompt.includes("Child completed while you wait"))).toBe(
        false,
      );
      expect((await inbox(parent.id)).find((m) => m.id === queued.message.id)?.state).toBe(
        "queued",
      );

      const activeThread = await (
        await req(app, "GET", `/chat/threads/${parent.id}`)
      ).json<ChatThread>();
      const runId = activeThread.turn?.runId;
      expect(runId).toBeTruthy();
      expect(
        (
          await req(app, "POST", `/chat/runs/${runId}/permission`, {
            requestId: "perm-1",
            decision: "approved",
          })
        ).status,
      ).toBe(200);
      releaseTurn();
      await until(() => !chatControl().running(parent.id), "parent turn ended");
      const delivering = deliverIdleSessionMessages();
      const deliveryTurn = await turnFor("Child completed while you wait");
      deliveryTurn.release();
      await delivering;
      expect((await inbox(parent.id)).find((m) => m.id === queued.message.id)?.state).toBe(
        "delivered",
      );
      await until(async () => (await status(parent.id)).status === "idle", "parent idle");
    } finally {
      releaseApproval();
      releaseTurn();
      registerBackend("claude", fakeBackend);
    }
  });

  test("marks STEER_UNCONFIRMED as failed without requeuing and releases SteerNotConsumedError back to queued", async () => {
    let steerMode: "not-consumed" | "unconfirmed" = "not-consumed";
    registerBackend("claude", () => ({
      ...fakeBackend(),
      startSession: async (opts) => {
        const base = fakeSession(opts.cwd, `native-steer-err-${crypto.randomUUID()}`);
        return {
          ...base,
          steer: async () => {
            if (steerMode === "not-consumed") throw new SteerNotConsumedError();
            throw new Error("transport dropped mid-steer");
          },
        };
      },
    }));
    try {
      const parent = await startParent("parent: steer error handling", repo);
      const parentTurn = await turnFor("parent: steer error handling");
      await until(
        () => chatControl().canSteer({ threadId: parent.id }),
        "parent steerable before steer errors",
      );

      steerMode = "not-consumed";
      const soft = await (
        await req(app, "POST", `/sessions/live/${parent.id}/messages`, {
          body: "soft steer refusal",
          mode: "steer",
        })
      ).json<SessionMessageResult>();
      expect(soft.message.state).toBe("queued");
      expect(soft.receipt?.status).toBe("queued");

      const retryDeliver = await req(app, "POST", `/session-messages/${soft.message.id}/deliver`);
      expect(retryDeliver.status).toBe(409);
      expect((await inbox(parent.id)).find((m) => m.id === soft.message.id)?.state).toBe("queued");

      steerMode = "unconfirmed";
      const hardSend = await (
        await req(app, "POST", `/sessions/live/${parent.id}/messages`, {
          body: "hard steer failure",
          mode: "steer",
        })
      ).json<SessionMessageResult>();
      expect(hardSend.message.state).toBe("failed");
      expect(hardSend.receipt?.status).toBe("failed");

      const deliverUnconfirmed = await req(
        app,
        "POST",
        `/session-messages/${soft.message.id}/deliver`,
      );
      expect(deliverUnconfirmed.status).toBe(409);
      const afterUnconfirmed = (await inbox(parent.id)).find((m) => m.id === soft.message.id);
      expect(afterUnconfirmed?.state).toBe("failed");

      parentTurn.release();
      await until(async () => (await status(parent.id)).status === "idle", "parent idle");
    } finally {
      registerBackend("claude", fakeBackend);
    }
  });
});

describe("child work rollup", () => {
  test("an idle parent reads working while its spawned child holds a turn", async () => {
    const parent = await startParent("parent: delegate and rest", repo);
    const parentTurn = await turnFor("parent: delegate");
    await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt: "child: long run", title: "Long run" },
      as(parent.id),
    );
    const childTurn = await turnFor("child: long run");
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");

    // The parent's own turn ended, but the child still holds work: the status, the
    // thread list and the thread session payload must all say so.
    const idle = await status(parent.id);
    expect(idle.status).toBe("idle");
    expect(idle.working_children).toBe(1);
    expect(idle.waiting_children).toBe(0);
    const threads = await (await req(app, "GET", "/chat/threads")).json<{
      threads: { id: string; workingChildren: number; waitingChildren: number }[];
    }>();
    const row = threads.threads.find((thread) => thread.id === parent.id);
    expect(row?.workingChildren).toBe(1);
    const session = await (await req(app, "GET", `/chat/threads/${parent.id}/session`)).json<{
      workingChildren: number;
      waitingChildren: number;
      stopping: boolean;
    }>();
    expect(session.workingChildren).toBe(1);
    expect(session.stopping).toBe(false);

    childTurn.release();
    await until(async () => (await status(parent.id)).working_children === 0, "child settled");
    for (const turn of turns) turn.release();
  });

  test("native subagents discovered under the session count as child work", async () => {
    const parent = await startParent("parent: native children", repo);
    const parentTurn = await turnFor("parent: native");
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");
    const thread = await (await req(app, "GET", `/chat/threads/${parent.id}`)).json<{
      runtimeId: string | null;
    }>();
    expect(thread.runtimeId).toBeTruthy();
    const sqlite = getSqlite();
    const subagentId = `sub-${crypto.randomUUID()}`;
    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, mode, status, role, parent_session_id, runtime_session_id, created_at, updated_at)
         VALUES (?, '__live-sessions__', 'claude', 'agent:claude', 'running', 'worker', ?, ?, unixepoch(), unixepoch())`,
      )
      .run(subagentId, thread.runtimeId, `native-${subagentId}`);
    try {
      const withChild = await status(parent.id);
      expect(withChild.status).toBe("idle");
      expect(withChild.working_children).toBe(1);
      sqlite.query("UPDATE gateway_sessions SET status = 'stopped' WHERE id = ?").run(subagentId);
      expect((await status(parent.id)).working_children).toBe(0);
    } finally {
      sqlite.query("DELETE FROM gateway_sessions WHERE id = ?").run(subagentId);
    }
  });

  test("a requested stop reads stopping until the agent ends the turn", async () => {
    const wrapper = createBackend("claude");
    let releaseTurn = () => {};
    registerBackend("claude", () => ({
      ...wrapper,
      startSession: async (opts) => {
        const session = fakeSession(opts.cwd, `native-stop-${crypto.randomUUID()}`);
        // An agent that acknowledges the interrupt but keeps working: the turn must
        // stay visible as stopping, not flip to idle on the ack.
        return { ...session, interrupt: async () => {}, close: async () => releaseTurn() };
      },
    }));
    try {
      const parent = await startParent("parent: stop me", repo);
      const turn = await turnFor("parent: stop me");
      releaseTurn = turn.release;
      expect((await req(app, "POST", `/sessions/live/${parent.id}/stop`)).status).toBe(200);
      const stopping = await status(parent.id);
      expect(stopping.status).toBe("running");
      expect(stopping.stopping).toBe(true);
      releaseTurn();
      await until(async () => (await status(parent.id)).status === "stopped", "turn drained");
      expect((await status(parent.id)).stopping).toBe(false);
    } finally {
      registerBackend("claude", fakeBackend);
    }
  });
});

describe("observable worker sessions (#533)", () => {
  test("advances mid-turn last_activity_at and activity metadata on tool and thinking events before turn completion", async () => {
    const wrapper = createBackend("claude");
    let pushEvent: ((event: AgentEvent) => void) | undefined;
    let finishTurn: (() => void) | undefined;

    registerBackend("claude", () => ({
      ...wrapper,
      startSession: async () => {
        const runtimeId = `ses_live_${crypto.randomUUID().slice(0, 8)}`;
        const queue: AgentEvent[] = [];
        let wake: (() => void) | undefined;
        let done = false;
        pushEvent = (event) => {
          queue.push(event);
          wake?.();
          wake = undefined;
        };
        finishTurn = () => {
          queue.push({ type: "text", data: "final reply" });
          queue.push({ type: "result", data: { runtimeSessionId: runtimeId } });
          done = true;
          wake?.();
          wake = undefined;
        };
        return {
          id: runtimeId,
          capabilities: wrapper.capabilities,
          getRuntimeSessionId: () => runtimeId,
          send: async () => {},
          interrupt: async () => finishTurn?.(),
          respondPermission: () => {},
          alive: () => !done,
          close: async () => {
            done = true;
            wake?.();
          },
          async *events(): AsyncIterable<AgentEvent> {
            while (!done || queue.length > 0) {
              if (!queue.length) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                continue;
              }
              const next = queue.shift();
              if (next) yield next;
            }
          },
        };
      },
    }));

    try {
      const parent = await startParent("parent: live activity", repo);
      const initial = await status(parent.id);
      expect(initial.status).toBe("running");
      const firstActivityAt = initial.last_activity_at ?? initial.updated_at;

      await Bun.sleep(20);
      pushEvent?.({
        type: "tool_use",
        data: { id: "tool-1", name: "bash", input: '{"command":"git status"}' },
      });
      await until(
        async () => (await status(parent.id)).last_activity === "tool:bash",
        "tool_use activity recorded",
      );
      const afterTool = await status(parent.id);
      expect(afterTool.status).toBe("running");
      expect(afterTool.last_activity).toBe("tool:bash");
      expect(afterTool.activity_count).toBeGreaterThanOrEqual(1);
      expect(afterTool.last_activity_at ?? 0).toBeGreaterThan(firstActivityAt);
      expect(afterTool.updated_at).toBeGreaterThan(firstActivityAt);

      await Bun.sleep(20);
      pushEvent?.({ type: "thinking", data: "analyzing diff" });
      await until(
        async () => (await status(parent.id)).last_activity === "thinking",
        "thinking activity recorded",
      );
      const afterThinking = await status(parent.id);
      expect(afterThinking.last_activity_at ?? 0).toBeGreaterThan(afterTool.last_activity_at ?? 0);
      expect(afterThinking.activity_count).toBeGreaterThan(afterTool.activity_count ?? 0);

      finishTurn?.();
      await until(async () => (await status(parent.id)).status === "idle", "turn completed");
      const settled = await status(parent.id);
      expect(settled.last_message).toBe("final reply");
    } finally {
      registerBackend("claude", () => wrapper);
    }
  });

  test("surfaces runtime spawn errors in start_error and last_message and logs them to /system/logs", async () => {
    const wrapper = createBackend("claude");
    const oldLogFlag = process.env.ORC_LOG_FILE;
    process.env.ORC_LOG_FILE = "1";
    let failLaunch = false;
    registerBackend("claude", () => ({
      ...wrapper,
      startSession: async (opts) => {
        if (failLaunch) throw new Error("Simulated codex launch failure: auth token missing");
        return fakeSession(opts.cwd, `native-ok-${crypto.randomUUID()}`);
      },
    }));

    try {
      const parent = await startParent("parent: spawn error test", repo);
      const parentTurn = await turnFor("parent: spawn error test");
      failLaunch = true;

      const spawned = await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: will fail launch", title: "Failing worker" },
        as(parent.id),
      );
      expect(spawned.status).toBe(200);
      const child = await spawned.json<SessionStatus>();

      await until(async () => (await status(child.session_id)).status === "failed", "child failed");
      const failed = await status(child.session_id);
      expect(failed.status).toBe("failed");
      expect(failed.start_error).toContain("Simulated codex launch failure: auth token missing");
      expect(failed.last_message).toContain("Simulated codex launch failure: auth token missing");

      const logsRes = await req(
        app,
        "GET",
        "/system/logs?level=error&q=Simulated+codex+launch+failure",
      );
      expect(logsRes.status).toBe(200);
      const logsBody = await logsRes.json<{
        path: string;
        entries: { level: string | null; msg: string; data?: string }[];
      }>();
      expect(logsBody.entries.length).toBeGreaterThanOrEqual(1);
      expect(
        logsBody.entries.some((entry) =>
          `${entry.msg} ${entry.data ?? ""}`.includes("Simulated codex launch failure"),
        ),
      ).toBe(true);

      parentTurn.release();
      for (const turn of turns) turn.release();
    } finally {
      if (oldLogFlag === undefined) delete process.env.ORC_LOG_FILE;
      else process.env.ORC_LOG_FILE = oldLogFlag;
      registerBackend("claude", () => wrapper);
    }
  });

  test("normalizes backend alias agent=codex-cli on session spawn", async () => {
    const originalCodex = createBackend("codex-cli");
    registerBackend("codex-cli", () => ({
      ...originalCodex,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => fakeSession(opts.cwd, `native-codex-${crypto.randomUUID()}`),
      resumeSession: async (id, opts) => fakeSession(opts.cwd, id),
    }));
    try {
      const parent = await startParent("parent: codex alias", repo);
      const parentTurn = await turnFor("parent: codex alias");

      const spawned = await req(
        app,
        "POST",
        "/sessions/live/spawn",
        { prompt: "child: codex alias run", agent: "codex-cli", title: "Codex alias worker" },
        as(parent.id),
      );
      expect(spawned.status).toBe(200);
      const child = await spawned.json<SessionStatus>();
      expect(child.agent).toBe("codex");

      const childTurn = await turnFor("child: codex alias run");
      childTurn.release();
      parentTurn.release();
      await until(
        async () => (await status(child.session_id)).status === "idle",
        "codex child idle",
      );
      for (const turn of turns) turn.release();
    } finally {
      registerBackend("codex-cli", () => originalCodex);
    }
  });

  test("resolves chat UUID, gateway record id, and native ses_ id across status, live, transcript, and stop — including discovery-only records", async () => {
    const parent = await startParent("parent: unified ids", repo);
    const parentTurn = await turnFor("parent: unified ids");
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");

    const thread = await (await req(app, "GET", `/chat/threads/${parent.id}`)).json<{
      runtimeId: string | null;
    }>();
    expect(thread.runtimeId).toBeTruthy();

    const sqlite = getSqlite();
    const liveId = `live-${crypto.randomUUID().slice(0, 12)}`;
    const nativeId = thread.runtimeId as string;
    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, mode, status, role, runtime_session_id, title, cwd, created_at, updated_at, last_activity_at)
         VALUES (?, '__live-sessions__', 'claude', 'direct', 'idle', 'worker', ?, 'Unified Session', ?, unixepoch(), unixepoch(), unixepoch())`,
      )
      .run(liveId, nativeId, repo);

    const discoveryId = `disc-${crypto.randomUUID().slice(0, 12)}`;
    const discoveryNative = `ses_discovery_${crypto.randomUUID().slice(0, 8)}`;
    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, mode, status, role, runtime_session_id, title, cwd, created_at, updated_at, last_activity_at)
         VALUES (?, '__live-sessions__', 'opencode', 'direct', 'running', 'worker', ?, 'Discovery Only', ?, unixepoch(), unixepoch(), unixepoch())`,
      )
      .run(discoveryId, discoveryNative, repo);

    try {
      for (const identifier of [parent.id, liveId, nativeId]) {
        const stRes = await req(app, "GET", `/sessions/live/${identifier}/status`);
        expect(stRes.status).toBe(200);
        const stBody = await stRes.json<SessionStatus>();
        expect(stBody.session_id).toBe(parent.id);
        expect(stBody.live_session_id).toBe(liveId);
        expect(stBody.native_session_id).toBe(nativeId);

        const liveRes = await req(app, "GET", `/sessions/live/${identifier}`);
        expect(liveRes.status).toBe(200);
        const liveBody = await liveRes.json<{ id: string; session_id: string | null }>();
        expect(liveBody.id).toBe(liveId);
        expect(liveBody.session_id).toBe(nativeId);

        const trRes = await req(app, "GET", `/sessions/live/${identifier}/transcript`);
        expect(trRes.status).toBe(200);
        const trBody = await trRes.json<{ total: number; turns: unknown[] }>();
        expect(trBody.total).toBeGreaterThanOrEqual(2);
      }

      const discByLive = await req(app, "GET", `/sessions/live/${discoveryId}/status`);
      expect(discByLive.status).toBe(200);
      expect((await discByLive.json<SessionStatus>()).status).toBe("running");

      const discByNative = await req(app, "GET", `/sessions/live/${discoveryNative}/status`);
      expect(discByNative.status).toBe(200);
      expect((await discByNative.json<SessionStatus>()).session_id).toBe(discoveryId);

      const stopRes = await req(app, "POST", `/sessions/live/${discoveryId}/stop`);
      expect(stopRes.status).toBe(200);
      const stoppedBody = await stopRes.json<SessionStatus>();
      expect(stoppedBody.status).toBe("stopped");
    } finally {
      sqlite.query("DELETE FROM gateway_sessions WHERE id IN (?, ?)").run(liveId, discoveryId);
    }
  });

  test("stopSession never signals stopped, non-live, or non-matching OS processes", async () => {
    const { signalLiveSessionProcess, stopSession } = await import("../routes/chat");
    const kills: { pid: number; signal: NodeJS.Signals }[] = [];
    const deps = {
      alive: () => true,
      inspectCommand: (pid: number) =>
        pid === 424242 ? "/usr/local/bin/opencode acp" : "/usr/bin/vim",
      kill: (pid: number, signal: NodeJS.Signals) => {
        kills.push({ pid, signal });
      },
    };

    expect(
      signalLiveSessionProcess(
        {
          status: "stopped",
          chat_id: "__live-sessions__",
          pid: 424242,
          execution_host: null,
          backend: "opencode",
        },
        deps,
      ),
    ).toBe(false);
    expect(
      signalLiveSessionProcess(
        {
          status: "running",
          chat_id: "__task-loop__",
          pid: 424242,
          execution_host: null,
          backend: "opencode",
        },
        deps,
      ),
    ).toBe(false);
    expect(
      signalLiveSessionProcess(
        {
          status: "running",
          chat_id: "__live-sessions__",
          pid: 424243,
          execution_host: null,
          backend: "opencode",
        },
        deps,
      ),
    ).toBe(false);
    expect(kills).toHaveLength(0);

    const sqlite = getSqlite();
    const id = `disc-pid-${crypto.randomUUID().slice(0, 8)}`;
    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, mode, status, role, pid, runtime_session_id, title, cwd, created_at, updated_at, last_activity_at)
         VALUES (?, '__live-sessions__', 'opencode', 'direct', 'running', 'worker', 424242, ?, 'Live OpenCode', ?, unixepoch(), unixepoch(), unixepoch())`,
      )
      .run(id, `ses_${id}`, repo);
    try {
      const stopped = stopSession(id, true, { kind: "human", label: "human" }, deps);
      expect(stopped.status).toBe("stopped");
      expect(kills).toEqual([{ pid: 424242, signal: "SIGTERM" }]);
    } finally {
      sqlite.query("DELETE FROM gateway_sessions WHERE id = ?").run(id);
    }
  });

  test("resolveSessionRef enforces strict backend and execution_host filtering", async () => {
    const { resolveSessionRef } = await import("../sessions/resolve");
    const parent = await startParent("parent: strict resolve", repo);
    const parentTurn = await turnFor("parent: strict resolve");
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");

    const thread = await (await req(app, "GET", `/chat/threads/${parent.id}`)).json<{
      runtimeId: string | null;
    }>();
    const nativeId = thread.runtimeId as string;
    const sqlite = getSqlite();
    const wrongHostId = `host-${crypto.randomUUID().slice(0, 8)}`;
    const wrongBackendId = `backend-${crypto.randomUUID().slice(0, 8)}`;

    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, execution_host, mode, status, role, runtime_session_id, title, cwd, created_at, updated_at, last_activity_at)
         VALUES (?, '__live-sessions__', 'claude', 'remote-box', 'direct', 'idle', 'worker', ?, 'Remote Session', ?, unixepoch(), unixepoch(), unixepoch())`,
      )
      .run(wrongHostId, nativeId, repo);
    sqlite
      .query(
        `INSERT INTO gateway_sessions
           (id, chat_id, backend, execution_host, mode, status, role, runtime_session_id, title, cwd, created_at, updated_at, last_activity_at)
         VALUES (?, '__live-sessions__', 'opencode', NULL, 'direct', 'idle', 'worker', ?, 'Other Backend', ?, unixepoch(), unixepoch(), unixepoch())`,
      )
      .run(wrongBackendId, nativeId, repo);

    try {
      const resolvedThread = resolveSessionRef(parent.id);
      expect(resolvedThread?.thread?.id).toBe(parent.id);
      expect(resolvedThread?.gateway).toBeNull();

      const resolvedCodex = resolveSessionRef(nativeId, { backend: "codex" });
      expect(resolvedCodex).toBeNull();

      const resolvedOpencode = resolveSessionRef(nativeId, { backend: "opencode" });
      expect(resolvedOpencode?.gateway?.id).toBe(wrongBackendId);
    } finally {
      sqlite
        .query("DELETE FROM gateway_sessions WHERE id IN (?, ?)")
        .run(wrongHostId, wrongBackendId);
    }
  });
});

describe("session notify policy (#767)", () => {
  test("a fresh human assignment starts a new chain after three autonomous hops", async () => {
    const a = await startParent("first assignment", repo);
    const b = await startParent("stand by", repo);
    const finish = async (session: ChatThread, turn: Turn) => {
      turn.release();
      await until(async () => (await status(session.id)).status === "idle", "turn finished");
    };
    const send = (from: ChatThread, to: ChatThread, body: string, reply_to?: string) =>
      req(app, "POST", "/session-messages", { session_id: to.id, body, reply_to }, as(from.id));
    const wake = (text: string) =>
      wakeUntil(() => turns.find((turn) => turn.prompt.includes(text)), text);

    await finish(b, await turnFor("stand by"));
    const one = await (await send(a, b, "request-1")).json<SessionMessageResult>();
    expect(one.message.hop).toBe(1);
    await finish(a, await turnFor("first assignment"));
    const secondTurn = await wake("request-1");
    const two = await (await send(b, a, "answer-2", one.message.id)).json<SessionMessageResult>();
    expect(two.message.hop).toBe(2);
    await finish(b, secondTurn);
    const thirdTurn = await wake("answer-2");
    const three = await (await send(a, b, "followup-3")).json<SessionMessageResult>();
    expect(three.message.hop).toBe(3);
    await finish(a, thirdTurn);
    const fourthTurn = await wake("followup-3");
    expect((await send(b, a, "autonomous fourth hop")).status).toBe(409);
    await finish(b, fourthTurn);

    await humanSend(b.id, "fresh assignment");
    expect((await send(b, a, "late reply", three.message.id)).status).toBe(409);
    const fresh = await send(b, a, "unrelated request");
    expect(fresh.status).toBe(200);
    expect((await fresh.json<SessionMessageResult>()).message.hop).toBe(1);
    await finish(b, await turnFor("fresh assignment"));
    await finish(a, await wake("unrelated request"));
  });

  test("a hook delivery continues the chain inside an already running human turn", async () => {
    const a = await startParent("hook requester", repo);
    const b = await startParent("hook recipient", repo);
    const store = new SessionMessageStore(getSqlite());
    const send = async (from: string, to: string) => {
      const response = await req(
        app,
        "POST",
        "/session-messages",
        { session_id: to, body: "hook request", mode: "queue" },
        as(from),
      );
      expect(response.status).toBe(200);
      return (await response.json<SessionMessageResult>()).message;
    };
    const first = await send(a.id, b.id);
    expect(store.claimTarget(b.id).map((item) => item.id)).toEqual([first.id]);
    store.deliver([first.id], "hook");
    expect((await send(b.id, a.id)).hop).toBe(2);
  });

  async function spawnChild(
    parentId: string,
    prompt: string,
    extra: Record<string, unknown> = {},
  ): Promise<SessionStatus> {
    const response = await req(
      app,
      "POST",
      "/sessions/live/spawn",
      { prompt, ...extra },
      as(parentId),
    );
    expect(response.status).toBe(200);
    return response.json<SessionStatus>();
  }

  function openRequests(
    store: SessionMessageStore,
    parentId: string,
    childId: string,
    turnRequestIds: string[] = [],
  ): string[] {
    return store.openRequestsFrom({ parentIds: [parentId], childId, turnRequestIds });
  }

  test("each parent request gets one note and human turns send nothing", async () => {
    const parent = await startParent("notify parent: dispatch", repo);
    const parentTurn = await turnFor("notify parent: dispatch");
    const child = await spawnChild(parent.id, "notify child: audit");
    const spawnTurn = await turnFor("notify child: audit");

    // The wrapper tells the child who spawned it, that this chat is the human's, and where to report.
    expect(spawnTurn.prompt).toContain(`Session \`${parent.id}\` (`);
    expect(spawnTurn.prompt).toContain("Messages typed in this chat are from a human");
    expect(spawnTurn.prompt).toContain("never send that conversation to another session");
    expect(spawnTurn.prompt).toContain("end your turn with the result as your final reply");
    expect(new ChatStore(getSqlite()).get(child.session_id)?.spawnedBy?.notify).toBe(true);

    // The spawn request ends unanswered, so the parent gets one note with the last reply.
    spawnTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");
    const spawnNote = await until(
      async () =>
        (await inbox(parent.id)).find((message) => message.sender_session_id === child.session_id),
      "spawn outcome forwarded",
    );
    expect(spawnNote.body).toContain("outcome=finished");
    expect(spawnNote.body).toContain("It did not answer your request itself");
    expect(spawnNote.body).toContain("Last reply:");
    expect(
      (await inbox(parent.id)).filter((message) => message.sender_session_id === child.session_id),
    ).toHaveLength(1);

    // No request is open, so a human turn in the child's own chat sends nothing.
    await humanSend(child.session_id, "notify child: human question");
    const humanTurn = await turnFor("notify child: human question");
    humanTurn.release();
    await until(
      async () => (await status(child.session_id)).status === "idle",
      "child idle after human turn",
    );
    await Bun.sleep(50);
    expect(
      (await inbox(parent.id)).filter((message) => message.sender_session_id === child.session_id),
    ).toHaveLength(1);

    // A parent session_send turn is forwarded once, and the envelope says a session started it.
    const sent = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "notify parent: summarize" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(sent.target.delivery).toBe("chat");
    const wake = await wakeUntil(
      () => turns.find((turn) => turn.prompt.includes("notify parent: summarize")),
      "parent send wake",
    );
    expect(wake.prompt).toContain(`This turn was started by session \`${parent.id}\``);
    expect(wake.prompt).toContain("; your parent");
    wake.release();
    await until(
      async () =>
        (await inbox(parent.id)).filter((message) => message.sender_session_id === child.session_id)
          .length === 2,
      "session turn forwarded",
    );

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("session_update changes an in-flight child's forwarding before its turn ends", async () => {
    const parent = await startParent("update parent: dispatch", repo);
    const parentTurn = await turnFor("update parent: dispatch");
    const child = await spawnChild(parent.id, "update child: work");
    const childTurn = await turnFor("update child: work");

    const patched = await req(
      app,
      "PATCH",
      `/sessions/live/${child.session_id}`,
      { notify: false },
      as(parent.id),
    );
    expect(patched.status).toBe(200);
    expect(new ChatStore(getSqlite()).get(child.session_id)?.spawnedBy?.notify).toBe(false);
    childTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");
    await Bun.sleep(50);
    expect(
      (await inbox(parent.id)).filter((message) => message.sender_session_id === child.session_id),
    ).toHaveLength(0);

    // The request is still unanswered, so switching back on reports the next turn end.
    expect(
      (
        await req(
          app,
          "PATCH",
          `/sessions/live/${child.session_id}`,
          { notify: true },
          as(parent.id),
        )
      ).status,
    ).toBe(200);
    await humanSend(child.session_id, "update child: human again");
    const humanTurn = await turnFor("update child: human again");
    humanTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle again");
    const forwarded = await until(
      async () =>
        (await inbox(parent.id)).find(
          (message) =>
            message.sender_session_id === child.session_id &&
            message.body.includes("outcome=finished"),
        ),
      "the open request is reported",
    );
    expect(forwarded.body).toContain("A human or an unrelated session may have taken part");
    expect(forwarded.body).not.toContain("Last reply:");

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("an omitted send mode honors the target chat's send_while_running setting", async () => {
    const parent = await startParent("mode parent: dispatch", repo);
    const parentTurn = await turnFor("mode parent: dispatch");
    const child = await spawnChild(parent.id, "mode child: work");
    const childTurn = await turnFor("mode child: work");
    expect(
      (
        await req(
          app,
          "PATCH",
          `/sessions/live/${child.session_id}`,
          { send_while_running: "queue" },
          as(parent.id),
        )
      ).status,
    ).toBe(200);

    const queued = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "mode: queued note" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(queued.message.state).toBe("queued");
    expect(queued.receipt?.status).toBe("queued");
    expect(childTurn.steers).toEqual([]);

    // An explicit steer still wins over the target setting.
    const steered = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body: "mode: steer note", mode: "steer" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(steered.target.delivery).toBe("steer");
    expect(childTurn.steers.join("\n")).toContain("mode: steer note");

    childTurn.release();
    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("a button press waits for the busy chat, wakes it once and a cancel wakes nothing", async () => {
    const chat = await startParent("button chat: offer a job", repo);
    const current = await turnFor("button chat: offer a job");
    const press = {
      press_id: crypto.randomUUID(),
      results: [
        { action: "job.setEnabled", params: { id: "job1", enabled: true }, outcome: "success" },
      ],
    };
    const report = (body: Record<string, unknown>) =>
      req(app, "POST", `/sessions/live/${chat.id}/ui-actions`, body);
    const pressed = () => turns.filter((turn) => turn.prompt.includes("Result: Job enabled"));

    const sent = (await (await report(press)).json<SessionMessageResult>()).message;
    await deliverIdleSessionMessages();
    expect(current.steers).toHaveLength(0);
    expect(pressed()).toHaveLength(0);
    expect((await inbox(chat.id)).find((row) => row.id === sent.id)?.state).toBe("queued");

    current.release();
    await until(() => !chatControl().running(chat.id), "chat idle");
    const wake = await wakeUntil(() => pressed()[0], "button press wake");
    wake.release();
    await until(() => !chatControl().running(chat.id), "chat idle again");
    await report(press);
    await report({
      press_id: crypto.randomUUID(),
      results: [{ action: "job.run", params: { id: "job1" }, outcome: "cancelled" }],
    });
    const before = turns.length;
    await deliverIdleSessionMessages();
    await Bun.sleep(150);
    expect(turns).toHaveLength(before);
    expect(pressed()).toHaveLength(1);
    const stored = new ChatStore(getSqlite()).get(chat.id);
    expect(stored?.messages.flatMap((message) => message.deliveries ?? [])).toMatchObject([
      { kind: "ui_action", title: "Button: Job enabled" },
    ]);
  });

  test("notify never wakes a child and never enters its turn", async () => {
    const parent = await startParent("notify-card parent: dispatch", repo);
    const parentTurn = await turnFor("notify-card parent: dispatch");
    const child = await spawnChild(parent.id, "notify-card child: work");
    const childTurn = await turnFor("notify-card child: work");
    childTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");
    const before = turns.length;

    const card = await (
      await req(
        app,
        "POST",
        `/sessions/live/${child.session_id}/messages`,
        { body: "FYI only", mode: "notify" },
        as(parent.id),
      )
    ).json<SessionMessageResult>();
    expect(card.message.state).toBe("queued");
    expect(card.receipt?.note).toContain("never starts a turn");
    await deliverIdleSessionMessages();
    await Bun.sleep(150);
    expect(turns.length).toBe(before);
    expect((await inbox(child.session_id)).find((m) => m.id === card.message.id)?.state).toBe(
      "queued",
    );

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("reply_to routes out-of-order answers to the requester and suppresses the duplicate forward", async () => {
    const parent = await startParent("reply parent: dispatch", repo);
    const parentTurn = await turnFor("reply parent: dispatch");
    const child = await spawnChild(parent.id, "reply child: audit");
    const spawnTurn = await turnFor("reply child: audit");

    // Let the parent settle so the spawn outcome can be delivered before the requests.
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");
    spawnTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");
    const spawnWake = await wakeUntil(
      () =>
        turns.find((turn) =>
          turn.prompt.includes(`[orc child-session id=${child.session_id} outcome=finished]`),
        ),
      "spawn outcome wake",
    );
    spawnWake.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle again");

    const request = async (body: string) =>
      (
        await req(
          app,
          "POST",
          "/session-messages",
          { session_id: child.session_id, body },
          as(parent.id),
        )
      ).json<SessionMessageResult>();
    const first = await request("request one");
    const second = await request("request two");
    expect([first.message.state, second.message.state]).toEqual(["queued", "queued"]);

    const requestTurn = await wakeUntil(
      () => turns.find((turn) => turn.prompt.includes("request one")),
      "requests wake the child",
    );
    expect(requestTurn.prompt).toContain("request two");
    expect(requestTurn.prompt).toContain("; your parent");

    // Answer out of order: request two first, then request one.
    const reply = async (replyTo: string, body: string) => {
      const result = await (
        await req(
          app,
          "POST",
          "/session-messages",
          { reply_to: replyTo, body },
          as(child.session_id),
        )
      ).json<SessionMessageResult>();
      expect(result.target.session_id).toBe(parent.id);
      expect(result.message.reply_to).toBe(replyTo);
      expect(result.message.state).toBe("queued");
      return result;
    };
    await reply(second.message.id, "answer two");
    await reply(first.message.id, "answer one");

    // The reviewer's race: the child finishes while both replies are still queued,
    // before the parent is woken to consume them.
    requestTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child turn ended");

    const store = new SessionMessageStore(getSqlite());
    expect(openRequests(store, parent.id, child.session_id)).toEqual([]);

    const answerTurn = await wakeUntil(
      () => turns.find((turn) => turn.prompt.includes("answer two")),
      "answers wake the parent",
    );
    expect(answerTurn.prompt).toContain("answer one");
    // No automatic finished card rode along with the two explicit replies.
    expect(answerTurn.prompt).not.toContain("[orc child-session");
    answerTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "answers delivered");

    await Bun.sleep(100);
    const parentInbox = await inbox(parent.id);
    const replies = parentInbox.filter(
      (message) => message.sender_session_id === child.session_id && message.reply_to,
    );
    expect(replies.map((message) => message.body).sort()).toEqual(["answer one", "answer two"]);
    expect(replies.map((message) => message.reply_to).sort()).toEqual(
      [first.message.id, second.message.id].sort(),
    );
    expect(
      parentInbox.filter(
        (message) =>
          message.sender_session_id === child.session_id &&
          message.body.startsWith("[orc child-session"),
      ),
    ).toHaveLength(1);

    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("a mixed human relay and parent request stay human in either order (AC9)", async () => {
    for (const humanFirst of [true, false]) {
      const tag = humanFirst ? "mixed-human-first" : "mixed-request-first";
      const parent = await startParent(`${tag} parent: dispatch`, repo);
      const parentTurn = await turnFor(`${tag} parent: dispatch`);
      const child = await spawnChild(parent.id, `${tag} child: work`);
      const spawnTurn = await turnFor(`${tag} child: work`);
      spawnTurn.release();
      await until(
        async () => (await status(child.session_id)).status === "idle",
        `${tag} spawn idle`,
      );

      const marker = `AC9-MARKER-${tag}`;
      const send = async (body: string, sessionId?: string) =>
        (
          await req(
            app,
            "POST",
            "/session-messages",
            { session_id: child.session_id, body, mode: "queue" },
            sessionId ? as(sessionId) : {},
          )
        ).json<SessionMessageResult>();
      const before = (await inbox(parent.id)).length;
      if (humanFirst) {
        await send(`${marker} human relay note`);
        await send(`${marker} parent request`, parent.id);
      } else {
        await send(`${marker} parent request`, parent.id);
        await send(`${marker} human relay note`);
      }

      const batch = await wakeUntil(
        () => turns.find((turn) => turn.prompt.includes(marker)),
        `${tag} batch wake`,
      );
      expect(batch.prompt).toContain("human relay note");
      expect(batch.prompt).toContain("parent request");
      // A batch with human input is never attributed to the session.
      expect(batch.prompt).not.toContain("This turn was started by session");
      expect(new ChatStore(getSqlite()).get(child.session_id)?.turn).toMatchObject({
        origin: "human",
        originRequestIds: [expect.any(String)],
      });
      batch.release();
      await until(
        async () => (await status(child.session_id)).status === "idle",
        `${tag} batch idle`,
      );

      await Bun.sleep(100);
      const after = await inbox(parent.id);
      // The parent's request still gets its one note, but none of the mixed turn's text.
      expect(after).toHaveLength(before + 1);
      expect(
        after.some((message) =>
          message.body.includes("A human or an unrelated session may have taken part"),
        ),
      ).toBe(true);
      expect(JSON.stringify(after)).not.toContain(marker);
      parentTurn.release();
      for (const turn of turns) turn.release();
      await until(() => !chatControl().running(parent.id), `${tag} parent idle`);
    }
  });

  test("a mixed turn reports failure and stop as status only, never the private reply (AC9)", async () => {
    const parent = await startParent("mixed-status parent: dispatch", repo);
    const parentTurn = await turnFor("mixed-status parent: dispatch");
    const child = await spawnChild(parent.id, "mixed-status child: work");
    const spawnTurn = await turnFor("mixed-status child: work");
    spawnTurn.release();
    await until(
      async () => (await status(child.session_id)).status === "idle",
      "mixed-status spawn idle",
    );

    const send = async (body: string, sessionId?: string) =>
      (
        await req(
          app,
          "POST",
          "/session-messages",
          { session_id: child.session_id, body, mode: "queue" },
          sessionId ? as(sessionId) : {},
        )
      ).json<SessionMessageResult>();
    const mixedBatch = async (marker: string) => {
      await send(`${marker} human relay note`);
      await send(`${marker} parent request`, parent.id);
      const turn = await wakeUntil(
        () => turns.find((entry) => entry.prompt.includes(marker)),
        `${marker} wake`,
      );
      expect(turn.prompt).not.toContain("This turn was started by session");
      return turn;
    };

    const failMarker = "AC9-MARKER-fail";
    const failTurn = await mixedBatch(`${failMarker} AC9-FAIL`);
    failTurn.release();
    await until(
      async () => (await status(child.session_id)).status !== "running",
      "child idle after failure",
    );
    const failedCard = await until(
      async () =>
        (await inbox(parent.id)).find(
          (message) =>
            message.sender_session_id === child.session_id &&
            message.body.includes("outcome=failed"),
        ),
      "failed card forwarded",
    );
    expect(failedCard.body).not.toContain("Last reply:");
    expect(failedCard.body).not.toContain(failMarker);
    expect(JSON.stringify(failedCard.delivery ?? {})).not.toContain(failMarker);

    const stopMarker = "AC9-MARKER-stop";
    const stopTurn = await mixedBatch(stopMarker);
    expect((await req(app, "POST", `/sessions/live/${child.session_id}/stop`)).status).toBe(200);
    await until(async () => (await status(child.session_id)).status === "stopped", "child stopped");
    stopTurn.release();
    const stoppedCard = await until(
      async () =>
        (await inbox(parent.id)).find(
          (message) =>
            message.sender_session_id === child.session_id &&
            message.body.includes("outcome=stopped"),
        ),
      "stopped card forwarded",
    );
    expect(stoppedCard.body).not.toContain("Last reply:");
    expect(stoppedCard.body).not.toContain(stopMarker);
    expect(JSON.stringify(stoppedCard.delivery ?? {})).not.toContain(stopMarker);

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "mixed-status parent idle");
  });

  test("one answered request in a multi-request batch does not suppress the forward (AC10)", async () => {
    const parent = await startParent("partial parent: dispatch", repo);
    const parentTurn = await turnFor("partial parent: dispatch");
    const child = await spawnChild(parent.id, "partial child: work");
    const spawnTurn = await turnFor("partial child: work");
    spawnTurn.release();
    await until(
      async () => (await status(child.session_id)).status === "idle",
      "partial spawn idle",
    );

    const request = async (body: string) =>
      (
        await req(
          app,
          "POST",
          "/session-messages",
          { session_id: child.session_id, body, mode: "queue" },
          as(parent.id),
        )
      ).json<SessionMessageResult>();
    const first = await request("partial request one");
    const second = await request("partial request two");
    const requestTurn = await wakeUntil(
      () => turns.find((turn) => turn.prompt.includes("partial request one")),
      "partial batch wake",
    );

    const answer = await (
      await req(
        app,
        "POST",
        "/session-messages",
        { reply_to: first.message.id, body: "partial answer one" },
        as(child.session_id),
      )
    ).json<SessionMessageResult>();
    expect(answer.message.reply_to).toBe(first.message.id);

    const store = new SessionMessageStore(getSqlite());
    // The queued reply reserved the first request; the second is still open.
    const turnRequestIds = [first.message.id, second.message.id];
    expect(openRequests(store, parent.id, child.session_id, turnRequestIds)).toEqual([
      second.message.id,
    ]);

    requestTurn.release();
    await until(
      async () => (await status(child.session_id)).status === "idle",
      "partial turn ended",
    );

    // The unanswered request keeps the automatic forward visible.
    const card = await until(
      async () =>
        (await inbox(parent.id)).find(
          (message) =>
            message.sender_session_id === child.session_id &&
            message.body.includes("outcome=finished") &&
            message.body.includes("Last reply:"),
        ),
      "partial auto card",
    );
    expect(card.body).toContain("Last reply:");

    await Bun.sleep(100);
    const inboxNow = await inbox(parent.id);
    expect(inboxNow.filter((message) => message.reply_to === first.message.id)).toHaveLength(1);
    // The unanswered request stays open: no reply ever names it.
    expect(inboxNow.filter((message) => message.reply_to === second.message.id)).toHaveLength(0);

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "partial parent idle");
  });

  test("native session depth is tracked even without a parent to notify", async () => {
    const parent = await startParent("native request", repo);
    const row = {
      id: "independent-native",
      backend: "claude",
      runtime_session_id: "independent-runtime",
      title: "Independent native session",
    };
    const db = getSqlite();
    db.query(
      `INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status, title)
       VALUES (?, '__live-sessions__', 'claude', 'direct', ?, 'idle', ?)`,
    ).run(row.id, row.runtime_session_id, row.title);
    const observation = { waiting: false, wasWaiting: false };
    recordNativeOutcome(row, { ...observation, previous: null, status: "idle" });
    const mails = new SessionMessageStore(db);
    const request = mails.create(
      { session_id: row.id, body: "review" },
      { kind: "session", session_id: parent.id, label: "requester" },
    );
    expect(mails.claim("claude", row.runtime_session_id).map((m) => m.id)).toEqual([request.id]);
    mails.deliver([request.id], "hook");
    recordNativeOutcome(row, { ...observation, previous: "idle", status: "running" });
    const result = await req(
      app,
      "POST",
      "/session-messages",
      { session_id: parent.id, body: "review response", mode: "queue" },
      as(row.id),
    );
    expect(result.status).toBe(200);
    expect((await result.json<SessionMessageResult>()).message.hop).toBe(2);
    recordNativeOutcome(row, { ...observation, previous: "running", status: "stopped" });
  });

  test("a native reply is shared only once this process has seen the turn start", async () => {
    const db = getSqlite();
    const insert = (id: string, runtime: string, spawnedFrom: string | null) =>
      db
        .query(
          `INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status, title, spawned_from_session_id)
           VALUES (?, '__live-sessions__', 'claude', 'direct', ?, 'idle', ?, ?)`,
        )
        .run(id, runtime, id, spawnedFrom);
    const parentId = "native-attr-parent";
    const childId = "native-attr-child";
    const childNative = "native-attr-child-runtime";
    insert(parentId, "native-attr-parent-runtime", null);
    insert(childId, childNative, parentId);
    const row = {
      id: childId,
      backend: "claude",
      runtime_session_id: childNative,
      title: "native child",
      spawned_from_session_id: parentId,
      notify: "all",
      summary: "native reply text",
    };
    const mails = new SessionMessageStore(db);
    const deliverRequest = (body: string) => {
      mails.create(
        { session_id: childId, body, mode: "queue" },
        { kind: "session", session_id: parentId, label: "parent session" },
      );
      mails.deliver(
        mails.claim("claude", childNative).map((entry) => entry.id),
        "hook",
      );
    };
    const cards = () =>
      mails
        .list(parentId)
        .filter(
          (message) =>
            message.sender_session_id === childId && message.body.startsWith("[orc child-session"),
        );

    // First sight (e.g. after a restart): the running boundary was never seen,
    // so the request is reported without the reply text.
    recordNativeOutcome(row, {
      previous: "idle",
      status: "running",
      waiting: false,
      wasWaiting: false,
    });
    deliverRequest("private request one");
    recordNativeOutcome(row, {
      previous: "running",
      status: "idle",
      waiting: false,
      wasWaiting: false,
    });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.body).toContain("outcome=finished");
    expect(cards()[0]?.body).not.toContain("native reply text");

    // Once this process observes the boundary, the next finished turn attributes.
    recordNativeOutcome(row, {
      previous: "idle",
      status: "running",
      waiting: false,
      wasWaiting: false,
    });
    deliverRequest("request two");
    recordNativeOutcome(row, {
      previous: "running",
      status: "idle",
      waiting: false,
      wasWaiting: false,
    });
    expect(cards()).toHaveLength(2);
    expect(cards().filter((message) => message.body.includes("native reply text"))).toHaveLength(1);
  });

  test("native attribution covers input delivered before the running observation", async () => {
    const db = getSqlite();
    const insert = (id: string, runtime: string, spawnedFrom: string | null) =>
      db
        .query(
          `INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status, title, spawned_from_session_id)
           VALUES (?, '__live-sessions__', 'claude', 'direct', ?, 'idle', ?, ?)`,
        )
        .run(id, runtime, id, spawnedFrom);
    const parentId = "native-window-parent";
    const childId = "native-window-child";
    const childNative = "native-window-child-runtime";
    insert(parentId, "native-window-parent-runtime", null);
    insert(childId, childNative, parentId);
    const row = {
      id: childId,
      backend: "claude",
      runtime_session_id: childNative,
      title: "native child",
      spawned_from_session_id: parentId,
      notify: "all",
      summary: "native reply text",
    };
    const mails = new SessionMessageStore(db);
    const deliver = (body: string, sender: { kind: "human" | "session"; session_id?: string }) => {
      mails.create(
        { session_id: childId, body, mode: "queue" },
        sender.kind === "session"
          ? { kind: "session", session_id: sender.session_id, label: "parent session" }
          : { kind: "human", label: "human relay" },
      );
      mails.deliver(
        mails.claim("claude", childNative).map((entry) => entry.id),
        "hook",
      );
    };
    const cards = () =>
      mails
        .list(parentId)
        .filter(
          (message) =>
            message.sender_session_id === childId && message.body.startsWith("[orc child-session"),
        );

    // Observe the idle boundary, then a human relay wakes the turn. The watcher
    // only notices it running afterwards, so attributing from the observation
    // time would drop the human input from the window and leak the answer.
    recordNativeOutcome(row, {
      previous: "idle",
      status: "idle",
      waiting: false,
      wasWaiting: false,
    });
    deliver("private human answer", { kind: "human" });
    recordNativeOutcome(row, {
      previous: "idle",
      status: "running",
      waiting: false,
      wasWaiting: false,
    });
    deliver("parent request", { kind: "session", session_id: parentId });
    // Separate the idle boundary from the turn's deliveries so the next turn's
    // window starts after them (the real watcher observes seconds apart).
    await Bun.sleep(5);
    recordNativeOutcome(row, {
      previous: "running",
      status: "idle",
      waiting: false,
      wasWaiting: false,
    });
    // The human input delivered before the running observation makes it mixed.
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.body).not.toContain("native reply text");

    // A turn only the parent started shares its reply.
    recordNativeOutcome(row, {
      previous: "idle",
      status: "running",
      waiting: false,
      wasWaiting: false,
    });
    await Bun.sleep(5);
    deliver("parent request two", { kind: "session", session_id: parentId });
    recordNativeOutcome(row, {
      previous: "running",
      status: "idle",
      waiting: false,
      wasWaiting: false,
    });
    expect(cards()).toHaveLength(2);
    expect(cards().filter((message) => message.body.includes("native reply text"))).toHaveLength(1);
  });

  test("only the starter or an ancestor can change a child's report policy", async () => {
    const root = await startParent("authz root: dispatch", repo);
    const rootTurn = await turnFor("authz root: dispatch");
    const middle = await spawnChild(root.id, "authz middle: work");
    const middleTurn = await turnFor("authz middle: work");
    const child = await spawnChild(middle.session_id, "authz child: work");

    const patch = async (asId: string) =>
      (await req(app, "PATCH", `/sessions/live/${child.session_id}`, { notify: false }, as(asId)))
        .status;

    expect(await patch(child.session_id)).toBe(403);
    expect(await patch(middle.session_id)).toBe(200);
    // A grandparent is an ancestor too.
    expect(await patch(root.id)).toBe(200);
    expect(new ChatStore(getSqlite()).get(child.session_id)?.spawnedBy?.notify).toBe(false);

    const stranger = await startParent("authz stranger: dispatch", repo);
    const strangerTurn = await turnFor("authz stranger: dispatch");
    expect(await patch(stranger.id)).toBe(403);

    rootTurn.release();
    middleTurn.release();
    strangerTurn.release();
    for (const turn of turns) turn.release();
    await until(
      () => !chatControl().running(root.id) && !chatControl().running(stranger.id),
      "authz idle",
    );
  });

  test("a stopped human turn sends nothing when no request is open", async () => {
    const parent = await startParent("quiet parent: dispatch", repo);
    const parentTurn = await turnFor("quiet parent: dispatch");
    const child = await spawnChild(parent.id, "quiet child: audit");
    const spawnTurn = await turnFor("quiet child: audit");
    spawnTurn.release();
    await until(async () => (await status(child.session_id)).status === "idle", "child idle");

    await humanSend(child.session_id, "quiet child: AC9-private-plan");
    await turnFor("quiet child: AC9-private-plan");
    expect((await req(app, "POST", `/sessions/live/${child.session_id}/stop`)).status).toBe(200);
    await until(async () => (await status(child.session_id)).status === "stopped", "child stopped");

    await Bun.sleep(100);
    const sent = (await inbox(parent.id)).filter(
      (message) => message.sender_session_id === child.session_id,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("outcome=finished");

    parentTurn.release();
    for (const turn of turns) turn.release();
    await until(() => !chatControl().running(parent.id), "parent idle");
  });

  test("an idle parent wakes from the delivery loop without a user message", async () => {
    const parent = await startParent("wake parent: dispatch", repo);
    const parentTurn = await turnFor("wake parent: dispatch");
    const child = await spawnChild(parent.id, "wake child: audit");
    const childTurn = await turnFor("wake child: audit");
    parentTurn.release();
    await until(async () => (await status(parent.id)).status === "idle", "parent idle");

    const startedAt = Date.now();
    const before = turns.length;
    const stop = startSessionMessageDelivery();
    try {
      childTurn.release();
      let wake: Turn | undefined;
      while (!wake && Date.now() - startedAt < 15_000) {
        wake = turns
          .slice(before)
          .find((turn) =>
            turn.prompt.includes(`[orc child-session id=${child.session_id} outcome=finished]`),
          );
        if (!wake) await Bun.sleep(50);
      }
      if (!wake) throw new Error("Timed out waiting for the delivery loop to wake the parent");
      const latency = Date.now() - startedAt;
      expect(latency).toBeLessThan(60_000);
      console.log(`session wake latency: ${latency}ms`);
      wake.release();
    } finally {
      stop();
    }
    await until(() => !chatControl().running(parent.id), "parent settled");
    for (const turn of turns) turn.release();
  });

  function childNotes(parentId: string, childId: string): { body: string; state: string }[] {
    return new SessionMessageStore(getSqlite())
      .list(parentId)
      .filter(
        (message) =>
          message.sender_session_id === childId && message.body.startsWith("[orc child-session"),
      );
  }

  test("startup finds a held result and the delivery loop sends it", async () => {
    const parent = await startParent("held parent: dispatch", repo);
    const parentTurn = await turnFor("held parent: dispatch");
    const child = await spawnChild(parent.id, "held child: work", { notify: false });
    (await turnFor("held child: work")).release();
    await until(() => !chatControl().running(child.session_id), "child idle");
    const store = new ChatStore(getSqlite());
    const chat = store.get(child.session_id);
    if (!chat?.spawnedBy) throw new Error("child chat is missing");
    const requestIds = openRequests(
      new SessionMessageStore(getSqlite()),
      parent.id,
      child.session_id,
    );
    expect(requestIds).toHaveLength(1);
    store.save({
      ...chat,
      spawnedBy: { ...chat.spawnedBy, notify: true },
      heldResult: { eventId: "before-restart", requestIds, human: false },
    });
    expect(childNotes(parent.id, child.session_id)).toEqual([]);
    const stop = startSessionMessageDelivery();
    try {
      await until(() => childNotes(parent.id, child.session_id).length === 1, "held result sent");
    } finally {
      stop();
    }
    expect(store.get(child.session_id)?.heldResult).toBeUndefined();
    parentTurn.release();
  });

  test("a parent's request after an unfinished human turn does not share the reply", async () => {
    const parent = await startParent("private parent: dispatch", repo);
    const parentTurn = await turnFor("private parent: dispatch");
    const child = await spawnChild(parent.id, "private child: work");
    (await turnFor("private child: work")).release();
    await until(() => childNotes(parent.id, child.session_id).length === 1, "first result");

    await humanSend(child.session_id, "private child: AC9-FAIL human secret");
    (await turnFor("AC9-FAIL human secret")).release();
    await until(() => !chatControl().running(child.session_id), "human turn failed");
    const sent = childNotes(parent.id, child.session_id).length;
    const ask = async (body: string) => {
      const response = await req(
        app,
        "POST",
        "/session-messages",
        { session_id: child.session_id, body },
        as(parent.id),
      );
      expect(response.status).toBe(200);
      (
        await wakeUntil(() => turns.find((turn) => turn.prompt.includes(body)), `wake: ${body}`)
      ).release();
      await until(() => !chatControl().running(child.session_id), "answered");
    };
    await ask("continue please");
    const isPrivate = () =>
      new ChatStore(getSqlite()).get(child.session_id)?.turn?.continuesPrivate ?? false;
    expect(childNotes(parent.id, child.session_id)).toHaveLength(sent + 1);
    expect(isPrivate()).toBe(true);
    parentTurn.release();
  });

  test("a child that waits on a person or loses idle background work tells its parent", async () => {
    let answer = () => {};
    let exit: ((info: AgentUnexpectedExit) => void) | undefined;
    const parent = await startParent("waiting parent: dispatch", repo);
    const parentTurn = await turnFor("waiting parent: dispatch");
    registerBackend("claude", () => ({
      ...fakeBackend(),
      startSession: async (opts) => {
        const base = fakeSession(opts.cwd, `native-question-${crypto.randomUUID()}`);
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        return {
          ...base,
          reusable: true,
          onUnexpectedExit: (report) => {
            exit = report;
            return () => {};
          },
          async *events(): AsyncIterable<AgentEvent> {
            yield {
              type: "permission_request",
              data: { requestId: "approval-1", tool: "bash", command: "paint wall" },
            };
            yield {
              type: "question_request",
              data: {
                requestId: "question-1",
                questions: [
                  {
                    id: "color",
                    header: "Color",
                    question: "Which color?",
                    options: [{ label: "Blue", description: "Blue" }],
                  },
                ],
              },
            };
            await answered;
            yield { type: "text", data: "blue it is" };
            yield { type: "result", data: { runtimeSessionId: base.id } };
          },
        };
      },
    }));
    try {
      const child = await spawnChild(parent.id, "waiting child: paint");
      const notes = () => childNotes(parent.id, child.session_id).map((note) => note.body);
      await until(() => notes().length === 2, "approval and question reported");
      expect(notes().join()).toContain("outcome=approval");
      expect(notes().join()).toContain("outcome=question");
      expect(notes().join()).not.toMatch(/Which color|paint wall/);
      answer();
      await until(() => notes().some((body) => body.includes("outcome=finished")), "finished");
      await until(() => !chatControl().running(child.session_id), "child idle");
      const mails = new SessionMessageStore(getSqlite());
      const followUp = mails.create(
        { session_id: child.session_id, body: "one more thing" },
        mails.resolveSender(parent.id),
      );
      mails.claimTarget(child.session_id);
      mails.deliver([followUp.id], "chat");
      exit?.({
        code: null,
        signal: "SIGKILL",
        stderr: "killed",
        lostBackgroundWork: [{ kind: "shell", id: "build", label: "build" }],
      });
      expect(notes().filter((body) => body.includes("outcome=interrupted"))).toHaveLength(1);
    } finally {
      answer();
      registerBackend("claude", fakeBackend);
      parentTurn.release();
    }
  });
});
