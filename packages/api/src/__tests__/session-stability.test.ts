import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  type AgentUnexpectedExit,
  chatBackendFor,
  createBackend,
  NativeSessionUnavailableError,
  registerBackend,
} from "@orcai/agent-runtime";
import { startBackgroundJob } from "@orcai/core/background-jobs";
import { ChatThreadSchema } from "@orcai/core/chat";
import type { SessionStatus } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { reconcileChatTurnLeases } from "../chat-recovery.js";
import { chatStatus, drainChatTurns, setChatTurnLimits, stopChat } from "../routes/chat.js";
import type { createApp } from "../server.js";
import { chatHistory } from "../sessions/chat-history.js";
import * as supervisor from "../sessions/supervisor.js";
import { parseTranscriptContent, readTranscriptBytes } from "../sessions/transcript.js";
import { chatControl } from "../sessions/turns.js";
import { req as appReq, setupTestApp, teardownTestApp } from "./helpers.js";

let tempDir: string;
let workDir: string;
let app: ReturnType<typeof createApp>;
let originalClaude: AgentBackend;
let originalOrcHome: string | undefined;

async function req(method: string, path: string, body?: unknown) {
  return appReq(app, method, path, body);
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

beforeAll(() => {
  originalClaude = createBackend("claude");
  tempDir = mkdtempSync(join(tmpdir(), "orc-stability-api-"));
  workDir = join(tempDir, "repo");
  mkdirSync(workDir, { recursive: true });
  originalOrcHome = process.env.ORC_HOME;
  process.env.ORC_HOME = join(tempDir, "home");
  mkdirSync(process.env.ORC_HOME, { recursive: true });
  app = setupTestApp();
});

afterEach(async () => {
  await drainChatTurns();
});

afterAll(() => {
  teardownTestApp();
  if (originalOrcHome === undefined) delete process.env.ORC_HOME;
  else process.env.ORC_HOME = originalOrcHome;
  rmSync(tempDir, { recursive: true, force: true });
});

async function parseSseThreadId(response: Response): Promise<string> {
  const text = await response.text();
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const parsed = JSON.parse(line.slice(5).trim()) as {
        type?: string;
        thread?: { id?: string };
      };
      if (parsed.type === "thread" && parsed.thread?.id) return parsed.thread.id;
    } catch {}
  }
  throw new Error(`No thread event in SSE stream:\n${text}`);
}

describe("session stability (#565, #566, #567)", () => {
  test("#565: observed runtimeModel propagates to thread, list, status, and transcript history preserves per-turn model", async () => {
    const backend: AgentBackend = {
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => ({
        id: "s-model",
        alive: () => true,
        send: async () => {},
        respondPermission: () => {},
        close: async () => {},
        async *events(): AsyncIterable<AgentEvent> {
          yield { type: "model", data: "qwen4-max" };
          yield { type: "text", data: "Serving from custom model." };
          yield {
            type: "result",
            data: { runtimeSessionId: "rt-qwen-1", model: "qwen4-max", durationMs: 25 },
          };
        },
      }),
      resumeSession: async () => {
        throw new Error("unexpected resume");
      },
    };
    registerBackend("claude", () => backend);
    try {
      const sendRes = await req("POST", "/chat/stream", {
        agent: "claude",
        model: "",
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "Which model are you?" }],
      });
      expect(sendRes.status).toBe(200);
      const threadId = await parseSseThreadId(sendRes);

      const saved = await waitFor(() => {
        const current = new ChatStore(getSqlite()).get(threadId);
        return current?.runtimeModel ? current : null;
      });
      expect(saved.runtimeModel).toBe("qwen4-max");
      const lastAssistant = [...saved.messages].reverse().find((m) => m.role === "assistant");
      expect(lastAssistant?.model).toBe("qwen4-max");

      const listRes = await req("GET", "/chat/threads");
      const listed = (await listRes.json()) as {
        threads: { id: string; runtimeModel?: string | null }[];
      };
      expect(listed.threads.find((t) => t.id === threadId)?.runtimeModel).toBe("qwen4-max");

      const st = chatStatus(threadId);
      expect(st.runtime_model).toBe("qwen4-max");

      const jsonl = [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-26T10:00:00Z",
          message: { role: "user", content: "hello" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-26T10:00:01Z",
          message: {
            id: "msg-1",
            model: "qwen4-max",
            role: "assistant",
            content: [{ type: "text", text: "hi from qwen" }],
          },
        }),
      ].join("\n");
      const turns = await parseTranscriptContent(jsonl, "claude", "cache-qwen", "v1");
      const history = chatHistory(turns, "claude", "opus");
      const answer = history.find((m) => m.role === "assistant");
      expect(answer?.model).toBe("qwen4-max");
      expect(answer?.turn).toMatchObject({ durationMs: 1_000, outcome: "completed" });
    } finally {
      registerBackend("claude", () => originalClaude);
    }
  });

  test("#567: background_task defers idle watchdog, exposes background_tasks on status, and retries an unavailable resumed session", async () => {
    const restoreLimits = setChatTurnLimits({ idleMs: 120, recheckMs: 40 });
    const gate: { releaseBg: (() => void) | null } = { releaseBg: null };
    const bgGate = new Promise<void>((resolve) => {
      gate.releaseBg = resolve;
    });
    let startCalls = 0;
    let resumeCalls = 0;

    const backend: AgentBackend = {
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => {
        startCalls++;
        const call = startCalls;
        return {
          id: `s-bg-${call}`,
          alive: () => true,
          send: async () => {},
          respondPermission: () => {},
          close: async () => {},
          async *events(): AsyncIterable<AgentEvent> {
            if (call === 1) {
              yield {
                type: "background_task",
                data: {
                  id: "bg-ci",
                  kind: "shell",
                  description: "bun run ci:pr",
                  command: "bun run ci:pr",
                  startedAt: Date.now(),
                  status: "running",
                },
              };
              await bgGate;
              yield {
                type: "background_task",
                data: {
                  id: "bg-ci",
                  kind: "shell",
                  description: "bun run ci:pr",
                  command: "bun run ci:pr",
                  startedAt: Date.now() - 250,
                  finishedAt: Date.now(),
                  status: "completed",
                },
              };
              yield { type: "text", data: "Validation gate succeeded." };
              yield {
                type: "result",
                data: { runtimeSessionId: "rt-bg-1", durationMs: 260 },
              };
            } else {
              yield { type: "text", data: "Recovered answer after empty resume." };
              yield {
                type: "result",
                data: { runtimeSessionId: "rt-bg-recovered", durationMs: 30 },
              };
            }
          },
        };
      },
      resumeSession: async () => {
        resumeCalls++;
        return {
          id: "s-empty-resume",
          alive: () => true,
          send: async () => {},
          respondPermission: () => {},
          close: async () => {},
          async *events(): AsyncIterable<AgentEvent> {
            yield {
              type: "error",
              data: "Claude could not find the saved session.",
              nativeSessionUnavailable: true,
            };
          },
        };
      },
    };

    registerBackend("claude", () => backend);
    try {
      const turn1Promise = req("POST", "/chat/stream", {
        agent: "claude",
        model: "",
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "Run gate" }],
      });

      const found = await waitFor(() => {
        const list = new ChatStore(getSqlite()).list();
        for (const row of list) {
          try {
            const st = chatStatus(row.id);
            if (st.background_tasks?.some((t) => t.id === "bg-ci" && t.status === "running"))
              return { id: row.id, status: st };
          } catch {}
        }
        return null;
      });
      const threadId = found.id;
      expect(found.status.status).toBe("running");
      expect(found.status.background_tasks?.[0]?.description).toBe("bun run ci:pr");

      const midTurnRow = new ChatStore(getSqlite()).get(threadId);
      expect(midTurnRow?.turn?.backgroundTasks).toEqual([
        { kind: "shell", id: "bg-ci", label: "bun run ci:pr" },
      ]);

      // Wait longer than idleMs (120ms) while background task is running — watchdog must NOT kill it!
      await Bun.sleep(220);
      expect(chatStatus(threadId).status).toBe("running");

      gate.releaseBg?.();
      const res1 = await turn1Promise;
      expect(res1.status).toBe(200);
      await res1.text();

      const after1 = await waitFor(() => {
        const st = chatStatus(threadId);
        return st.status === "idle" ? st : null;
      });
      expect(after1.last_message).toContain("Validation gate succeeded.");

      const res2 = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "Follow up" }],
      });
      expect(res2.status).toBe(200);
      await res2.text();

      const after2 = await waitFor(() => {
        const st = chatStatus(threadId);
        return st.status === "idle" && st.last_message?.includes("Recovered answer") ? st : null;
      });
      expect(resumeCalls).toBe(1);
      expect(startCalls).toBe(2);
      expect(after2.last_message).toBe("Recovered answer after empty resume.");
    } finally {
      restoreLimits();
      registerBackend("claude", () => originalClaude);
    }
  });

  test("large transcript reads remain complete without retaining the parsed graph", async () => {
    const line = JSON.stringify({ type: "user", message: { content: "x".repeat(16000) } });
    const input = Array(150).fill(line).join("\n");
    const read = () => parseTranscriptContent(input, "claude", "large-fixture", "v1");
    const first = await read();
    expect(first).toHaveLength(150);
    const second = await read();
    expect(second).not.toBe(first);
    expect(second[149]).toEqual(first[149]);

    const bytes = new TextEncoder().encode(input);
    const page = (offset: number) =>
      readTranscriptBytes(bytes, "claude", "large-pages", { offset, limit: 80 });
    const start = await page(0);
    const end = await page(70);
    expect(end.turns[0]).toBe(start.turns[70]);
    expect((await page(70)).turns[0]).not.toBe(start.turns[70]);
  });

  test("a third parked Claude session closes the oldest stoppable runtime and resumes on demand", async () => {
    const closed: string[] = [];
    const resumed: string[] = [];
    let count = 0;
    const backend: AgentBackend = {
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async (opts) => {
        const id = opts.runtimeSessionId ?? `pool-${++count}`;
        let alive = true;
        return {
          id,
          reusable: true,
          alive: () => alive,
          canStopRuntime: () => id !== "pool-1",
          send: async () => {},
          respondPermission: () => {},
          close: async () => {
            alive = false;
            closed.push(id);
          },
          async *events(): AsyncIterable<AgentEvent> {
            yield { type: "text", data: "ok" };
            yield { type: "result", data: { runtimeSessionId: id, durationMs: 1 } };
          },
        };
      },
      resumeSession: async (id, opts) => {
        resumed.push(id);
        return backend.startSession({ ...opts, runtimeSessionId: id });
      },
    };
    registerBackend("claude", () => backend);
    try {
      const run = async (threadId?: string) =>
        parseSseThreadId(
          await req("POST", "/chat/stream", {
            ...(threadId
              ? { threadId }
              : { agent: "claude", model: "", workspace: { cwd: workDir } }),
            messages: [{ role: "user", content: "hello" }],
          }),
        );
      await run();
      const second = await run();
      expect(closed).toEqual([]);
      await run();
      expect(closed).toEqual(["pool-2"]);
      await run(second);
      expect(resumed).toContain("pool-2");
      expect(closed).not.toContain("pool-1");
    } finally {
      registerBackend("claude", () => originalClaude);
    }
  });

  test("a background completion takes a new lease without sending a synthetic user message", async () => {
    const hooks: { wake?: (event: "tasks" | "turn") => void } = {};
    let running = true;
    const task = {
      id: "shell",
      kind: "shell",
      description: "sleep",
      startedAt: Date.now(),
      status: "running",
    } as const;
    const prompts: string[] = [];
    const session: AgentSession = {
      id: "resident-shell",
      reusable: true,
      alive: () => true,
      getRuntimeSessionId: () => "native-shell",
      runningBackgroundTasks: () => (running ? [task] : []),
      onResidentEvent(listener) {
        hooks.wake = listener;
        return () => {
          delete hooks.wake;
        };
      },
      async send(prompt) {
        prompts.push(prompt);
      },
      respondPermission: () => {},
      async close() {},
      async *events(): AsyncIterable<AgentEvent> {
        if (prompts.length === 1 && !started) {
          started = true;
          yield { type: "background_task", data: task };
          yield { type: "text", data: "started" };
        } else if (prompts.length === 3) {
          yield { type: "background_task", data: task };
        } else yield { type: "text", data: prompts.length === 1 ? "finished" : "next" };
        yield { type: "result", data: { runtimeSessionId: "native-shell", durationMs: 10 } };
      },
    };
    let started = false;
    registerBackend("claude", () => ({
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => session,
      resumeSession: async () => {
        throw new Error("should stay resident");
      },
    }));
    try {
      const response = await req("POST", "/chat/stream", {
        agent: "claude",
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "start" }],
      });
      const threadId = await parseSseThreadId(response);
      const store = new ChatStore(getSqlite());
      const first = store.get(threadId);
      expect(first?.messages.at(-1)).toMatchObject({
        content: "started",
        turn: { outcome: "completed" },
      });
      expect(first?.turn?.status).toBe("completed");
      expect(first?.turn?.backgroundTasks?.[0]?.id).toBe("shell");
      expect(chatStatus(threadId).background_tasks?.[0]?.status).toBe("running");
      const inventory = async () => (await req("GET", `/chat/threads/${threadId}/session`)).json();
      expect(await inventory()).toMatchObject({ backgroundTasks: [{ id: "shell" }] });
      running = false;
      hooks.wake?.("tasks");
      expect(store.get(threadId)?.turn?.backgroundTasks).toBeUndefined();
      expect(await inventory()).toMatchObject({ backgroundTasks: [] });
      hooks.wake?.("turn");
      const completed = await waitFor(() => {
        const thread = store.get(threadId);
        return thread?.turn?.origin === "system" && thread.turn.status === "completed"
          ? thread
          : null;
      });
      expect(completed.messages.map((m) => m.content)).toEqual(["start", "started", "finished"]);
      const snapshot = await req("GET", `/chat/threads/${threadId}/session`);
      expect(await snapshot.json()).toMatchObject({
        backgroundRunId: completed.turn?.runId,
        running: false,
      });
      expect(prompts).toHaveLength(1);
      const next = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "continue" }],
      });
      expect(await next.text()).toContain('"type":"done"');
      expect(store.get(threadId)?.messages.at(-1)?.content).toBe("next");
      expect(prompts).toHaveLength(2);
      running = true;
      hooks.wake?.("tasks");
      const blank = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "still there?" }],
      });
      expect(await blank.text()).toContain("empty response");
      expect(prompts).toHaveLength(3);
      expect(await inventory()).toMatchObject({ backgroundTasks: [{ id: "shell" }] });
      expect(stopChat(threadId, false, null)).toEqual([threadId]);
      expect(store.get(threadId)?.turn?.backgroundTasks).toBeUndefined();
    } finally {
      registerBackend("claude", () => originalClaude);
    }
  });

  for (const [name, configure, reviews, status] of [
    ["reviewed once background work reports back", {}, 1, "accept"],
    ["left alone when goals are turned off meanwhile", { supervisor: false }, 0, "paused"],
  ] as const) {
    test(`a goal is ${name}`, async () => {
      const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
      const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
        record: { decision: "accept" },
      });
      const hooks: { wake?: (event: "tasks" | "turn") => void } = {};
      let running = true;
      const task = {
        id: "build",
        kind: "shell",
        description: "long build",
        startedAt: Date.now(),
        status: "running",
      } as const;
      let turns = 0;
      const session: AgentSession = {
        id: "resident-goal",
        reusable: true,
        alive: () => true,
        getRuntimeSessionId: () => "native-goal",
        runningBackgroundTasks: () => (running ? [task] : []),
        onResidentEvent(listener) {
          hooks.wake = listener;
          return () => {
            delete hooks.wake;
          };
        },
        send: async () => {},
        respondPermission: () => {},
        close: async () => {},
        async *events(): AsyncIterable<AgentEvent> {
          yield { type: "text", data: ++turns === 1 ? "Build started." : "Build passed." };
          yield { type: "result", data: { runtimeSessionId: "native-goal", durationMs: 10 } };
        },
      };
      registerBackend("claude", () => ({
        name: "claude",
        preflight: async () => ({ ok: true }),
        stop: async () => {},
        startSession: async () => session,
        resumeSession: async () => session,
      }));
      try {
        const threadId = await parseSseThreadId(
          await req("POST", "/chat/stream", {
            agent: "claude",
            workspace: { cwd: workDir },
            messages: [{ role: "user", content: "/goal Run the long build and report it." }],
          }),
        );
        const store = new ChatStore(getSqlite());
        expect(review).not.toHaveBeenCalled();
        expect(store.get(threadId)?.supervision?.status).toBe("waiting");
        if ("supervisor" in configure) {
          const thread = store.get(threadId);
          if (!thread) throw new Error("No thread");
          thread.config.supervisor = false;
          if (thread.supervision) thread.supervision.status = "paused";
          store.save(thread);
        }
        running = false;
        hooks.wake?.("tasks");
        hooks.wake?.("turn");
        const completed = await waitFor(() => {
          const thread = store.get(threadId);
          return thread?.turn?.origin === "system" && thread.turn.status === "completed"
            ? thread
            : null;
        });
        expect(completed.messages.at(-1)?.content).toBe("Build passed.");
        expect(completed.messages.filter((m) => m.role === "user")).toHaveLength(1);
        expect(review).toHaveBeenCalledTimes(reviews);
        expect(completed.supervision?.status).toBe(status);
      } finally {
        registerBackend("claude", () => originalClaude);
        prepare.mockRestore();
        review.mockRestore();
      }
    });
  }

  test("a goal waits for a child session and is reviewed after its report", async () => {
    const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
    const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
      record: { decision: "accept" },
    });
    let turns = 0;
    const session: AgentSession = {
      id: "goal-parent",
      alive: () => true,
      getRuntimeSessionId: () => "native-goal-parent",
      send: async () => {},
      respondPermission: () => {},
      close: async () => {},
      async *events(): AsyncIterable<AgentEvent> {
        yield { type: "text", data: ++turns === 1 ? "Child started." : "Child result merged." };
        yield { type: "result", data: { runtimeSessionId: "native-goal-parent", durationMs: 10 } };
      },
    };
    registerBackend("claude", () => ({
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => session,
      resumeSession: async () => session,
    }));
    getSqlite()
      .query(
        `INSERT INTO gateway_sessions (id, chat_id, backend, mode, status, role, parent_session_id, runtime_session_id, created_at, updated_at)
         VALUES ('goal-child', '__live-sessions__', 'claude', 'agent:claude', 'running', 'worker', 'native-goal-parent', 'native-goal-child', unixepoch(), unixepoch())`,
      )
      .run();
    try {
      const threadId = await parseSseThreadId(
        await req("POST", "/chat/stream", {
          agent: "claude",
          workspace: { cwd: workDir },
          messages: [{ role: "user", content: "/goal Delegate the audit and merge its result." }],
        }),
      );
      const store = new ChatStore(getSqlite());
      expect(review).not.toHaveBeenCalled();
      expect(store.get(threadId)?.supervision?.status).toBe("waiting");
      getSqlite()
        .query("UPDATE gateway_sessions SET status = 'idle' WHERE id = 'goal-child'")
        .run();
      await chatControl().turn({ threadId }, "Audit finished.", {
        origin: "system",
        deliveries: [
          { id: "report", kind: "child_outcome", title: "Audit", summary: "Audit finished." },
        ],
      });
      expect(review).toHaveBeenCalledTimes(1);
      expect(store.get(threadId)?.supervision?.status).toBe("accept");
    } finally {
      registerBackend("claude", () => originalClaude);
      prepare.mockRestore();
      review.mockRestore();
    }
  });

  test("#566: resident session pools across turns, handles unexpected idle exit -> interrupted + recovery note, and lease reconcile preserves lostBackgroundWork", async () => {
    let startCount = 0;
    const promptsReceived: string[] = [];
    const hooks: { exitTrigger: ((info: AgentUnexpectedExit) => void) | null } = {
      exitTrigger: null,
    };
    let alive = true;

    const backend: AgentBackend = {
      name: "claude",
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async (opts) => {
        startCount++;
        const sid = opts.runtimeSessionId ?? `rt-res-${startCount}`;
        alive = true;
        let lastPrompt = "";
        const session: AgentSession = {
          id: `res-${startCount}`,
          reusable: true,
          alive: () => alive,
          canStopRuntime: () => true,
          onUnexpectedExit: (cb) => {
            hooks.exitTrigger = cb;
            return () => {
              if (hooks.exitTrigger === cb) hooks.exitTrigger = null;
            };
          },
          send: async (prompt) => {
            lastPrompt = prompt;
            promptsReceived.push(prompt);
          },
          respondPermission: () => {},
          close: async () => {
            alive = false;
          },
          async *events(): AsyncIterable<AgentEvent> {
            yield { type: "text", data: `ack:${lastPrompt.slice(-10)}` };
            yield {
              type: "result",
              data: { runtimeSessionId: sid, durationMs: 10 },
            };
          },
        };
        return session;
      },
      resumeSession: async (runtimeSessionId, opts) => {
        return backend.startSession({ ...opts, runtimeSessionId });
      },
    };

    registerBackend("claude", () => backend);
    try {
      const r1 = await req("POST", "/chat/stream", {
        agent: "claude",
        model: "",
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "turn-one" }],
      });
      const threadId = await parseSseThreadId(r1);
      await waitFor(() => (chatStatus(threadId).status === "idle" ? true : null));

      const r2 = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "turn-two" }],
      });
      await r2.text();
      await waitFor(() => (chatStatus(threadId).status === "idle" ? true : null));

      // Resident session reused across turns: only 1 startSession call!
      expect(startCount).toBe(1);

      // Simulate unexpected provider crash while parked idle with lost background work
      alive = false;
      hooks.exitTrigger?.({
        code: null,
        signal: "SIGKILL",
        stderr: "killed",
        lostBackgroundWork: [{ kind: "shell", id: "bg-1", label: "bun run ci:pr" }],
      });

      const interrupted: SessionStatus = chatStatus(threadId);
      expect(interrupted.status).toBe("interrupted");
      expect(interrupted.interruption_reason).toContain("bun run ci:pr");

      // Next turn injects <orc-recovery> note and clears lostBackgroundWork
      const r3 = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "turn-three" }],
      });
      await r3.text();
      await waitFor(() => (chatStatus(threadId).status === "idle" ? true : null));

      expect(promptsReceived[2]).toContain("<orc-recovery>");
      expect(promptsReceived[2]).toContain("bun run ci:pr");
      expect(new ChatStore(getSqlite()).get(threadId)?.lostBackgroundWork).toBeUndefined();

      // Reconcile stale running lease with active backgroundTasks on daemon boot
      const crashStore = new ChatStore(getSqlite());
      const crashThread = ChatThreadSchema.parse({
        id: crypto.randomUUID(),
        title: "Crash Boot Test",
        config: { agent: "claude", model: "" },
        cwd: workDir,
        host: null,
        runtimeId: "rt-boot-1",
        backend: "claude",
        sourceId: null,
        messages: [],
        turn: {
          runId: crypto.randomUUID(),
          startedAt: Date.now() - 5000,
          status: "running",
          pid: 999_999_999,
          backgroundTasks: [{ kind: "shell", id: "bg-boot", label: "bun run ci:full" }],
        },
        updatedAt: Date.now(),
      });
      crashStore.save(crashThread);

      const reconciled = await reconcileChatTurnLeases({ db: getSqlite() });
      expect(reconciled.interrupted).toBe(1);
      const afterBoot = chatStatus(crashThread.id);
      expect(afterBoot.status).toBe("interrupted");
      expect(afterBoot.interruption_reason).toContain("bun run ci:full");
      expect(crashStore.get(crashThread.id)?.lostBackgroundWork?.cause).toBe("server_restart");
    } finally {
      registerBackend("claude", () => originalClaude);
    }
  });

  test("#566: /api/background-jobs rejects new launches but inspects, logs, and stops legacy shell jobs", async () => {
    const command =
      process.platform === "win32"
        ? 'echo "detached-ok" & ping -n 21 127.0.0.1 >nul'
        : 'echo "detached-ok"; sleep 20';
    expect((await req("POST", "/background-jobs", { command, cwd: workDir })).status).toBe(404);
    const created = startBackgroundJob({ command, cwd: workDir, label: "legacy job" });
    expect(created.status).toBe("running");

    try {
      const withLog = await waitFor(async () => {
        const res = await req("GET", `/background-jobs/${created.id}?logs=true`);
        const body = (await res.json()) as { log_tail?: string };
        return body.log_tail?.includes("detached-ok") ? body : null;
      });
      expect(withLog.log_tail).toContain("detached-ok");

      const listRes = await req("GET", "/background-jobs");
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { jobs: { id: string }[] };
      expect(listed.jobs.some((j) => j.id === created.id)).toBe(true);

      const stopRes = await req("POST", `/background-jobs/${created.id}/stop`);
      expect(stopRes.status).toBe(200);
      const stopped = (await stopRes.json()) as { status: string };
      expect(stopped.status).toBe("stopped");
    } finally {
      await req("POST", `/background-jobs/${created.id}/stop`).catch(() => undefined);
    }
  });
});

test.each(["claude", "codex", "opencode", "cursor"] as const)(
  "an empty %s result is a visible durable failure",
  async (agent) => {
    const backend = chatBackendFor(agent);
    const original = createBackend(backend);
    registerBackend(backend, () => ({
      name: backend,
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => ({
        id: "blank",
        alive: () => true,
        send: async () => {},
        respondPermission: () => {},
        close: async () => {},
        async *events(): AsyncIterable<AgentEvent> {
          yield { type: "thinking", data: "working" };
          yield { type: "result", data: { runtimeSessionId: "native-blank", durationMs: 10 } };
        },
      }),
      resumeSession: async () => {
        throw new Error("unexpected resume");
      },
    }));
    try {
      const response = await req("POST", "/chat/stream", {
        agent,
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "hello" }],
      });
      expect(await response.clone().text()).toContain("empty response");
      const id = await parseSseThreadId(response);
      const thread = new ChatStore(getSqlite()).get(id);
      expect(thread?.turn?.status).toBe("failed");
      expect(thread?.messages.at(-1)?.turn?.error).toContain("empty response");
      expect(thread?.runtimeId).toBe("native-blank");
    } finally {
      registerBackend(backend, () => original);
    }
  },
);

test.each(
  (["claude", "codex", "opencode", "cursor"] as const).flatMap((agent) =>
    (["event", "send", "empty"] as const).map((mode) => [agent, mode] as const),
  ),
)(
  "a resumed %s turn hands off to a fresh session only on a definite unavailable signal (%s)",
  async (agent, mode) => {
    const backend = chatBackendFor(agent);
    let startCalls = 0;
    const sent: string[] = [];
    const session = (id: string, events: () => AsyncIterable<AgentEvent>, send?: () => void) => ({
      id,
      alive: () => true,
      send: async (prompt: string) => {
        sent.push(prompt);
        send?.();
      },
      respondPermission: () => {},
      close: async () => {},
      events,
    });
    const original = createBackend(backend);
    registerBackend(backend, () => ({
      name: backend,
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async () => {
        const call = ++startCalls;
        return session(`fresh-${call}`, async function* () {
          yield { type: "text", data: call === 1 ? "first answer" : "recovered answer" };
          yield { type: "result", data: { runtimeSessionId: `rt-handoff-${call}`, durationMs: 5 } };
        });
      },
      resumeSession: async () =>
        session(
          "resumed",
          async function* () {
            if (mode === "event")
              yield {
                type: "error",
                data: "Claude could not find the saved session.",
                nativeSessionUnavailable: true,
              };
            else
              yield { type: "result", data: { runtimeSessionId: "rt-handoff-1", durationMs: 5 } };
          },
          mode === "send"
            ? () => {
                throw new NativeSessionUnavailableError("Codex could not find the saved thread.");
              }
            : undefined,
        ),
    }));
    try {
      const first = await req("POST", "/chat/stream", {
        agent,
        workspace: { cwd: workDir },
        messages: [{ role: "user", content: "start" }],
      });
      const threadId = await parseSseThreadId(first);
      const second = await req("POST", "/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "follow up" }],
      });
      await second.text();
      const thread = new ChatStore(getSqlite()).get(threadId);
      if (mode === "empty") {
        expect(startCalls).toBe(1);
        expect(thread?.runtimeId).toBe("rt-handoff-1");
        expect(thread?.recovery).toBeUndefined();
        expect(thread?.messages.at(-1)?.turn?.error).toContain("empty response");
      } else {
        expect(startCalls).toBe(2);
        expect(thread?.runtimeId).toBe("rt-handoff-2");
        expect(thread?.recovery?.mode).toBe("transcript_handoff");
        expect(thread?.messages.at(-1)?.content).toBe("recovered answer");
        expect(sent.at(-1)).toStartWith("[ORC recovery]");
      }
    } finally {
      registerBackend(backend, () => original);
    }
  },
);
