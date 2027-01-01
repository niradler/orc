import { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentGoalUpdate,
  type AgentSession,
  createBackend,
  registerBackend,
  type SessionOpts,
  SteerNotConsumedError,
} from "@orcai/agent-runtime";
import {
  CHAT_QUESTION_DISMISS_ANSWER,
  type ChatEvent,
  ChatHistoryPageSchema,
  type ChatMessage,
  ChatSettingsSchema,
  type ChatThread,
  ChatThreadSchema,
  chatSystemPrompt,
} from "@orcai/core/chat";
import { globalConfigPath, loadConfig, resetConfig, updateGlobalConfig } from "@orcai/core/config";
import { userHome } from "@orcai/core/home";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { RuleStore } from "@orcai/db/rules";
import { bridge_chats, gateway_sessions } from "@orcai/db/schema";
import { eq } from "drizzle-orm";
import { reconcileChatTurnLeases } from "../chat-recovery";
import { listTurnJournals, readTurnJournal, TurnJournal } from "../chat-turn-journal";
import { drainChatTurns, recoverInterruptedOutput, setChatTurnLimits } from "../routes/chat";
import type { createApp } from "../server";
import { LIVE_CHAT_ID } from "../session-watcher";
import * as supervisor from "../sessions/supervisor";
import { activeTurns, runChatTurn, turnKey } from "../sessions/turns";
import { setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
let original: AgentBackend;
let suggestTitle: AgentBackend["suggestTitle"];
const CODEX_CAPABILITIES = createBackend("codex-cli").capabilities;
const calls: { id: string | null; opts: SessionOpts; prompt?: string }[] = [];
const home = mkdtempSync(join(tmpdir(), "orc-chat-runtime-"));
const oldHome = process.env.HOME;
const oldProfile = process.env.USERPROFILE;
const oldMock = process.env.ORC_E2E_CHAT_MOCK;
let failResume = false;
let waitPermission = false;
let burst: { chunks: number; sent: () => void } | undefined;
let waitQuestion = false;
let hangTurn: "silent" | "tool" | "subagent" | undefined;
let secretQuestion = false;
let manyOptions = false;
const nativeSteers: string[] = [];
let steeringFailure = false;
let steeringDelay = 0;
const steerDelayByPrompt = new Map<string, number>();
let steerRefused = false;
let steerAfterClose = false;
let answerAfterClose = false;
let closeGate: (() => void) | undefined;
let completeHungTool = false;
let agentPids: number[] = [];
let parallelRequests = false;
let slowClose = false;
let questionAnswers: Record<string, string[]> | undefined;
let failBeforeResult = false;
let identityWithoutResult = false;
let identitylessResult = false;
let systemSlotInstructions = false;
let failedTurn = false;
let bigToolResults = 0;
let resultIdentity: string | undefined;
let resultDurationMs: number | undefined;
let narrateBeforeTool = false;
let nativeBreak = "";
let reportedModel: string | undefined;
let planUpdate: { status: "pending" | "in_progress" | "completed" | "failed"; content: string }[] =
  [];
let noResumable = false;
let closed = 0;
let interrupted = 0;
let interruptible = false;
let interruptCapability = true;
let nativeGoal: AgentGoalUpdate | undefined;
const goalCalls: (string | null)[] = [];
let decision: string | undefined;
let decisionFeedback: string | undefined;
let requestAllowSession: boolean | undefined;
let liveMode: string | undefined;
const AUTH = { Authorization: "Bearer test-secret", "Content-Type": "application/json" };
function session(call: (typeof calls)[number]): AgentSession {
  let resolve: (() => void) | undefined;
  const permission = new Promise<void>((done) => {
    resolve = done;
  });
  let resolveQuestion: (() => void) | undefined;
  const questionPermission = new Promise<void>((done) => {
    resolveQuestion = done;
  });
  let resolveSteerSeen: (() => void) | undefined;
  const steerSeen = new Promise<void>((done) => {
    resolveSteerSeen = done;
  });
  const s: AgentSession = {
    id: "fixture",
    // The fixture rides the prompt unless a test exercises a system-slot agent.
    ...(systemSlotInstructions ? {} : { systemPromptOnce: true }),
    capabilities:
      !interruptCapability && CODEX_CAPABILITIES
        ? { ...CODEX_CAPABILITIES, interrupt: false }
        : CODEX_CAPABILITIES,
    steer: async (prompt) => {
      nativeSteers.push(prompt);
      resolveSteerSeen?.();
      const delay = steerDelayByPrompt.get(prompt) ?? steeringDelay;
      if (delay) await Bun.sleep(delay);
      if (steerRefused) throw new SteerNotConsumedError();
      if (steeringFailure) throw new Error("fixture uncertain delivery");
      // A late acknowledgement: the turn may already have ended when this resolves.
      if (steerAfterClose) await new Promise<void>((done) => (closeGate = done));
      call.prompt = prompt;
    },
    getRuntimeSessionId: () =>
      waitPermission || noResumable
        ? "early-native-fixture"
        : identityWithoutResult
          ? "pinned-native-fixture"
          : undefined,
    send: async (prompt) => {
      call.prompt = prompt;
    },
    respondPermission: (_id, value, feedback) => {
      decision = value;
      decisionFeedback = feedback;
      resolve?.();
    },
    setPermissionMode: (mode) => {
      liveMode = mode;
      if (mode === "bypassPermissions") {
        decision = "approved";
        resolve?.();
      }
    },
    respondQuestion: async (_id, answers) => {
      questionAnswers = answers;
      if (answerAfterClose) await new Promise<void>((done) => (closeGate = done));
      resolve?.();
      resolveQuestion?.();
    },
    alive: () => true,
    processIds: () => agentPids,
    close: async () => {
      closed++;
      // Hold the finalizer open so a steer can land in the turn-end window.
      if (slowClose) await Bun.sleep(150);
      resolve?.();
      resolveQuestion?.();
      closeGate?.();
    },
    async *events(): AsyncIterable<AgentEvent> {
      if (hangTurn === "silent") {
        await permission;
        return;
      }
      if (hangTurn === "subagent") {
        yield { type: "tool_use", data: { id: "agent-1", name: "Agent", input: "{}" } };
        yield {
          type: "tool_result",
          data: { toolUseId: "agent-1", content: "launched", isError: false },
        };
        yield {
          type: "subagent",
          data: { id: "task-1", title: "Long review", status: "running", activity: [] },
        };
        await permission;
        return;
      }
      if (hangTurn === "tool") {
        if (reportedModel) yield { type: "model", data: reportedModel };
        yield { type: "thinking", data: "Visible provider reasoning summary" };
        if (narrateBeforeTool) yield { type: "text", data: "First I will inspect the workspace." };
        yield {
          type: "tool_use",
          data: { id: "tool-hang", name: "shell", input: '{"command":"ci"}' },
        };
        if (completeHungTool) {
          // The tool finishes while the turn is live: a Stop would drain the
          // remaining events without emitting them.
          await steerSeen;
          // ACP/ACPX re-announce the same tool id when its input changes.
          yield {
            type: "tool_use",
            data: { id: "tool-hang", name: "shell", input: '{"command":"ci --fix"}' },
          };
          yield {
            type: "permission_request",
            data: { requestId: "permission-tool", tool: "shell", command: "ci" },
          };
          await permission;
          yield {
            type: "tool_result",
            data: { toolUseId: "tool-hang", content: "build ok", isError: false },
          };
          yield { type: "text", data: "Build finished." };
          yield { type: "result", data: { runtimeSessionId: call.id ?? "native-fixture" } };
          return;
        }
        await permission;
        return;
      }
      if (bigToolResults) {
        for (let i = 0; i < bigToolResults; i++) {
          yield { type: "tool_use", data: { id: `big-${i}`, name: "shell", input: "{}" } };
          yield {
            type: "tool_result",
            data: { toolUseId: `big-${i}`, content: "x".repeat(600_000), isError: false },
          };
        }
        yield { type: "text", data: "Read everything." };
        yield { type: "result", data: { runtimeSessionId: call.id ?? "native-fixture" } };
        return;
      }
      if (failedTurn) {
        yield { type: "error", data: "usage limit reached" };
        yield { type: "result", data: { runtimeSessionId: call.id ?? "native-fixture" } };
        return;
      }
      yield { type: "thinking", data: "Visible provider reasoning summary" };
      if (planUpdate.length)
        yield {
          type: "plan",
          data: {
            id: "plan",
            title: "Checklist",
            entries: planUpdate.map((entry, index) => ({ id: String(index), ...entry })),
          },
        };
      if (narrateBeforeTool) yield { type: "text", data: "First I will inspect the workspace." };
      if (burst) {
        for (let i = 0; i < burst.chunks; i++) yield { type: "text", data: `Δ${i}\n` };
        burst.sent();
      }
      yield {
        type: "tool_use",
        data: { id: "tool-1", name: "context", input: '{"project":"orc"}' },
      };
      if (parallelRequests) {
        yield {
          type: "permission_request",
          data: { requestId: "permission-1", tool: "context", command: "Read context" },
        };
        yield {
          type: "question_request",
          data: {
            requestId: "question-1",
            questions: [
              {
                id: "choice",
                header: "Choose",
                question: "Choose a color",
                options: [{ label: "Blue", description: "Blue color" }],
              },
            ],
          },
        };
        await Promise.all([permission, questionPermission]);
      }
      if (waitPermission) {
        yield {
          type: "permission_request",
          data: {
            requestId: "permission-1",
            tool: "context",
            command: "Read context",
            ...(requestAllowSession === undefined ? {} : { allowSession: requestAllowSession }),
          },
        };
        await permission;
        if (liveMode === "bypassPermissions")
          yield { type: "request_resolved", data: { requestId: "permission-1" } };
      }
      if (waitQuestion) {
        yield {
          type: "question_request",
          data: {
            requestId: "question-1",
            questions: [
              {
                id: "choice",
                header: "Choose",
                question: "Choose a color",
                ...(secretQuestion ? { isSecret: true } : {}),
                options: manyOptions
                  ? Array.from({ length: 21 }, (_, i) => ({
                      label: `Option ${i}`,
                      description: "",
                    }))
                  : [{ label: "Blue", description: "Blue color" }],
              },
            ],
          },
        };
        await permission;
      }
      yield {
        type: "tool_result",
        data: { toolUseId: "tool-1", content: "Workspace context", isError: false },
      };
      yield { type: "text", data: `${nativeBreak}Hello from the native session` };
      if (nativeGoal && goalCalls.at(-1)) yield { type: "goal", data: nativeGoal };
      if (failBeforeResult) {
        yield { type: "error", data: "Native turn failed" };
        return;
      }
      yield {
        type: "result",
        data: noResumable
          ? { resumable: false, durationMs: resultDurationMs }
          : identitylessResult
            ? { durationMs: resultDurationMs }
            : {
                runtimeSessionId: resultIdentity ?? call.id ?? "native-fixture",
                durationMs: resultDurationMs,
              },
      };
    },
  };
  if (nativeGoal) s.setGoal = (objective) => void goalCalls.push(objective);
  if (interruptible)
    s.interrupt = async () => {
      interrupted++;
      resolve?.();
    };
  return s;
}
const request = (path: string, body?: unknown, auth = true) =>
  app.request(`/api${path}`, {
    method: body ? "POST" : "GET",
    headers: auth ? AUTH : { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
function parseEvents(text: string): ChatEvent[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)));
}
async function turn(body: unknown): Promise<{ response: Response; events: ChatEvent[] }> {
  const response = await request("/chat/stream", body);
  return { response, events: parseEvents(await response.text()) };
}
beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.ORC_E2E_CHAT_MOCK;
  app = setupTestApp();
  updateGlobalConfig((raw) => {
    raw.preferences = {
      chat: {
        agent: "codex",
        model: "fixture-default",
        system: "Operator instructions",
        autoApprove: false,
        mcp: "orc",
      },
    };
  });
  original = createBackend("codex-cli");
  registerBackend("codex-cli", () => ({
    name: "codex-cli",
    capabilities: CODEX_CAPABILITIES,
    suggestTitle: async (prompt, provider, cwd) => suggestTitle?.(prompt, provider, cwd) ?? null,
    preflight: async () => ({ ok: true }),
    stop: async () => {},
    startSession: async (opts) => {
      const call = { id: null, opts };
      calls.push(call);
      return session(call);
    },
    resumeSession: async (id, opts) => {
      if (failResume) throw new Error("Native resume rejected");
      const call = { id, opts };
      calls.push(call);
      return session(call);
    },
  }));
});
afterAll(() => {
  registerBackend("codex-cli", () => original);
  teardownTestApp();
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  if (oldProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = oldProfile;
  if (oldMock === undefined) delete process.env.ORC_E2E_CHAT_MOCK;
  else process.env.ORC_E2E_CHAT_MOCK = oldMock;
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});

describe("native chat runtime", () => {
  test("compacts an eligible Claude session once and yields to user input and background work", async () => {
    const originalClaude = createBackend("claude");
    const previous = loadConfig().idle_compaction;
    const prompts = new Map<string, string[]>();
    const blocked = new Set<string>();
    const compactionChecking = Promise.withResolvers<void>();
    const resumeCompactionCheck = Promise.withResolvers<void>();
    let pauseNextPreflight = false;
    const makeResident = (nativeId: string): AgentSession => {
      const sent: string[] = [];
      prompts.set(nativeId, sent);
      let alive = true;
      return {
        id: nativeId,
        reusable: true,
        alive: () => alive,
        canStopRuntime: () => !blocked.has(nativeId),
        send: async (prompt) => {
          sent.push(prompt);
        },
        close: async () => {
          alive = false;
        },
        respondPermission: () => {},
        getRuntimeSessionId: () => nativeId,
        async *events() {
          const compacted = sent.at(-1) === "/compact";
          if (compacted) yield { type: "system_status", data: "Context compacted." };
          else yield { type: "text", data: "Fixture reply" };
          yield {
            type: "result",
            data: {
              runtimeSessionId: nativeId,
              compacted,
              ...(compacted
                ? { compactionContext: { preTokens: 256_000, postTokens: 116_000 } }
                : {}),
              ...(sent.length === 1
                ? {
                    promptCache: {
                      readTokens: 200_000,
                      writtenTokens: 0,
                      cacheableTokens: 200_000,
                      inputTokens: 200_100,
                      expiresNoEarlierThan: Date.now() + 40_000,
                    },
                  }
                : {}),
            },
          };
        },
      };
    };
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => {
        if (pauseNextPreflight) {
          pauseNextPreflight = false;
          compactionChecking.resolve();
          await resumeCompactionCheck.promise;
        }
        return { ok: true };
      },
      startSession: async () => makeResident(crypto.randomUUID()),
      resumeSession: async () => {
        throw new Error("Compaction must use the existing resident");
      },
    }));
    updateGlobalConfig((raw) => {
      raw.idle_compaction = { mode: "auto", idle_seconds: 10, lead_seconds: 60 };
    });
    try {
      const open = async () => {
        const result = await turn({
          agent: "claude",
          messages: [{ role: "user", content: "A long investigation" }],
        });
        expect(result.response.status).toBe(200);
        const entry = result.events.find((event) => event.type === "thread");
        if (entry?.type !== "thread") throw new Error("Expected an open chat");
        const saved = new ChatStore(getSqlite()).get(entry.thread.id);
        if (!saved?.runtimeId) throw new Error("Expected a native Claude identity");
        return saved;
      };
      const racing = await open();
      const eligible = await open();
      const resumed = await open();
      const awaitingWork = await open();
      const awaitingAnswer = await open();
      blocked.add(awaitingWork.runtimeId ?? "");
      const requests = new HumanRequestStore(getSqlite());
      const question = requests.create({
        kind: "question",
        prompt: "What should the agent do next?",
        origin: {
          backend: "claude",
          session_id: "fixture-attention-session",
          chat_thread_id: awaitingAnswer.id,
          request_id: "idle-answer",
        },
      });
      requests.snooze(question.id, question.version, Date.now() + 60_000);
      await turn({
        threadId: resumed.id,
        messages: [{ role: "user", content: "Continue before the timer" }],
      });
      pauseNextPreflight = true;
      const deadline = Date.now() + 13_000;
      const chatStore = new ChatStore(getSqlite());
      await Promise.race([
        compactionChecking.promise,
        Bun.sleep(13_000).then(() => {
          throw new Error("Idle compaction did not begin preflight");
        }),
      ]);
      const userTurn = await turn({
        threadId: racing.id,
        messages: [{ role: "user", content: "Continue during compaction preflight" }],
      });
      resumeCompactionCheck.resolve();
      expect(userTurn.response.status).toBe(200);
      while (
        chatStore.get(eligible.id)?.messages.at(-1)?.turn?.outcome !== "completed" ||
        !prompts.get(eligible.runtimeId ?? "")?.includes("/compact")
      ) {
        if (Date.now() >= deadline) throw new Error("Idle compaction did not finalize");
        await Bun.sleep(25);
      }
      expect(
        prompts.get(eligible.runtimeId ?? "")?.filter((prompt) => prompt === "/compact"),
      ).toEqual(["/compact"]);
      expect(prompts.get(resumed.runtimeId ?? "")?.some((prompt) => prompt === "/compact")).toBe(
        false,
      );
      expect(prompts.get(awaitingWork.runtimeId ?? "")).toHaveLength(1);
      expect(prompts.get(awaitingAnswer.runtimeId ?? "")).toHaveLength(1);
      expect(prompts.get(racing.runtimeId ?? "")).toEqual([
        "A long investigation",
        "Continue during compaction preflight",
      ]);
      const next = await turn({
        threadId: eligible.id,
        messages: [{ role: "user", content: "Continue after compaction" }],
      });
      expect(next.response.status).toBe(200);
      const saved = new ChatStore(getSqlite()).get(eligible.id);
      expect(saved?.runtimeId).toBe(eligible.runtimeId);
      expect(
        saved?.messages.find((message) => message.turn?.idleCompaction)?.turn?.idleCompaction,
      ).toEqual({ preTokens: 256_000, postTokens: 116_000 });
      expect(
        saved?.messages
          .filter((message) => message.role === "user")
          .map((message) => message.content),
      ).toEqual(["A long investigation", "/compact", "Continue after compaction"]);
    } finally {
      resumeCompactionCheck.resolve();
      updateGlobalConfig((raw) => {
        raw.idle_compaction = previous;
      });
      registerBackend("claude", () => originalClaude);
    }
  }, 20_000);

  test("should refuse compaction when Claude slash commands are explicitly disabled", async () => {
    const originalClaude = createBackend("claude");
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => session({ id: null, opts }),
      resumeSession: async (id, opts) => session({ id, opts }),
    }));
    try {
      const started = await turn({
        agent: "claude",
        agentOptions: {
          claude: {
            runtime: "claude-sdk",
            options: { extraArgs: { "disable-slash-commands": null } },
          },
        },
        messages: [{ role: "user", content: "Start Claude with slash commands disabled" }],
      });
      const opened = started.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing Claude thread");
      expect(
        (
          await turn({
            threadId: opened.thread.id,
            messages: [{ role: "user", content: "/compact" }],
          })
        ).response.status,
      ).toBe(400);
    } finally {
      registerBackend("claude", () => originalClaude);
    }
  });
  test("should reserve compact as a native command on the same existing session", async () => {
    expect(
      (await turn({ messages: [{ role: "user", content: "/compact" }] })).response.status,
    ).toBe(400);
    const first = await turn({ messages: [{ role: "user", content: "Start for compaction" }] });
    const opened = first.events.find((event) => event.type === "thread");
    if (opened?.type !== "thread") throw new Error("Missing thread");
    const compact = await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "/compact" }],
      context: { source: "webchat", route: "/tasks" },
    });
    expect(compact.response.status).toBe(200);
    expect(calls.at(-1)?.prompt).toBe("/compact");
    expect(calls.at(-1)?.id).toBe("native-fixture");
    const key = turnKey(opened.thread.host, opened.thread.backend, "native-fixture");
    activeTurns.add(key);
    try {
      expect(
        (
          await turn({
            threadId: opened.thread.id,
            messages: [{ role: "user", content: "/compact" }],
          })
        ).response.status,
      ).toBe(409);
    } finally {
      activeTurns.delete(key);
    }
    calls.length = 0;
  });
  test("should send compact to an existing OpenCode session as a native prompt", async () => {
    const originalOpenCode = createBackend("opencode");
    registerBackend("opencode", () => ({
      ...originalOpenCode,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => session({ id: null, opts }),
      resumeSession: async (id, opts) => {
        const call = { id, opts };
        calls.push(call);
        return session(call);
      },
    }));
    try {
      const started = await turn({
        agent: "opencode",
        messages: [{ role: "user", content: "Start OpenCode for compaction" }],
      });
      const opened = started.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing OpenCode thread");
      expect(opened.thread.backend).toBe("opencode");
      const compact = await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "/compact" }],
      });
      expect(compact.response.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({ id: "native-fixture", prompt: "/compact" });
    } finally {
      registerBackend("opencode", () => originalOpenCode);
      calls.length = 0;
    }
  });
  for (const separator of ["", "\n\n"])
    test(`should keep pre-tool prose with one paragraph break for ${separator ? "separated" : "plain"} native text`, async () => {
      narrateBeforeTool = true;
      nativeBreak = separator;
      try {
        const result = await turn({
          messages: [{ role: "user", content: "Inspect and summarize" }],
        });
        const opened = result.events.find((event) => event.type === "thread");
        if (opened?.type !== "thread") throw new Error("Missing thread");
        const stored = ChatThreadSchema.parse(
          await (await request(`/chat/threads/${opened.thread.id}`)).json(),
        );
        expect(stored.messages.at(-1)?.content).toBe(
          "First I will inspect the workspace.\n\nHello from the native session",
        );
        expect(stored.messages.at(-1)?.activity ?? []).not.toContainEqual(
          expect.objectContaining({ type: "status", text: "First I will inspect the workspace." }),
        );
      } finally {
        nativeBreak = "";
        narrateBeforeTool = false;
        calls.length = 0;
      }
    });
  test("should freeze per-turn token usage at turn end", async () => {
    const transcript = join(home, "usage-fixture.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 1234, cached_input_tokens: 1000, total_tokens: 1300 },
            total_token_usage: { input_tokens: 1234, cached_input_tokens: 1000 },
            model_context_window: 258_400,
          },
        },
      })}\n`,
    );
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-usage",
        backend: "codex",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "usage-native",
        cwd: home,
        transcript_path: transcript,
      })
      .run();
    resultIdentity = "usage-native";
    try {
      const result = await turn({ messages: [{ role: "user", content: "Count tokens" }] });
      const opened = result.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      const stored = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(stored.messages.at(-1)?.turn?.usage).toEqual({
        input_tokens: 1234,
        cached_input_tokens: 1000,
        context_tokens: 1300,
        context_window: 258_400,
      });
    } finally {
      resultIdentity = undefined;
      getSqlite().query("DELETE FROM gateway_sessions WHERE id=?").run("source-usage");
      rmSync(transcript, { force: true });
      calls.length = 0;
    }
  });
  test("should persist native duration or server timing fallback and replay turn start", async () => {
    for (const duration of [42_000, undefined, -1, Number.NaN]) {
      resultDurationMs = duration;
      try {
        const result = await turn({ messages: [{ role: "user", content: "Measure one turn" }] });
        const opened = result.events.find((event) => event.type === "thread");
        if (opened?.type !== "thread") throw new Error("Missing thread");
        const timings = result.events.filter((event) => event.type === "turn");
        expect(timings).toHaveLength(2);
        const start = timings[0]?.turn;
        const end = timings[1]?.turn;
        if (!start || !end || end.finishedAt === undefined) throw new Error("Missing turn timing");
        expect(start?.finishedAt).toBeUndefined();
        expect(end?.startedAt).toBe(start?.startedAt);
        expect(end?.outcome).toBe("completed");
        expect(end?.durationMs).toBe(
          duration === 42_000 ? duration : end.finishedAt - end.startedAt,
        );
        const stored = ChatThreadSchema.parse(
          await (await request(`/chat/threads/${opened.thread.id}`)).json(),
        );
        expect(stored.messages.at(-1)?.turn).toEqual(end);
        expect(stored.messages.at(-1)?.timestamp).toBe(end?.finishedAt);
      } finally {
        resultDurationMs = undefined;
      }
    }
    calls.length = 0;
  });
  test("should connect Cursor chat to ORC MCP and resume its selected provider", async () => {
    const originalCursor = createBackend("cursor");
    const cursorCalls: { id: string | null; opts: SessionOpts; prompt?: string }[] = [];
    registerBackend("cursor", () => ({
      ...originalCursor,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => {
        const call = { id: null, opts };
        cursorCalls.push(call);
        return session(call);
      },
      resumeSession: async (id, opts) => {
        const call = { id, opts };
        cursorCalls.push(call);
        return session(call);
      },
    }));
    try {
      const first = await turn({
        agent: "cursor",
        messages: [{ role: "user", content: "Cursor first turn" }],
      });
      expect(first.response.status).toBe(200);
      expect(first.events.some((event) => event.type === "done")).toBe(true);
      expect(cursorCalls[0]?.opts).toMatchObject({ acpAgent: "cursor", orcMcp: true });
      // The instructions travel in the session options for once-per-session
      // delivery; the turn prompt itself never carries them.
      expect(cursorCalls[0]?.opts.systemPromptAppend).toContain("Operator instructions");
      expect(cursorCalls[0]?.prompt).not.toContain("Operator instructions");
      const thread = first.events.find((event) => event.type === "thread");
      if (thread?.type !== "thread") throw new Error("Missing Cursor thread");
      expect(thread.thread.backend).toBe("cursor");
      expect(
        (
          await turn({
            threadId: thread.thread.id,
            messages: [{ role: "user", content: "/compact" }],
          })
        ).response.status,
      ).toBe(400);
      const next = await turn({
        threadId: thread.thread.id,
        messages: [{ role: "user", content: "Cursor follow-up" }],
      });
      expect(next.response.status).toBe(200);
      expect(cursorCalls[1]?.id).toBe("native-fixture");
      expect(cursorCalls[1]?.prompt).not.toContain("Operator instructions");
    } finally {
      registerBackend("cursor", () => originalCursor);
    }
  });
  test("should keep a Cursor conversation saved on ACPX resuming through ACPX", async () => {
    const originalAcpx = createBackend("acpx");
    const originalCursor = createBackend("cursor");
    const legacyCalls: { id: string | null; opts: SessionOpts }[] = [];
    registerBackend("acpx", () => ({
      ...originalAcpx,
      preflight: async () => ({ ok: true }),
      startSession: async () => {
        throw new Error("A saved ACPX conversation must not start a new session");
      },
      resumeSession: async (id, opts) => {
        const call = { id, opts };
        legacyCalls.push(call);
        return session(call);
      },
    }));
    registerBackend("cursor", () => ({
      ...originalCursor,
      startSession: async () => {
        throw new Error("A saved ACPX conversation must not move to direct ACP");
      },
      resumeSession: async () => {
        throw new Error("A saved ACPX conversation must not move to direct ACP");
      },
    }));
    try {
      const legacy: ChatThread = {
        id: crypto.randomUUID(),
        title: "Legacy Cursor chat",
        config: ChatSettingsSchema.parse({ agent: "cursor" }),
        backend: "acpx",
        runtimeId: "native-fixture",
        cwd: home,
        host: null,
        sourceId: null,
        messages: [],
        updatedAt: Date.now(),
      };
      const store = new ChatStore(getSqlite());
      store.save(legacy);
      const resumed = await turn({
        threadId: legacy.id,
        messages: [{ role: "user", content: "Legacy Cursor follow-up" }],
      });
      expect(resumed.response.status).toBe(200);
      expect(resumed.events.some((event) => event.type === "error")).toBe(false);
      expect(legacyCalls[0]?.id).toBe("native-fixture");
      expect(legacyCalls[0]?.opts).toMatchObject({ acpxAgent: "cursor" });
      expect(store.get(legacy.id)?.backend).toBe("acpx");
    } finally {
      registerBackend("acpx", () => originalAcpx);
      registerBackend("cursor", () => originalCursor);
    }
  });

  test("should bridge discovered Gemini sessions to their exact native ACPX identity", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const originalAcpx = createBackend("acpx");
    const nativeCalls: { id: string | null; opts: SessionOpts; prompt?: string }[] = [];
    registerBackend("acpx", () => ({
      ...originalAcpx,
      startSession: async () => {
        throw new Error("Native resume must not create a new session");
      },
      resumeSession: async (id, opts) => {
        const call = { id, opts };
        nativeCalls.push(call);
        return session(call);
      },
    }));
    try {
      for (const [backend, agent] of [["gemini", "gemini"]] as const) {
        const id = `native-${backend}`;
        getDb()
          .insert(gateway_sessions)
          .values({
            id,
            backend,
            mode: "direct",
            status: "idle",
            chat_id: LIVE_CHAT_ID,
            runtime_session_id: "native-fixture",
            cwd: home,
          })
          .run();
        const preparedResponse = await request("/chat/threads", { sourceSessionId: id });
        expect(preparedResponse.status).toBe(200);
        const prepared = (await preparedResponse.json()) as ChatThread;
        expect(prepared.config.agent).toBe(agent);
        expect(prepared.backend).toBe("acpx");
        const result = await turn({
          threadId: prepared.id,
          messages: [{ role: "user", content: "Continue original native work" }],
        });
        expect(result.events.some((event) => event.type === "error")).toBe(false);
        expect(nativeCalls.at(-1)).toMatchObject({
          id: "native-fixture",
          opts: { acpxAgent: agent, acpxNativeSessionId: "native-fixture", cwd: home },
          prompt: expect.stringContaining("Continue original native work"),
        });
      }
    } finally {
      registerBackend("acpx", () => originalAcpx);
    }
  });

  test("should admit Codex native pause policies and start blocked backends with a gap note", async () => {
    const previous = process.env.ORC_RULES_ENABLED;
    process.env.ORC_RULES_ENABLED = "true";
    resetConfig();
    const store = new RuleStore(getSqlite());
    let head: string | null = null;
    const policy = {
      workspace: userHome(),
      project_id: null,
      rules: [
        {
          id: "pause",
          kind: "event",
          enabled: true,
          reason: "Review",
          scope: { agents: ["codex"], events: ["runtime:permission_request"] },
          filter: { match: "all", conditions: [] },
          target: { type: "ask_user", kind: "approval", prompt: "Review" },
        },
      ],
    };
    try {
      const revision = store.activate(policy, null, "Native pause policy");
      head = revision.id;
      const result = await turn({
        messages: [{ role: "user", content: "protected native turn" }],
        agent: "codex",
      });
      expect(result.events.some((event) => event.type === "done")).toBe(true);
      const count = calls.length;
      head = store.activate(
        { ...policy, rules: [{ ...policy.rules[0], target: { type: "block" } }] },
        revision.id,
        "Unsupported native policy",
      ).id;
      const gap = await turn({
        messages: [{ role: "user", content: "unsupported policy" }],
        agent: "codex",
      });
      expect(gap.response.status).toBe(200);
      expect(
        gap.events.some(
          (event) => event.type === "system_status" && event.text.includes("cannot be enforced"),
        ),
      ).toBe(true);
      // The turn still starts; the backend is not silently refused.
      expect(calls).toHaveLength(count + 1);
    } finally {
      if (head)
        store.activate(
          { ...policy, rules: policy.rules.map((rule) => ({ ...rule, enabled: false })) },
          head,
          "End native pause policy fixture",
        );
      if (previous === undefined) delete process.env.ORC_RULES_ENABLED;
      else process.env.ORC_RULES_ENABLED = previous;
      resetConfig();
      calls.length = 0;
    }
  });
  test("a turn past max_turn_bytes trims tool output and still finishes", async () => {
    process.env.ORC_AGENT_MAX_TURN_BYTES = String(1024 * 1024);
    resetConfig();
    bigToolResults = 3;
    try {
      const result = await turn({ messages: [{ role: "user", content: "read big files" }] });
      expect(result.events.some((event) => event.type === "error")).toBe(false);
      expect(result.events.at(-1)?.type).toBe("done");
      const opened = result.events[0];
      if (opened?.type !== "thread") throw new Error("No conversation identity");
      const stored = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      const last = stored.messages.at(-1);
      expect(last?.content).toContain("Read everything.");
      const results = (last?.activity ?? []).flatMap((item) =>
        item.type === "tool" && typeof item.result === "string" ? [item.result] : [],
      );
      expect(results).toHaveLength(3);
      expect(results[0]).toHaveLength(600_000);
      for (const trimmed of results.slice(1)) {
        expect(trimmed).toContain("agent_output.max_turn_bytes");
        expect(trimmed.length).toBeLessThan(5000);
      }
    } finally {
      bigToolResults = 0;
      delete process.env.ORC_AGENT_MAX_TURN_BYTES;
      resetConfig();
      calls.length = 0;
    }
  });

  test("a failed first turn continues on a fresh agent with the transcript, not silently", async () => {
    failBeforeResult = true;
    const failed = await turn({
      messages: [{ role: "user", content: "fail before native identity" }],
    });
    failBeforeResult = false;
    const opened = failed.events[0];
    if (opened?.type !== "thread") throw new Error("Missing thread");
    const count = calls.length;
    // No native session was ever established, so nothing can be resumed; the
    // follow-up replays the transcript into a fresh session instead of leaving
    // the chat permanently unusable. The replay is explicit, and recorded on the
    // thread so the UI can say the session was replaced.
    const retried = await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "follow up" }],
    });
    expect(retried.response.status).toBe(200);
    expect(calls).toHaveLength(count + 1);
    expect(calls[calls.length - 1]?.prompt).toContain("[ORC recovery]");
    expect(
      retried.events.some(
        (event) => event.type === "system_status" && event.text.includes("fresh session"),
      ),
    ).toBe(true);
    const stored = (await (
      await request(`/chat/threads/${opened.thread.id}`)
    ).json()) as ChatThread;
    expect(stored.recovery?.mode).toBe("transcript_handoff");
    calls.length = 0;
  });

  test("a turn interrupted before it had a session replays the transcript", async () => {
    const first = await turn({ messages: [{ role: "user", content: "start here" }] });
    const opened = first.events.find((event) => event.type === "thread") as Extract<
      ChatEvent,
      { type: "thread" }
    >;
    // The next turn's user message and the daemon crash left no native session.
    getSqlite()
      .query(
        `UPDATE chat_threads
           SET data = json_set(data, '$.runtimeId', NULL, '$.turn', json(?))
         WHERE id = ?`,
      )
      .run(
        JSON.stringify({
          runId: crypto.randomUUID(),
          startedAt: Date.now() - 1_000,
          status: "running",
          pid: 2_147_483_647,
          host: hostname(),
          lastHeartbeatAt: Date.now() - 1_000,
          epoch: 9,
        }),
        opened.thread.id,
      );
    await reconcileChatTurnLeases({ db: getSqlite() });
    calls.length = 0;
    const retried = await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "continue after the crash" }],
    });
    expect(retried.response.status).toBe(200);
    // `interrupted` is not "clean": with no session to resume, the stored
    // transcript is the only context the fresh agent gets.
    expect(calls[calls.length - 1]?.prompt).toContain("[ORC recovery]");
    expect(calls[calls.length - 1]?.prompt).toContain("start here");
    calls.length = 0;
  });
  test("a first turn that failed before delivery keeps offering the chat instructions", async () => {
    identityWithoutResult = true;
    failBeforeResult = true;
    try {
      const failed = await turn({
        messages: [{ role: "user", content: "first turn dies before delivery" }],
      });
      failBeforeResult = false;
      const opened = failed.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      // The identity is pinned for continuity even though no result arrived,
      // so the retry resumes; the instructions must still be delivered.
      const stored = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(stored.runtimeId).toBe("pinned-native-fixture");
      expect(stored.systemPromptDelivered).toBeUndefined();
      const retry = await turn({
        threadId: stored.id,
        messages: [{ role: "user", content: "retry after the agent was fixed" }],
      });
      expect(retry.response.status).toBe(200);
      expect(calls.at(-1)?.id).toBe("pinned-native-fixture");
      expect(calls.at(-1)?.opts.systemPromptDelivered).toBeFalsy();
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
      const confirmed = (await (await request(`/chat/threads/${stored.id}`)).json()) as ChatThread;
      expect(confirmed.systemPromptDelivered).toBe(true);
      await turn({
        threadId: stored.id,
        messages: [{ role: "user", content: "third turn" }],
      });
      // The append stays offered; the delivery mark is what stops the session
      // from prepending it again.
      expect(calls.at(-1)?.opts.systemPromptDelivered).toBe(true);
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
    } finally {
      identityWithoutResult = false;
      failBeforeResult = false;
      calls.length = 0;
    }
  });
  test("a command-only first turn does not consume the instruction delivery", async () => {
    const first = await turn({ messages: [{ role: "user", content: "/code-review high" }] });
    expect(first.response.status).toBe(200);
    const opened = first.events.find((event) => event.type === "thread");
    if (opened?.type !== "thread") throw new Error("Missing thread");
    const stored = (await (
      await request(`/chat/threads/${opened.thread.id}`)
    ).json()) as ChatThread;
    expect(stored.systemPromptDelivered).toBeUndefined();
    await turn({
      threadId: stored.id,
      messages: [{ role: "user", content: "now a real question" }],
    });
    expect(calls.at(-1)?.opts.systemPromptDelivered).toBeFalsy();
    expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
    const confirmed = (await (await request(`/chat/threads/${stored.id}`)).json()) as ChatThread;
    expect(confirmed.systemPromptDelivered).toBe(true);
    calls.length = 0;
  });
  test("a system-slot agent receives the chat instructions on every turn", async () => {
    systemSlotInstructions = true;
    try {
      const first = await turn({ messages: [{ role: "user", content: "system slot first" }] });
      const opened = first.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
      await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "system slot second" }],
      });
      expect(calls.at(-1)?.id).toBeTruthy();
      // A system slot re-applies the append idempotently; gating it would strip
      // the instructions from every turn after the first.
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
      const stored = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(stored.systemPromptDelivered).toBeUndefined();
    } finally {
      systemSlotInstructions = false;
      calls.length = 0;
    }
  });
  test("a context fork delivers the chat instructions to its fresh native session", async () => {
    const first = await turn({ messages: [{ role: "user", content: "fork source turn" }] });
    const opened = first.events.find((event) => event.type === "thread");
    if (opened?.type !== "thread") throw new Error("Missing thread");
    const source = (await (
      await request(`/chat/threads/${opened.thread.id}`)
    ).json()) as ChatThread;
    expect(source.systemPromptDelivered).toBe(true);
    const assistant = source.messages.find((message) => message.role === "assistant");
    if (!assistant) throw new Error("Missing assistant response");
    // The fixture backend cannot fork natively, so this is a context replay
    // into a fresh session that never saw the instructions.
    const forked = (await (
      await request(`/chat/threads/${source.id}/fork`, { messageId: assistant.id })
    ).json()) as ChatThread;
    expect(forked.forkedFrom?.mode).toBe("context");
    expect(forked.systemPromptDelivered).toBeUndefined();
    calls.length = 0;
    await turn({ threadId: forked.id, messages: [{ role: "user", content: "fork first turn" }] });
    expect(calls.at(-1)?.id).toBeNull();
    expect(calls.at(-1)?.opts.systemPromptDelivered).toBeFalsy();
    expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
    const confirmed = (await (await request(`/chat/threads/${forked.id}`)).json()) as ChatThread;
    expect(confirmed.systemPromptDelivered).toBe(true);
    await turn({ threadId: forked.id, messages: [{ role: "user", content: "fork second turn" }] });
    expect(calls.at(-1)?.opts.systemPromptDelivered).toBe(true);
    calls.length = 0;
  });
  test("a native fork that falls back to context replay delivers the instructions again", async () => {
    const fixtureBackend = createBackend("codex-cli");
    registerBackend("codex-cli", () => ({
      ...fixtureBackend,
      forkSession: async () => {
        throw new Error("fixture fork rejected");
      },
    }));
    try {
      const first = await turn({ messages: [{ role: "user", content: "native fork source" }] });
      const opened = first.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      const source = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(source.systemPromptDelivered).toBe(true);
      const assistant = source.messages.find((message) => message.role === "assistant");
      if (!assistant) throw new Error("Missing assistant response");
      const forked = (await (
        await request(`/chat/threads/${source.id}/fork`, { messageId: assistant.id })
      ).json()) as ChatThread;
      // Eligible for a native fork, so the delivery mark is inherited; the
      // fallback at turn time must clear it for the fresh session.
      expect(forked.forkedFrom?.mode).toBe("native");
      expect(forked.systemPromptDelivered).toBe(true);
      calls.length = 0;
      await turn({
        threadId: forked.id,
        messages: [{ role: "user", content: "fork fallback turn" }],
      });
      expect(calls.at(-1)?.id).toBeNull();
      expect(calls.at(-1)?.opts.systemPromptDelivered).toBeFalsy();
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
      const confirmed = (await (await request(`/chat/threads/${forked.id}`)).json()) as ChatThread;
      expect(confirmed.forkedFrom?.mode).toBe("context");
      expect(confirmed.systemPromptDelivered).toBe(true);
    } finally {
      registerBackend("codex-cli", () => fixtureBackend);
      calls.length = 0;
    }
  });
  test("a native fork that never establishes an identity delivers the instructions on the retry", async () => {
    const fixtureBackend = createBackend("codex-cli");
    registerBackend("codex-cli", () => ({
      ...fixtureBackend,
      forkSession: async (_sourceRuntimeId: string, opts: SessionOpts) => {
        const call = { id: null, opts };
        calls.push(call);
        return session(call);
      },
    }));
    try {
      const first = await turn({
        messages: [{ role: "user", content: "identityless fork source" }],
      });
      const opened = first.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      const source = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(source.systemPromptDelivered).toBe(true);
      const assistant = source.messages.find((message) => message.role === "assistant");
      if (!assistant) throw new Error("Missing assistant response");
      const forked = (await (
        await request(`/chat/threads/${source.id}/fork`, { messageId: assistant.id })
      ).json()) as ChatThread;
      expect(forked.forkedFrom?.mode).toBe("native");
      expect(forked.systemPromptDelivered).toBe(true);
      calls.length = 0;
      // The fork resolves but the turn returns no identity: finalize degrades
      // the fork to a context replay into a fresh session on the next turn.
      identitylessResult = true;
      await turn({
        threadId: forked.id,
        messages: [{ role: "user", content: "fork dies identityless" }],
      });
      identitylessResult = false;
      const degraded = (await (await request(`/chat/threads/${forked.id}`)).json()) as ChatThread;
      expect(degraded.forkedFrom?.mode).toBe("context");
      expect(degraded.runtimeId).toBeFalsy();
      expect(degraded.systemPromptDelivered).toBeUndefined();
      await turn({
        threadId: forked.id,
        messages: [{ role: "user", content: "retry the degraded fork" }],
      });
      expect(calls.at(-1)?.id).toBeNull();
      expect(calls.at(-1)?.opts.systemPromptDelivered).toBeFalsy();
      expect(calls.at(-1)?.opts.systemPromptAppend).toContain("Operator instructions");
      const confirmed = (await (await request(`/chat/threads/${forked.id}`)).json()) as ChatThread;
      expect(confirmed.systemPromptDelivered).toBe(true);
    } finally {
      identitylessResult = false;
      registerBackend("codex-cli", () => fixtureBackend);
      calls.length = 0;
    }
  });
  test("a result without a session identity does not mark the instructions delivered", async () => {
    identitylessResult = true;
    try {
      const result = await turn({ messages: [{ role: "user", content: "identityless turn" }] });
      const opened = result.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing thread");
      expect(result.events.some((event) => event.type === "error")).toBe(true);
      const stored = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      // No resumable history exists, so nothing owns the instructions yet.
      expect(stored.runtimeId).toBeFalsy();
      expect(stored.systemPromptDelivered).toBeUndefined();
    } finally {
      identitylessResult = false;
      calls.length = 0;
    }
  });
  test("streams structured activity, applies server settings and persists a resumable conversation", async () => {
    const result = await turn({
      messages: [{ role: "user", content: "first prompt" }],
      agent: "codex",
      model: "fixture-selected",
      system: "untrusted legacy override",
      autoApprove: true,
    });
    expect(result.response.status).toBe(200);
    expect(result.events.map((event) => event.type)).toEqual([
      "thread",
      "turn",
      "capabilities",
      "thinking",
      "tool_use",
      "tool_result",
      "text",
      "session",
      "turn",
      "done",
    ]);
    const opened = result.events[0];
    if (opened?.type !== "thread") throw new Error("No conversation identity");
    expect(result.events.at(-3)).toMatchObject({ type: "session", runtimeId: "native-fixture" });
    expect(calls[0]?.opts).toMatchObject({
      model: "fixture-selected",
      autoApprove: false,
      systemPromptAppend: expect.stringContaining("Operator instructions"),
      orcMcp: true,
      executionHost: null,
    });
    const stored = (await (
      await request(`/chat/threads/${opened.thread.id}`)
    ).json()) as ChatThread;
    expect(stored.runtimeId).toBe("native-fixture");
    expect(stored.messages).toHaveLength(2);
    expect(stored.messages[1]?.activity).toMatchObject([
      { type: "thinking" },
      { type: "tool", id: "tool-1", result: "Workspace context" },
    ]);
    await turn({
      threadId: stored.id,
      messages: [{ role: "user", content: "second prompt" }],
      model: "fixture-second",
    });
    expect(calls[1]).toMatchObject({
      id: "native-fixture",
      opts: { model: "fixture-second" },
      prompt: "second prompt",
    });
    expect(
      ((await (await request(`/chat/threads/${stored.id}`)).json()) as ChatThread).messages,
    ).toHaveLength(4);
    expect(closed).toBeGreaterThanOrEqual(2);
  });
  test("records the turn's model and keeps an agent plan as structured activity", async () => {
    planUpdate = [
      { status: "in_progress", content: "Map the adapters" },
      { status: "pending", content: "Ship the card" },
    ];
    try {
      const result = await turn({
        messages: [{ role: "user", content: "plan it" }],
        agent: "codex",
        model: "fixture-plan",
      });
      expect(result.response.status).toBe(200);
      expect(result.events.map((event) => event.type)).toContain("plan");
      const opened = result.events[0];
      if (opened?.type !== "thread") throw new Error("No conversation identity");
      const stored = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(stored.messages[1]?.model).toBe("fixture-plan");
      expect(stored.messages[1]?.activity).toContainEqual({
        type: "plan",
        id: "plan",
        title: "Checklist",
        entries: [
          { id: "0", status: "in_progress", content: "Map the adapters" },
          { id: "1", status: "pending", content: "Ship the card" },
        ],
      });
      // A plan is not a status blob: no joined "status: content" line is stored.
      expect(
        stored.messages[1]?.activity?.some(
          (item) => item.type === "status" && item.text.includes("Map the adapters"),
        ),
      ).toBe(false);
    } finally {
      planUpdate = [];
    }
  });
  test("an agent's own slash command reaches it first so the agent runs it natively", async () => {
    await turn({
      messages: [{ role: "user", content: "/code-review high" }],
      context: { source: "webchat", route: "/tasks" },
    });
    expect(calls.at(-1)?.prompt).toBe("/code-review high");
    await turn({
      messages: [{ role: "user", content: "/var/log/app.log shows 500s" }],
      context: { source: "webchat", route: "/tasks" },
    });
    expect(calls.at(-1)?.prompt).toBe(
      "<orc-context>\nsource: webchat\nroute: /tasks\n</orc-context>\n\n/var/log/app.log shows 500s",
    );
  });
  test("only consecutive native text turns on the same dashboard route reuse context", async () => {
    const context = { source: "webchat", route: "/chat?project=all" };
    const messages = [{ role: "user", content: "where am I?" }];
    const opened = (await turn({ context, messages })).events[0];
    if (opened?.type !== "thread") throw new Error("No conversation");
    expect(calls.at(-1)?.prompt).toContain("route: /chat?project=all");
    const threadId = opened.thread.id;
    const follow = async (next = context, content = "again") => {
      await turn({ threadId, context: next, messages: [{ role: "user", content }] });
      return calls.at(-1)?.prompt;
    };
    expect(await follow()).toBe("again");
    const changed = { ...context, route: "/tasks" };
    expect(await follow(changed)).toContain("route: /tasks");
    expect(await follow(changed)).toBe("again");
    const voice = { ...changed, voice: true };
    expect(await follow(voice)).toContain("voice:");
    expect(await follow(voice)).toContain("voice:");
    expect(await follow(changed)).toContain("route: /tasks");
    expect(await follow(changed, "/compact")).toBe("/compact");
    expect(await follow(changed)).toContain("route: /tasks");
    failResume = true;
    try {
      expect(await follow(changed)).toContain("route: /tasks");
    } finally {
      failResume = false;
    }
    await turn({ context: changed, messages });
    expect(calls.at(-1)?.prompt).toContain("route: /tasks");
  });
  test("a new chat gets a concise topic without changing the request or a later rename", async () => {
    const prompt =
      "Hi!\nCould you please fix checkout rounding on mobile? Check the totals in both currencies.";
    const opened = (
      await turn({
        context: { source: "webchat", route: "/chat" },
        messages: [{ role: "user", content: prompt }],
      })
    ).events[0];
    if (opened?.type !== "thread") throw new Error("No conversation");
    const id = opened.thread.id;
    expect(opened.thread.title).toBe("Fix checkout rounding on mobile");
    const read = async () =>
      ChatThreadSchema.parse(await (await request(`/chat/threads/${id}`)).json());
    const saved = await read();
    expect(saved.title).toBe(opened.thread.title);
    expect(saved.messages[0]?.content).toBe(prompt);
    expect(calls.at(-1)?.prompt).toContain(prompt);
    const renamed = await app.request(`/api/sessions/live/${id}`, {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({ display_title: "Payment accuracy" }),
    });
    expect(renamed.status).toBe(200);
    await turn({ threadId: id, messages: [{ role: "user", content: "Review the patch" }] });
    expect((await read()).title).toBe("Payment accuracy");
  });

  test("titles run once in the background and an opt-out or rename wins", async () => {
    const context = { source: "webchat", route: "/chat" };
    const prompt = "Please check rounding. Use cents.";
    const start = async () => {
      const first = (await turn({ context, messages: [{ role: "user", content: prompt }] }))
        .events[0];
      if (first?.type !== "thread") throw new Error("No conversation");
      return first.thread.id;
    };
    const store = new ChatStore(getSqlite());
    const settings = async (enabled: boolean) => {
      const response = await app.request("/api/settings", {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ ai_session_titles: enabled }),
      });
      expect(response.status).toBe(200);
      expect(loadConfig().preferences.ai_session_titles).toBe(enabled);
    };
    const requested: string[] = [];
    let pending = Promise.withResolvers<string>();
    suggestTitle = async (opening, provider) => {
      requested.push(opening);
      expect(provider).toBe("codex");
      return pending.promise;
    };
    try {
      const id = await start();
      expect(store.get(id)?.title).toBe("Check rounding");
      const before = store.get(id);
      if (!before) throw new Error("Missing chat before title generation");
      pending.resolve("Checkout precision");
      await Bun.sleep(0);
      expect(store.get(id)).toEqual({ ...before, title: "Checkout precision" });
      await turn({ threadId: id, context, messages: [{ role: "user", content: "And refunds?" }] });
      expect(store.get(id)?.title).toBe("Checkout precision");
      expect(requested).toEqual([prompt]);

      pending = Promise.withResolvers<string>();
      const manual = await start();
      const response = await app.request(`/api/sessions/live/${manual}`, {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ display_title: "Billing" }),
      });
      expect(response.status).toBe(200);
      pending.resolve("Late result");
      await Bun.sleep(0);
      expect(store.get(manual)?.title).toBe("Billing");

      pending = Promise.withResolvers<string>();
      const optingOut = await start();
      await settings(false);
      pending.resolve("Ignored after opt-out");
      await Bun.sleep(0);
      expect(store.get(optingOut)?.title).toBe("Check rounding");
      expect(store.get(await start())?.title).toBe("Check rounding");
      expect(requested).toEqual([prompt, prompt, prompt]);

      await settings(true);
      suggestTitle = async () => {
        throw new Error("Provider unavailable");
      };
      expect(store.get(await start())?.title).toBe("Check rounding");
    } finally {
      suggestTitle = undefined;
      await settings(true);
    }
  });

  test("web chat context reaches the agent but is not stored in the conversation", async () => {
    const result = await turn({
      messages: [{ role: "user", content: "what am I looking at?" }],
      context: { source: "webchat", route: "/tasks/t1?tab=log" },
    });
    const opened = result.events[0];
    if (opened?.type !== "thread") throw new Error("No conversation");
    expect(calls.at(-1)?.prompt).toBe(
      "<orc-context>\nsource: webchat\nroute: /tasks/t1?tab=log\n</orc-context>\n\nwhat am I looking at?",
    );
    const stored = (await (
      await request(`/chat/threads/${opened.thread.id}`)
    ).json()) as ChatThread;
    expect(stored.messages[0]?.content).toBe("what am I looking at?");
    expect(stored.title).toBe("What am I looking at");
    for (const context of [
      { source: "telegram" },
      { source: "webchat", route: "//evil.example" },
      { source: "webchat", route: "/x", user: "spoofed" },
    ])
      expect(
        (await request("/chat/stream", { messages: [{ role: "user", content: "x" }], context }))
          .status,
      ).toBe(400);
  });
  test("should save validated per-agent launch options and pass them on resume", async () => {
    const first = await turn({
      messages: [{ role: "user", content: "configure this conversation" }],
    });
    const opened = first.events[0];
    if (opened?.type !== "thread") throw new Error("No conversation");
    const options: ChatThread["config"]["agentOptions"] = {
      codex: { runtime: "codex", args: ["-c", 'model_reasoning_effort="high"'] },
      gemini: { runtime: "acpx", args: ["--approve-all"] },
    };
    const path = `/api/chat/threads/${opened.thread.id}/config`;
    const patch = (agentOptions: unknown, auth = true) =>
      app.request(path, {
        method: "PATCH",
        headers: auth ? AUTH : { "Content-Type": "application/json" },
        body: JSON.stringify({ agentOptions }),
      });
    expect((await patch(options, false)).status).toBe(401);
    expect((await patch({ codex: { runtime: "acpx", args: [] } })).status).toBe(400);
    expect(
      (await patch({ codex: { runtime: "codex", args: ["--listen", "ws://other"] } })).status,
    ).toBe(400);
    expect((await patch(options)).status).toBe(200);
    const saved = (await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread;
    expect(saved.config.agentOptions).toEqual(options);
    await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "resume with saved options" }],
    });
    expect(calls.at(-1)?.opts.chatAgentOptions).toEqual(options.codex);
  });

  test("send preference defaults to steering and saves per conversation", async () => {
    const first = await turn({ messages: [{ role: "user", content: "send while responding" }] });
    const opened = first.events[0];
    if (opened?.type !== "thread") throw new Error("No conversation");
    expect(opened.thread.config.sendWhileRunning).toBe("steer");
    const path = `/api/chat/threads/${opened.thread.id}/config`;
    const patch = (body: unknown) =>
      app.request(path, {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify(body),
      });
    expect((await patch({})).status).toBe(400);
    expect((await patch({ sendWhileRunning: "later" })).status).toBe(400);
    expect((await patch({ sendWhileRunning: "queue" })).status).toBe(200);
    const saved = (await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread;
    expect(saved.config.sendWhileRunning).toBe("queue");
    // A composer choice made before the first message rides the turn that creates it.
    const created = await turn({
      messages: [{ role: "user", content: "queue from the start" }],
      sendWhileRunning: "queue",
    });
    const createdEvent = created.events[0];
    if (createdEvent?.type !== "thread") throw new Error("No conversation");
    expect(createdEvent.thread.config.sendWhileRunning).toBe("queue");
  });

  test("model catalog validates auth, agent and conversation scope", async () => {
    expect((await request("/chat/models?agent=gemini", undefined, false)).status).toBe(401);
    expect((await request("/chat/models?agent=--bad")).status).toBe(400);
    expect((await request("/chat/models?agent=gemini&host=-bad")).status).toBe(400);
    expect((await request("/chat/models?agent=gemini&host=__local__")).status).toBe(200);
    const fallback = await (await request("/chat/models?agent=gemini")).json();
    expect(fallback).toEqual({ models: [], warning: null });
    const existing = await turn({ messages: [{ role: "user", content: "Model scope" }] });
    const threadEvent = existing.events.find((event) => event.type === "thread");
    if (threadEvent?.type !== "thread") throw new Error("No thread fixture");
    expect(
      (await request(`/chat/models?agent=claude&threadId=${threadEvent.thread.id}`)).status,
    ).toBe(400);
    expect(
      (await request(`/chat/models?agent=codex&threadId=${threadEvent.thread.id}&host=__local__`))
        .status,
    ).toBe(400);
    for (const path of [
      `/chat/files?threadId=${threadEvent.thread.id}&cwd=/tmp`,
      `/chat/commands?agent=${threadEvent.thread.config.agent}&threadId=${threadEvent.thread.id}&host=__local__`,
      `/chat/commands?agent=pi&threadId=${threadEvent.thread.id}`,
    ])
      expect((await request(path)).status).toBe(400);
    expect(
      (await request("/chat/models?agent=codex&threadId=00000000-0000-4000-8000-000000000999"))
        .status,
    ).toBe(404);
  });

  test("saved chat history can grow past five million characters but still has a bound", async () => {
    const first = (await turn({ messages: [{ role: "user", content: "Start history" }] }))
      .events[0];
    if (first?.type !== "thread") throw new Error("No conversation");
    const store = new ChatStore(getSqlite());
    const threadId = first.thread.id;
    const thread = store.get(threadId);
    if (!thread) throw new Error("Missing chat");
    const next = { threadId, messages: [{ role: "user", content: "Continue history" }] };
    const large = {
      id: crypto.randomUUID(),
      role: "assistant" as const,
      timestamp: Date.now(),
      content: "",
    };
    // Keep the imported prefix out of the budget and fill the counted history exactly.
    thread.importedMessages = thread.messages.length;
    large.content = "a".repeat(20_000_000 - JSON.stringify([large]).length);
    thread.messages.push(large);
    store.save(thread);
    expect((await turn(next)).response.status).toBe(200);
    const continued = store.get(threadId);
    if (!continued) throw new Error("Missing chat after continuation");
    expect(continued.messages.find((m) => m.id === large.id)?.content.length).toBe(
      large.content.length,
    );
    const count = calls.length;
    const refused = await request("/chat/stream", next);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "This chat reached its history size limit. Start a new chat.",
    });
    expect(calls).toHaveLength(count);
    expect(store.get(threadId)?.messages).toHaveLength(continued.messages.length);
  });

  test("loads 500 native turns, pages older history and continues beyond the old count/size caps", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const transcript = join(home, "long-native.jsonl");
    writeFileSync(
      transcript,
      Array.from({ length: 1105 }, (_, index) =>
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: index % 2 ? "assistant" : "user",
            content: [
              {
                type: index % 2 ? "output_text" : "input_text",
                text: `history-${index}: ${index >= 605 ? "x".repeat(11000) : index === 127 ? "https://example.org/notes" : "earlier"}`,
              },
            ],
          },
        }),
      ).join("\n"),
    );
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-long",
        backend: "codex",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "long-native",
        cwd: home,
        transcript_path: transcript,
      })
      .run();
    const prepared = (await (
      await request("/chat/threads", { sourceSessionId: "source-long" })
    ).json()) as ChatThread;
    expect(prepared.messages).toHaveLength(500);
    expect(prepared.messages[0]?.content).toStartWith("history-605:");
    expect(prepared.messages.at(-1)?.content).toStartWith("history-1104:");
    expect(prepared.historyBefore).toBe(605);
    expect(prepared.importedMessages).toBe(500);
    expect(JSON.stringify(prepared.messages).length).toBeGreaterThan(5000000);
    const historyUrl = `/chat/threads/${prepared.id}/history`;
    expect((await request(`${historyUrl}?before=605`, undefined, false)).status).toBe(401);
    for (const before of ["-1", "0", "606", "1.5", "bad"])
      expect((await request(`${historyUrl}?before=${before}`)).status).toBe(400);
    const older = ChatHistoryPageSchema.parse(
      await (await request(`${historyUrl}?before=605`)).json(),
    );
    expect(older.messages).toHaveLength(500);
    const inventory = ChatHistoryPageSchema.parse(
      await (await request(`${historyUrl}?before=605&view=inventory`)).json(),
    );
    expect(inventory.before).toBe(older.before);
    expect(inventory.messages).toHaveLength(1);
    expect(inventory.messages[0]?.id).toBe(older.messages[22]?.id);
    expect((await request(`${historyUrl}?before=605&view=invalid`)).status).toBe(400);
    expect(older.messages[0]?.content).toStartWith("history-105:");
    expect(older.messages.at(-1)?.content).toStartWith("history-604:");
    expect(older.before).toBe(105);
    const first = ChatHistoryPageSchema.parse(
      await (await request(`${historyUrl}?before=105`)).json(),
    );
    expect(first.messages).toHaveLength(105);
    expect(first.messages[0]?.content).toStartWith("history-0:");
    expect(first.before).toBeNull();
    const continued = await turn({
      threadId: prepared.id,
      messages: [{ role: "user", content: "continue long history" }],
    });
    expect(continued.response.status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ id: "long-native", prompt: "continue long history" });
    const saved = (await (await request(`/chat/threads/${prepared.id}`)).json()) as ChatThread;
    expect(saved.messages).toHaveLength(502);
    expect(saved.historyBefore).toBe(605);
  });

  test("should flag a native session that changed on disk and rebuild the chat from it", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const transcript = join(home, "changed-native.jsonl");
    const line = (role: "user" | "assistant", text: string) =>
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role,
          content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        },
      })}
`;
    writeFileSync(transcript, line("user", "first question") + line("assistant", "first answer"));
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-changed",
        backend: "codex",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "changed-native",
        cwd: home,
        transcript_path: transcript,
      })
      .run();
    const thread = (await (
      await request("/chat/threads", { sourceSessionId: "source-changed" })
    ).json()) as ChatThread;
    expect(thread.transcriptMark).toBeString();
    const state = async () =>
      (await (await request(`/chat/threads/${thread.id}/session`)).json()) as {
        changed: boolean;
        running: boolean;
        live: { id: string; agent: string; status: string } | null;
        queued: unknown[];
      };
    expect((await request(`/chat/threads/${thread.id}/session`, undefined, false)).status).toBe(
      401,
    );
    expect(await state()).toMatchObject({ changed: false, running: false, queued: [] });
    // The chat sync names the native session it is attached to.
    expect((await state()).live).toMatchObject({
      id: "source-changed",
      agent: "codex",
      status: "stopped",
    });
    const synced = await turn({
      threadId: thread.id,
      messages: [{ role: "user", content: "a turn from this chat" }],
    });
    expect(synced.response.status).toBe(200);
    expect((await state()).changed).toBe(false);
    const native = { host: null, backend: thread.backend ?? "", runtimeId: "changed-native" };
    activeTurns.add(turnKey(native.host, native.backend, native.runtimeId));
    const pushed = runChatTurn(native, "ORC delivered the human answer");
    expect(pushed).not.toBeNull();
    await pushed;
    activeTurns.clear();
    expect(calls.at(-1)).toMatchObject({
      id: "changed-native",
      prompt: "ORC delivered the human answer",
    });
    const afterPush = (await (await request(`/chat/threads/${thread.id}`)).json()) as ChatThread;
    expect(afterPush.messages.map((message) => message.content)).toContain(
      "ORC delivered the human answer",
    );
    expect(runChatTurn({ ...native, runtimeId: "no-chat-shows-this" }, "x")).toBeNull();
    failedTurn = true;
    activeTurns.add(turnKey(native.host, native.backend, native.runtimeId));
    try {
      await expect(runChatTurn(native, "ORC answer the agent never got") ?? null).rejects.toThrow(
        "usage limit reached",
      );
    } finally {
      failedTurn = false;
      activeTurns.clear();
    }
    appendFileSync(
      transcript,
      line("user", "asked in the terminal") + line("assistant", "answered in the terminal"),
    );
    expect((await state()).changed).toBe(true);
    const continued = await turn({
      threadId: thread.id,
      messages: [{ role: "user", content: "continue from chat" }],
    });
    expect(continued.response.status).toBe(200);
    expect((await state()).changed).toBe(true);
    const refreshed = await request(`/chat/threads/${thread.id}/refresh`, {});
    expect(refreshed.status).toBe(200);
    const rebuilt = (await refreshed.json()) as ChatThread;
    expect(rebuilt.messages.map((message) => message.content)).toContain(
      "answered in the terminal",
    );
    expect(rebuilt.importedMessages).toBe(rebuilt.messages.length);
    expect((await state()).changed).toBe(false);
    rmSync(transcript);
    expect((await request(`/chat/threads/${thread.id}/refresh`, {})).status).toBe(404);
  });

  test("opening a chat rebuilt from its transcript keeps its title in the list", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const transcript = join(home, "titled-native.jsonl");
    writeFileSync(
      transcript,
      ["user", "assistant"]
        .map(
          (role) =>
            `${JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role,
                content: [{ type: role === "user" ? "input_text" : "output_text", text: role }],
              },
            })}\n`,
        )
        .join(""),
    );
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-titled",
        backend: "codex",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "titled-native",
        title: "New session",
        cwd: home,
        transcript_path: transcript,
      })
      .run();
    const thread: ChatThread = {
      id: crypto.randomUUID(),
      title: "Fix the login flow",
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      backend: "codex-cli",
      runtimeId: "titled-native",
      cwd: home,
      host: null,
      sourceId: "source-titled",
      messages: [],
      updatedAt: Date.now(),
    };
    new ChatStore(getSqlite()).save(thread);
    const listed = async () =>
      (
        (await (await request("/chat/threads")).json()) as {
          threads: { id: string; title: string }[];
        }
      ).threads.find((item) => item.id === thread.id)?.title;
    expect(await listed()).toBe("Fix the login flow");
    expect((await request(`/chat/threads/${thread.id}/refresh`, {})).status).toBe(200);
    expect(await listed()).toBe("Fix the login flow");
  });

  test("should not flag an OpenCode session as changed when another session writes the shared database", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const dbPath = join(home, "opencode.db");
    const db = new Database(dbPath);
    db.run(
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
    );
    db.run(
      "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
    );
    const say = (id: string, session: string, seq: number, text: string) =>
      db.run("INSERT INTO session_message VALUES (?, ?, 'user', ?, 1500, ?)", [
        id,
        session,
        seq,
        JSON.stringify({ text }),
      ]);
    db.run("INSERT INTO session_v2 VALUES ('ses_old', NULL, ?, 'Old', 1000, 2000)", [home]);
    db.run("INSERT INTO session_v2 VALUES ('ses_busy', NULL, ?, 'Busy', 1000, 2000)", [home]);
    say("msg_old_1", "ses_old", 1, "old question");
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-opencode-old",
        backend: "opencode",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "ses_old",
        cwd: home,
        transcript_path: dbPath,
      })
      .run();
    const thread = (await (
      await request("/chat/threads", { sourceSessionId: "source-opencode-old" })
    ).json()) as ChatThread;
    expect(thread.messages.map((message) => message.content)).toEqual(["old question"]);
    const changed = async () =>
      ((await (await request(`/chat/threads/${thread.id}/session`)).json()) as { changed: boolean })
        .changed;
    expect(await changed()).toBe(false);
    for (let seq = 1; seq <= 3; seq++) {
      say(`msg_busy_${seq}`, "ses_busy", seq, `another session's turn ${seq}`);
      db.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'ses_busy'", [2000 + seq]);
      const later = new Date(Date.now() + seq * 5000);
      utimesSync(dbPath, later, later);
      expect(await changed()).toBe(false);
    }
    say("msg_old_2", "ses_old", 2, "asked in opencode");
    db.run("UPDATE session_v2 SET time_updated = 9000 WHERE id = 'ses_old'");
    expect(await changed()).toBe(true);
    const refreshed = await request(`/chat/threads/${thread.id}/refresh`, {});
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as ChatThread).messages.map((m) => m.content)).toEqual([
      "old question",
      "asked in opencode",
    ]);
    expect(await changed()).toBe(false);
    db.run("DELETE FROM session_v2 WHERE id = 'ses_old'");
    expect(await changed()).toBe(false);
    db.close();
    rmSync(dbPath);
    expect(await changed()).toBe(false);
  }, 20_000);

  test("should keep OpenCode 2.5 session_part assistant replies when refreshing from the native transcript", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const now = Date.now();
    const dbPath = join(home, "opencode-parts.db");
    const db = new Database(dbPath);
    db.run(
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
    );
    db.run(
      "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
    );
    db.run(
      "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))",
    );
    db.run("INSERT INTO session_v2 VALUES ('ses_parts_saved', NULL, ?, 'Saved parts', ?, ?)", [
      home,
      now - 3000,
      now - 1000,
    ]);
    db.run("INSERT INTO session_message VALUES ('msg_u', 'ses_parts_saved', 'user', 1, ?, ?)", [
      now - 3000,
      JSON.stringify({ text: "did the reply survive?" }),
    ]);
    db.run(
      "INSERT INTO session_message VALUES ('msg_a', 'ses_parts_saved', 'assistant', 2, ?, ?)",
      [now - 2000, JSON.stringify({ content: [] })],
    );
    db.run(
      "INSERT INTO session_part VALUES ('msg_a', 'ses_parts_saved', 0, 'text', NULL, ?, ?, ?)",
      [now - 2000, now - 2000, JSON.stringify({ type: "text", text: "Yes, it survived." })],
    );
    db.close();
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-opencode-parts",
        backend: "opencode",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "ses_parts_saved",
        title: "Saved parts",
        cwd: home,
        transcript_path: dbPath,
        last_activity_at: new Date(now - 1000),
      })
      .run();
    try {
      const thread = (await (
        await request("/chat/threads", { sourceSessionId: "source-opencode-parts" })
      ).json()) as ChatThread;
      expect(thread.messages.map((message) => [message.role, message.content])).toEqual([
        ["user", "did the reply survive?"],
        ["assistant", "Yes, it survived."],
      ]);
      const native = new Database(dbPath);
      const prefix = chatSystemPrompt(thread.config.system, { webchat: true });
      native.run("UPDATE session_message SET data = ? WHERE id = 'msg_u'", [
        JSON.stringify({ text: `${prefix}\n\ndid the reply survive?` }),
      ]);
      native.close();
      const refreshed = await request(`/chat/threads/${thread.id}/refresh`, {});
      expect(refreshed.status).toBe(200);
      expect(((await refreshed.json()) as ChatThread).messages.map((m) => m.content)).toEqual([
        "did the reply survive?",
        "Yes, it survived.",
      ]);
    } finally {
      rmSync(dbPath);
    }
  });

  test("should settle a stale running claim instead of showing the session as working", async () => {
    const registry = join(home, ".claude", "sessions");
    const projects = join(home, ".claude", "projects", "-tmp-stale-claim");
    const cwd = join(home, "stale-claim");
    mkdirSync(registry, { recursive: true });
    mkdirSync(projects, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const nativeId = "stale-claim-native";
    const transcript = join(projects, `${nativeId}.jsonl`);
    writeFileSync(
      transcript,
      [
        { type: "user", timestamp: "2026-11-12T12:00:00Z", message: { content: "hi" } },
        {
          type: "assistant",
          timestamp: "2026-11-12T12:00:05Z",
          message: {
            id: "msg-stale",
            model: "claude-opus-5-5",
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    // The registry still says busy, but the process is gone and nothing has been
    // written for a minute: the cached claim the chat would trust is stale.
    writeFileSync(
      join(registry, "1.json"),
      JSON.stringify({
        pid: 2_000_000_000,
        sessionId: nativeId,
        cwd,
        status: "busy",
        startedAt: Date.now() - 120_000,
        updatedAt: Date.now() - 90_000,
      }),
    );
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-stale-claim",
        backend: "claude",
        mode: "direct",
        status: "running",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: nativeId,
        cwd,
        transcript_path: transcript,
        last_activity_at: new Date(Date.now() - 90_000),
      })
      .run();
    const created = await request("/chat/threads", { sourceSessionId: "source-stale-claim" });
    const thread = (await created.json()) as ChatThread;
    const state = (await (await request(`/chat/threads/${thread.id}/session`)).json()) as {
      live: { status: string } | null;
    };
    expect(state.live?.status).toBe("stopped");
    // The row settles for the session list and notifications too, not just this chat.
    const row = await getDb().query.gateway_sessions.findFirst({
      where: eq(gateway_sessions.id, "source-stale-claim"),
    });
    expect(row?.status).toBe("stopped");
  });

  for (const agent of ["claude", "opencode"] as const) {
    test(`should not report a ${agent} session as running once its chat turn completed`, async () => {
      const originalBackend = createBackend(agent);
      registerBackend(agent, () => ({
        ...originalBackend,
        preflight: async () => ({ ok: true }),
        startSession: async (opts) => session({ id: null, opts }),
        resumeSession: async (id, opts) => session({ id, opts }),
      }));
      const nativeId = `turn-end-${agent}`;
      resultIdentity = nativeId;
      try {
        const first = await turn({
          agent,
          messages: [{ role: "user", content: "Reply with exactly: alpha" }],
        });
        const opened = first.events.find((event) => event.type === "thread");
        if (opened?.type !== "thread") throw new Error("Missing thread");
        getDb()
          .insert(gateway_sessions)
          .values({
            id: `source-turn-end-${agent}`,
            backend: agent,
            mode: "direct",
            status: "running",
            chat_id: LIVE_CHAT_ID,
            runtime_session_id: nativeId,
            cwd: home,
            last_activity_at: new Date(Date.now() - 1_000),
          })
          .run();
        const state = (await (
          await request(`/chat/threads/${opened.thread.id}/session`)
        ).json()) as { running: boolean; live: { status: string } | null };
        expect(state.running).toBe(false);
        expect(state.live?.status).not.toBe("running");
        const followUp = await turn({
          threadId: opened.thread.id,
          messages: [{ role: "user", content: "Reply with exactly: beta" }],
        });
        expect(followUp.response.status).toBe(200);
        const stored = ChatThreadSchema.parse(
          await (await request(`/chat/threads/${opened.thread.id}`)).json(),
        );
        const sent = stored.messages.filter((entry) => entry.role === "user");
        expect(sent.map((entry) => entry.content)).toEqual([
          "Reply with exactly: alpha",
          "Reply with exactly: beta",
        ]);
        expect(sent.every((entry) => !entry.deliveries?.length)).toBe(true);
        await Bun.sleep(1_100);
        getDb()
          .update(gateway_sessions)
          .set({ status: "running", last_activity_at: new Date() })
          .where(eq(gateway_sessions.id, `source-turn-end-${agent}`))
          .run();
        await Bun.sleep(1_100);
        const configured = await app.request(`/api/chat/threads/${opened.thread.id}/config`, {
          method: "PATCH",
          headers: AUTH,
          body: JSON.stringify({ agentOptions: {} }),
        });
        expect(configured.status).toBe(200);
        const resumed = (await (
          await request(`/chat/threads/${opened.thread.id}/session`)
        ).json()) as { live: { status: string } | null };
        expect(resumed.live?.status).toBe("running");
      } finally {
        registerBackend(agent, () => originalBackend);
        resultIdentity = undefined;
        calls.length = 0;
      }
    });
  }

  test("should trust a fresh running claim without probing the native store", async () => {
    const registry = join(home, ".claude", "sessions");
    const projects = join(home, ".claude", "projects", "-tmp-fresh-claim");
    const cwd = join(home, "fresh-claim");
    mkdirSync(registry, { recursive: true });
    mkdirSync(projects, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const nativeId = "fresh-claim-native";
    const transcript = join(projects, `${nativeId}.jsonl`);
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-12T12:00:00Z",
        message: { content: "hi" },
      }),
    );
    writeFileSync(
      join(registry, "2.json"),
      JSON.stringify({
        pid: 2_000_000_000,
        sessionId: nativeId,
        cwd,
        status: "busy",
        startedAt: Date.now() - 5_000,
        updatedAt: Date.now(),
      }),
    );
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-fresh-claim",
        backend: "claude",
        mode: "direct",
        status: "running",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: nativeId,
        cwd,
        transcript_path: transcript,
        last_activity_at: new Date(),
      })
      .run();
    const thread = (await (
      await request("/chat/threads", { sourceSessionId: "source-fresh-claim" })
    ).json()) as ChatThread;
    const state = (await (await request(`/chat/threads/${thread.id}/session`)).json()) as {
      live: { status: string } | null;
    };
    // Recent activity supports the claim; the watcher's own liveness watch owns
    // settling it, so the chat read stays cheap and does not list the native store.
    expect(state.live?.status).toBe("running");
    const row = await getDb().query.gateway_sessions.findFirst({
      where: eq(gateway_sessions.id, "source-fresh-claim"),
    });
    expect(row?.status).toBe("running");
  });

  test("should keep the running claim when the native listing omits the session", async () => {
    // A listing can truncate (OpenCode caps at 500 rows) or skip an unreadable
    // registry file; absence is not proof the session ended, so the probe must
    // keep the claim and leave absence to the watcher's own sync.
    const cwd = join(home, "omitted-claim");
    mkdirSync(cwd, { recursive: true });
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-omitted-claim",
        backend: "claude",
        mode: "direct",
        status: "running",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "omitted-claim-native",
        cwd,
        transcript_path: null,
        last_activity_at: new Date(Date.now() - 90_000),
      })
      .run();
    const thread = (await (
      await request("/chat/threads", { sourceSessionId: "source-omitted-claim" })
    ).json()) as ChatThread;
    const state = (await (await request(`/chat/threads/${thread.id}/session`)).json()) as {
      live: { status: string } | null;
    };
    expect(state.live?.status).toBe("running");
    const row = await getDb().query.gateway_sessions.findFirst({
      where: eq(gateway_sessions.id, "source-omitted-claim"),
    });
    expect(row?.status).toBe("running");
  });

  test("resumes native identity and stale status while rejecting real owners, unsupported and missing sources", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    const transcript = join(home, "native.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Earlier native history" }],
        },
      })}\n`,
    );
    for (const [id, backend, status, native] of [
      ["source-ended", "codex", "stopped", "discovered-native"],
      ["source-running", "codex", "running", "discovered-running"],
      ["source-other", "cursor", "stopped", "discovered-native"],
    ] as const)
      getDb()
        .insert(gateway_sessions)
        .values({
          id,
          backend,
          mode: "direct",
          status,
          chat_id: LIVE_CHAT_ID,
          runtime_session_id: native,
          cwd: home,
          transcript_path: transcript,
          title: id,
        })
        .run();
    expect((await request("/chat/threads", { sourceSessionId: "source-running" })).status).toBe(
      200,
    );
    for (const [id, pid, status] of [
      ["claude-owned", process.pid, "running"],
      ["claude-open-idle", process.pid, "idle"],
      ["claude-stale", 2147483647, "idle"],
    ] as const) {
      getDb()
        .insert(gateway_sessions)
        .values({
          id,
          backend: "claude",
          mode: "direct",
          status,
          pid,
          chat_id: LIVE_CHAT_ID,
          runtime_session_id: id,
          cwd: home,
        })
        .run();
    }
    const ownedResponse = await request("/chat/threads", { sourceSessionId: "claude-owned" });
    expect(ownedResponse.status).toBe(200);
    const ownedThread = (await ownedResponse.json()) as ChatThread;
    const staleResponse = await request("/chat/threads", { sourceSessionId: "claude-stale" });
    expect(staleResponse.status).toBe(200);
    const staleThread = (await staleResponse.json()) as ChatThread;
    getSqlite()
      .query("UPDATE gateway_sessions SET pid = ?, status = 'running' WHERE id = ?")
      .run(process.pid, "claude-stale");
    const apiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY ||= "orc-test-placeholder";
    const nowOwned = await turn({
      threadId: staleThread.id,
      messages: [{ role: "user", content: "Do not overlap owners" }],
    }).finally(() => {
      if (apiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = apiKey;
    });
    expect(nowOwned.events).toContainEqual({
      type: "error",
      message:
        "This session is running a turn in its original agent. Wait for it to finish, or use Terminal.",
    });
    const idleOpen = (await (
      await request("/chat/threads", { sourceSessionId: "claude-open-idle" })
    ).json()) as ChatThread;
    const originalClaude = createBackend("claude");
    const resumed: string[] = [];
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => session({ id: null, opts }),
      resumeSession: async (id, opts) => {
        resumed.push(id);
        return session({ id, opts });
      },
    }));
    let idleTurn: Awaited<ReturnType<typeof turn>>, stillOwned: Awaited<ReturnType<typeof turn>>;
    try {
      idleTurn = await turn({
        threadId: idleOpen.id,
        messages: [{ role: "user", content: "Continue an idle open conversation" }],
      });
      stillOwned = await turn({
        threadId: ownedThread.id,
        messages: [{ role: "user", content: "Do not take over an open agent" }],
      });
    } finally {
      registerBackend("claude", () => originalClaude);
    }
    expect(resumed).toEqual(["claude-open-idle"]);
    expect(idleTurn.events).not.toContainEqual({
      type: "error",
      message:
        "This session is running a turn in its original agent. Wait for it to finish, or use Terminal.",
    });
    expect(stillOwned.events).toContainEqual({
      type: "error",
      message:
        "This session is running a turn in its original agent. Wait for it to finish, or use Terminal.",
    });
    expect((await request("/chat/threads", { sourceSessionId: "source-other" })).status).toBe(400);
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "source-cursor-cli",
        backend: "cursor-agent",
        mode: "direct",
        status: "stopped",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "native-cursor",
        cwd: home,
      })
      .run();
    const cursorResume = await request("/chat/threads", { sourceSessionId: "source-cursor-cli" });
    expect(cursorResume.status).toBe(400);
    expect(await cursorResume.text()).toContain("separate session stores");
    expect((await request("/chat/threads", { sourceSessionId: "missing" })).status).toBe(404);
    const prepared = (await (
      await request("/chat/threads", { sourceSessionId: "source-ended" })
    ).json()) as ChatThread;
    expect(prepared.runtimeId).toBe("discovered-native");
    expect(prepared.cwd).toBe(home);
    expect(prepared.messages[0]?.content).toContain("Earlier native history");
    await turn({
      threadId: prepared.id,
      messages: [{ role: "user", content: "continue native work" }],
    });
    expect(calls[calls.length - 1]).toMatchObject({
      id: "discovered-native",
      opts: { cwd: home },
      prompt: "continue native work",
    });
    failResume = true;
    const count = calls.length;
    // A provider that lost the session no longer bricks the chat: the turn
    // continues on a fresh session seeded with the stored transcript, and the
    // recovery is recorded on the thread.
    const recovered = await turn({
      threadId: prepared.id,
      messages: [{ role: "user", content: "continue after a lost session" }],
    });
    failResume = false;
    expect(recovered.events).not.toContainEqual({
      type: "error",
      message: "Native resume rejected",
    });
    expect(calls.length).toBe(count + 1);
    expect(calls[calls.length - 1]?.prompt).toContain("[ORC recovery]");
    expect(calls[calls.length - 1]?.prompt).toContain("continue native work");
    // The handoff is visible in the transcript, not only in the prompt.
    expect(
      recovered.events.some(
        (event) => event.type === "system_status" && event.text.includes("fresh session"),
      ),
    ).toBe(true);
    const handedOff = (await (await request(`/chat/threads/${prepared.id}`)).json()) as ChatThread;
    expect(handedOff.recovery?.mode).toBe("transcript_handoff");
    expect(handedOff.runtimeId).not.toBe("discovered-native");
  });

  test("a resumed Claude source is not blocked by the agent process ORC itself runs for the chat", async () => {
    getDb()
      .insert(bridge_chats)
      .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
      .onConflictDoNothing()
      .run();
    getDb()
      .insert(gateway_sessions)
      .values({
        id: "claude-orc-resident",
        backend: "claude",
        mode: "direct",
        status: "idle",
        chat_id: LIVE_CHAT_ID,
        runtime_session_id: "claude-orc-resident",
        cwd: home,
      })
      .run();
    const thread = (await (
      await request("/chat/threads", { sourceSessionId: "claude-orc-resident" })
    ).json()) as ChatThread;
    const provider = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    const markSourceRunning = (pid: number) =>
      getSqlite()
        .query("UPDATE gateway_sessions SET pid = ?, status = 'running' WHERE id = ?")
        .run(pid, "claude-orc-resident");
    let hang = false;
    let sent: (() => void) | undefined;
    const prompts: string[] = [];
    const fake = (id: string): AgentSession => {
      let release: (() => void) | undefined;
      const released = new Promise<void>((done) => (release = done));
      let live = true;
      return {
        id: "orc-resident-fixture",
        systemPromptOnce: true,
        capabilities: CODEX_CAPABILITIES,
        reusable: true,
        processIds: () => [provider.pid],
        send: async (prompt) => {
          prompts.push(prompt);
          sent?.();
        },
        respondPermission: () => {},
        interrupt: async () => release?.(),
        alive: () => live,
        close: async () => {
          live = false;
          release?.();
        },
        async *events(): AsyncIterable<AgentEvent> {
          if (hang) {
            await released;
            return;
          }
          yield { type: "text", data: "ok" };
          yield { type: "result", data: { runtimeSessionId: id } };
        },
      };
    };
    const originalClaude = createBackend("claude");
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => ({ ok: true }),
      startSession: async () => fake("claude-orc-resident"),
      resumeSession: async (id) => fake(id),
    }));
    const ownerError: ChatEvent = {
      type: "error",
      message:
        "This session is running a turn in its original agent. Wait for it to finish, or use Terminal.",
    };
    try {
      const first = await turn({
        threadId: thread.id,
        messages: [{ role: "user", content: "first turn" }],
      });
      expect(first.events).not.toContainEqual(ownerError);
      markSourceRunning(provider.pid);
      const queued = await turn({
        threadId: thread.id,
        messages: [{ role: "user", content: "queued while running" }],
      });
      expect(queued.events).not.toContainEqual(ownerError);
      expect(prompts.at(-1)).toContain("queued while running");

      hang = true;
      const started = new Promise<void>((done) => (sent = done));
      const live = await request("/chat/stream", {
        threadId: thread.id,
        messages: [{ role: "user", content: "long job" }],
      });
      expect(live.status).toBe(200);
      const drained = live.text();
      await started;
      hang = false;
      const pushed = await turn({
        threadId: thread.id,
        messages: [{ role: "user", content: "interrupt and send" }],
        confirmBusy: true,
      });
      await drained;
      expect(pushed.response.status).toBe(200);
      expect(pushed.events).not.toContainEqual(ownerError);
      expect(prompts.at(-1)).toContain("interrupt and send");

      markSourceRunning(process.pid);
      const external = await turn({
        threadId: thread.id,
        messages: [{ role: "user", content: "external owner" }],
      });
      expect(external.events).toContainEqual(ownerError);
    } finally {
      registerBackend("claude", () => originalClaude);
      provider.kill();
      await provider.exited;
    }
  });

  test("rejects a stale stopped record when the Codex writer is still owned", async () => {
    const child = Bun.spawn(
      ["bun", join(import.meta.dir, "../../scripts/verify-codex-silent-exit.ts"), "--resume-only"],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20000 },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(stderr || stdout);
    expect(stderr).toContain("End the original agent session before resuming it in chat.");
    expect(stdout).toContain(
      "stopped Codex record rejects a held writer, resumes after release and blocks re-acquisition",
    );
    // Waits on a Bun child process, which alone can take seconds on Windows.
  }, 30_000);
  test("starts a chat without a chosen folder in the home folder, not the server's working directory", async () => {
    const original = process.cwd();
    process.chdir("/");
    const originalClaude = createBackend("claude");
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => session({ id: null, opts }),
      resumeSession: async (id, opts) => session({ id, opts }),
    }));
    try {
      const started = await turn({
        agent: "claude",
        messages: [{ role: "user", content: "Start without choosing a folder" }],
      });
      const opened = started.events.find((event) => event.type === "thread");
      if (opened?.type !== "thread") throw new Error("Missing Claude thread");
      expect(opened.thread.cwd).toBe(userHome());
    } finally {
      registerBackend("claude", () => originalClaude);
      process.chdir(original);
    }
  });
  test("requires auth, validates shapes and denies unknown conversations and permission requests", async () => {
    for (const [path, body] of [
      ["/chat/threads", undefined],
      ["/chat/stream", { messages: [{ role: "user", content: "x" }] }],
      [
        "/chat/runs/00000000-0000-4000-8000-000000000000/permission",
        { requestId: "x", decision: "approved" },
      ],
    ] as const)
      expect((await request(path, body, false)).status).toBe(401);
    for (const body of [
      { messages: [null] },
      { messages: [{ role: "user", content: {} }] },
      { messages: [{ role: "user", content: "x" }], model: "--help" },
      { messages: [{ role: "user", content: "x" }], sourceSessionId: "arbitrary-native" },
    ])
      expect((await request("/chat/stream", body)).status).toBe(400);
    expect((await request("/chat/threads/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect(
      (
        await request("/chat/runs/00000000-0000-4000-8000-000000000000/permission", {
          requestId: "missing",
          decision: "approved",
        })
      ).status,
    ).toBe(409);
  });

  test("a provider cannot silently replace a resumed conversation identity", async () => {
    const started = await turn({ messages: [{ role: "user", content: "keep this identity" }] });
    const opened = started.events[0];
    if (opened?.type !== "thread") throw new Error("No thread");
    resultIdentity = "different-native-session";
    const resumed = await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "resume without forking" }],
    });
    resultIdentity = undefined;
    expect(
      resumed.events.some(
        (event) => event.type === "error" && event.message.includes("different session"),
      ),
    ).toBe(true);
    expect(
      ((await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread).runtimeId,
    ).toBe("native-fixture");
  });
  test("should validate question replies, reject stale responses and preserve explicit access settings", async () => {
    waitQuestion = true;
    const response = await request("/chat/stream", {
      permissionMode: "bypassPermissions",
      messages: [{ role: "user", content: "wait for an answer" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    try {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"question_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended before question");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const path = `/chat/runs/${opened.runId}/answer`;
      const inbox = (await (await request("/human-requests")).json()) as {
        input: { origin: { chat_thread_id?: string; session_title?: string } };
      }[];
      expect(
        inbox.some(
          (entry) =>
            entry.input.origin.chat_thread_id === opened.thread.id &&
            entry.input.origin.session_title === "wait for an answer",
        ),
      ).toBe(true);
      expect(
        (await request(path, { requestId: "question-1", answers: { choice: ["Blue"] } }, false))
          .status,
      ).toBe(401);
      expect(
        (await request(path, { requestId: "wrong", answers: { choice: ["Blue"] } })).status,
      ).toBe(409);
      expect(
        (await request(path, { requestId: "question-1", answers: { wrong: ["Blue"] } })).status,
      ).toBe(400);
      expect(
        (await request(path, { requestId: "question-1", answers: { choice: [""] } })).status,
      ).toBe(400);
      expect(
        (await request(path, { requestId: "question-1", answers: { choice: ["Blue"] } })).status,
      ).toBe(200);
      while (!(await reader.read()).done) {
        /* drain resumed turn */
      }
      expect(questionAnswers).toEqual({ choice: ["Blue"] });
      expect(
        (await request(path, { requestId: "question-1", answers: { choice: ["Blue"] } })).status,
      ).toBe(409);
      expect(calls.at(-1)?.opts).toMatchObject({
        interactive: true,
        permissionMode: "bypassPermissions",
      });
      const saved = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(saved.config.permissionMode).toBe("bypassPermissions");
      expect(JSON.stringify(saved.messages)).not.toContain('"choice"');
    } finally {
      waitQuestion = false;
      reader.releaseLock();
    }
  });

  test("should stop a silent turn after the idle limit and report why", async () => {
    const restore = setChatTurnLimits({ idleMs: 250, recheckMs: 50, hardMs: 60_000 });
    hangTurn = "silent";
    try {
      const started = Date.now();
      const result = await turn({ messages: [{ role: "user", content: "go quiet" }] });
      expect(result.response.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(
        result.events.some(
          (event) => event.type === "error" && event.message.includes("without agent activity"),
        ),
      ).toBe(true);
      const opened = result.events.find((event) => event.type === "thread") as Extract<
        ChatEvent,
        { type: "thread" }
      >;
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      const last = saved.messages.at(-1);
      expect(last?.turn?.outcome).toBe("failed");
      // The reason survives a reload inside the turn's folded activity.
      expect(JSON.stringify(last?.activity ?? null)).toContain("without agent activity");
    } finally {
      hangTurn = undefined;
      restore();
    }
  });

  test("should keep a failed turn's agent error on the turn and the session status", async () => {
    failedTurn = true;
    try {
      const result = await turn({ messages: [{ role: "user", content: "hit the quota" }] });
      const opened = result.events.find((event) => event.type === "thread") as Extract<
        ChatEvent,
        { type: "thread" }
      >;
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(saved.messages.at(-1)?.turn).toMatchObject({
        outcome: "failed",
        error: "usage limit reached",
      });
      const status = (await (
        await request(`/sessions/live/${opened.thread.id}/status`)
      ).json()) as { status: string; start_error: string | null; last_message: string | null };
      expect(status).toMatchObject({
        status: "failed",
        start_error: "usage limit reached",
        last_message: "usage limit reached",
      });
    } finally {
      failedTurn = false;
    }
  });

  test("should keep a turn with a running tool call until the hard limit", async () => {
    const restore = setChatTurnLimits({ idleMs: 200, recheckMs: 50, hardMs: 900 });
    hangTurn = "tool";
    try {
      const started = Date.now();
      const result = await turn({ messages: [{ role: "user", content: "run a long build" }] });
      // The idle limit must not kill an in-flight tool call; the hard limit does.
      expect(Date.now() - started).toBeGreaterThanOrEqual(850);
      expect(
        result.events.some(
          (event) => event.type === "error" && event.message.includes("stopped after running"),
        ),
      ).toBe(true);
    } finally {
      hangTurn = undefined;
      restore();
    }
  });

  test("should keep a turn with a running subagent past the idle limit until the hard limit", async () => {
    const restore = setChatTurnLimits({ idleMs: 200, recheckMs: 50, hardMs: 900 });
    hangTurn = "subagent";
    try {
      const started = Date.now();
      const result = await turn({
        messages: [{ role: "user", content: "delegate a long review" }],
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(850);
      expect(
        result.events.some(
          (event) => event.type === "error" && event.message.includes("stopped after running"),
        ),
      ).toBe(true);
    } finally {
      hangTurn = undefined;
      restore();
    }
  });

  test("a busy session refuses an unconfirmed push and takes over on a confirmed one", async () => {
    const restore = setChatTurnLimits({ confirmBusyGraceMs: 5_000 });
    // The turn blocks on an approval with its native identity already pinned.
    waitPermission = true;
    let cancelReader: (() => Promise<void>) | undefined;
    try {
      const first = await request("/chat/stream", {
        messages: [{ role: "user", content: "long job" }],
      });
      expect(first.status).toBe(200);
      const reader = first.body?.getReader();
      if (!reader) throw new Error("missing stream");
      cancelReader = () => reader.cancel().catch(() => {});
      const decoder = new TextDecoder();
      let buffer = "";
      let threadId: string | undefined;
      while (!threadId) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value);
        for (const line of buffer.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5)) as ChatEvent;
          if (event.type === "thread") threadId = event.thread.id;
        }
      }
      expect(threadId).toBeDefined();
      // Wait until the live turn has pinned its native identity, so the push has
      // a session to resume instead of a fresh start.
      // (activeTurns also holds the native key once the first event flows, so
      // only the pin is asserted here, not the key count.)
      let stored: ChatThread | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        stored = (await (await request(`/chat/threads/${threadId}`)).json()) as ChatThread;
        if (stored.runtimeId) break;
        await Bun.sleep(20);
      }
      // Assert the pin here: without it the confirmed push starts a fresh
      // session, and the failure would surface later as a misleading id diff.
      expect(stored?.runtimeId).toBe("early-native-fixture");

      // Unconfirmed: the client's queue contract — a plain SESSION_BUSY it can
      // recognize — and the turn keeps running.
      const refused = await request("/chat/stream", {
        threadId,
        messages: [{ role: "user", content: "push in" }],
      });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toBe(
        "This session is already responding.",
      );

      // Confirmed: the live turn is stopped and this send resumes the same native
      // session instead of opening a second one.
      waitPermission = false;
      const takenOver = await turn({
        threadId,
        messages: [{ role: "user", content: "push in" }],
        confirmBusy: true,
      });
      expect(takenOver.response.status).toBe(200);
      expect(calls[calls.length - 1]?.id).toBe("early-native-fixture");
      expect(takenOver.events.some((event) => event.type === "error")).toBe(false);
      // The stopped turn's record is not lost: it was finalized and saved before
      // the new turn claimed the thread, and its assistant message stays above
      // the pushed message.
      const afterTakeover = (await (
        await request(`/chat/threads/${threadId}`)
      ).json()) as ChatThread;
      const assistants = afterTakeover.messages.filter((entry) => entry.role === "assistant");
      expect(assistants.length).toBe(2);
      expect(assistants[0]?.turn?.outcome).toBe("stopped");
      const lastUser = [...afterTakeover.messages].reverse().find((entry) => entry.role === "user");
      expect(lastUser?.content).toBe("push in");
      expect(afterTakeover.runtimeId).toBe("early-native-fixture");
      // The stopped turn released the thread: the next test starts with no run.
      for (let attempt = 0; attempt < 100 && activeTurns.size > 0; attempt++) await Bun.sleep(20);
      expect(activeTurns.size).toBe(0);
    } finally {
      waitPermission = false;
      await cancelReader?.();
      calls.length = 0;
      restore();
    }
  });

  test("a daemon drain stops the live turn and keeps its pinned session", async () => {
    const restore = setChatTurnLimits({ shutdownWaitMs: 50, shutdownStopMs: 2_000 });
    waitPermission = true;
    let cancelReader: (() => Promise<void>) | undefined;
    try {
      const first = await request("/chat/stream", {
        messages: [{ role: "user", content: "long job" }],
      });
      expect(first.status).toBe(200);
      const reader = first.body?.getReader();
      if (!reader) throw new Error("missing stream");
      cancelReader = () => reader.cancel().catch(() => {});
      const decoder = new TextDecoder();
      let buffer = "";
      let threadId: string | undefined;
      while (!threadId) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value);
        for (const line of buffer.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5)) as ChatEvent;
          if (event.type === "thread") threadId = event.thread.id;
        }
      }
      expect(threadId).toBeDefined();
      let stored: ChatThread | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        stored = (await (await request(`/chat/threads/${threadId}`)).json()) as ChatThread;
        if (stored.runtimeId) break;
        await Bun.sleep(20);
      }
      const pinned = stored?.runtimeId;
      if (!pinned) throw new Error("the live turn did not pin its native session");

      // A daemon stop drains the live turn instead of leaving its lease running.
      await drainChatTurns();

      const drained = (await (await request(`/chat/threads/${threadId}`)).json()) as ChatThread;
      expect(drained.turn?.status).not.toBe("running");
      // The identity the turn resumed survives the drain: the next send continues
      // that native session rather than starting a second conversation.
      expect(drained.runtimeId).toBe(pinned);
      for (let attempt = 0; attempt < 100 && activeTurns.size > 0; attempt++) await Bun.sleep(20);
      expect(activeTurns.size).toBe(0);
    } finally {
      waitPermission = false;
      await cancelReader?.();
      calls.length = 0;
      restore();
    }
  });

  test("should not stop a turn that waits for an answer past the idle limit", async () => {
    const restore = setChatTurnLimits({ idleMs: 200, recheckMs: 50, hardMs: 60_000 });
    waitQuestion = true;
    const response = await request("/chat/stream", {
      messages: [{ role: "user", content: "wait for me" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    try {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"question_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended before question");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      // Stay well past the idle limit while the question is pending.
      await Bun.sleep(600);
      expect(
        (
          await request(`/chat/runs/${opened.runId}/answer`, {
            requestId: "question-1",
            answers: { choice: ["Blue"] },
          })
        ).status,
      ).toBe(200);
      let part = await reader.read();
      while (!part.done) {
        text += decoder.decode(part.value);
        part = await reader.read();
      }
      text += decoder.decode();
      expect(text).toContain("Hello from the native session");
      expect(text).not.toContain("without agent activity");
    } finally {
      waitQuestion = false;
      reader.releaseLock();
      restore();
    }
  });

  for (const scenario of ["private", "many options"] as const) {
    test(`shows a safe chat notice for ${scenario} without blocking the native answer`, async () => {
      waitQuestion = true;
      secretQuestion = scenario === "private";
      manyOptions = scenario === "many options";
      const response = await request("/chat/stream", {
        messages: [{ role: "user", content: `question ${scenario}` }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No stream");
      try {
        let text = "";
        const decoder = new TextDecoder();
        while (!text.includes('"question_request"')) {
          const part = await reader.read();
          if (part.done) throw new Error("Ended before question");
          text += decoder.decode(part.value);
        }
        const opened = text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
        expect((await request("/chat/waiting", undefined, false)).status).toBe(401);
        const waiting = (await (await request("/chat/waiting")).json()) as {
          waiting: { thread_id: string; kind: string }[];
        };
        expect(waiting.waiting).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ thread_id: opened.thread.id, kind: "question" }),
          ]),
        );
        expect(JSON.stringify(waiting)).not.toContain("Choose a color");
        expect(
          (
            (await (await request("/human-requests")).json()) as {
              input: { origin: { chat_thread_id?: string } };
            }[]
          ).some(
            (entry: { input: { origin: { chat_thread_id?: string } } }) =>
              entry.input.origin.chat_thread_id === opened.thread.id,
          ),
        ).toBe(false);
        expect(
          (
            await request(`/chat/runs/${opened.runId}/answer`, {
              requestId: "question-1",
              answers: { choice: ["Blue"] },
            })
          ).status,
        ).toBe(200);
        while (!(await reader.read()).done) {}
        expect(
          (
            (await (await request("/chat/waiting")).json()) as { waiting: { thread_id: string }[] }
          ).waiting.some((entry: { thread_id: string }) => entry.thread_id === opened.thread.id),
        ).toBe(false);
      } finally {
        waitQuestion = false;
        secretQuestion = false;
        manyOptions = false;
        reader.releaseLock();
      }
    });
  }

  test("permissions can be loosened while the agent is responding and are kept", async () => {
    waitPermission = true;
    decision = undefined;
    const response = await request("/chat/stream", {
      messages: [{ role: "user", content: "wait for approval" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes('"permission_request"')) {
      const part = await reader.read();
      if (part.done) throw new Error("Ended before permission");
      text += decoder.decode(part.value);
    }
    const opened = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)))
      .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
    const path = `/chat/runs/${opened.runId}/permission-mode`;
    expect((await request(path, { mode: "yolo" })).status).toBe(400);
    const changed = await request(path, { mode: "bypassPermissions" });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as ChatThread).config.permissionMode).toBe("bypassPermissions");
    expect(liveMode).toBe("bypassPermissions");
    while (!(await reader.read()).done) {
      /* the pending approval was granted by the new mode */
    }
    reader.releaseLock();
    expect(decision as string | undefined).toBe("approved");
    const saved = (await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread;
    expect(saved.config.permissionMode).toBe("bypassPermissions");
    expect((await request(path, { mode: "default" })).status).toBe(409);
    waitPermission = false;
  });

  test("a model selected during a turn persists and applies to the next turn", async () => {
    waitPermission = true;
    const response = await request("/chat/stream", {
      model: "first-model",
      messages: [{ role: "user", content: "Wait for approval" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    try {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"type":"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended before permission");
        text += decoder.decode(part.value, { stream: true });
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const path = `/chat/threads/${opened.thread.id}`;
      const changed = await app.request(`/api${path}/config`, {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ model: "second-model" }),
      });
      expect(changed.status).toBe(200);
      expect(ChatThreadSchema.parse(await changed.json()).config.model).toBe("second-model");
      expect(calls.at(-1)?.opts.model).toBe("first-model");
      await request(`/chat/runs/${opened.runId}/permission-mode`, { mode: "bypassPermissions" });
      while (!(await reader.read()).done) {}
      const saved = ChatThreadSchema.parse(await (await request(path)).json());
      expect(saved.config.model).toBe("second-model");
      expect(saved.messages.findLast((entry) => entry.role === "assistant")?.model).toBe(
        "first-model",
      );
      waitPermission = false;
      const next = await turn({
        threadId: saved.id,
        messages: [{ role: "user", content: "Use the selected model" }],
      });
      expect(next.response.status).toBe(200);
      expect(calls.at(-1)?.opts.model).toBe("second-model");
    } finally {
      waitPermission = false;
      await reader.cancel();
      reader.releaseLock();
    }
  });

  test("a send in a mode the agent does not offer is rejected by name", async () => {
    const before = calls.length;
    const response = await request("/chat/stream", {
      agent: "opencode",
      permissionMode: "auto",
      messages: [{ role: "user", content: "decide for me" }],
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain(
      'the "auto" permission mode',
    );
    expect(calls.length).toBe(before);
  });

  test("a settings save failure does not loosen a pending permission", async () => {
    waitPermission = true;
    liveMode = undefined;
    const response = await request("/chat/stream", {
      messages: [{ role: "user", content: "fail-mode-save" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    try {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended before permission");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      getSqlite().exec(
        "CREATE TEMP TRIGGER fail_mode_save BEFORE UPDATE ON chat_threads WHEN NEW.title = 'fail-mode-save' AND json_extract(NEW.data, '$.config.permissionMode') = 'bypassPermissions' BEGIN SELECT RAISE(FAIL, 'fixture mode save failure'); END",
      );
      expect(
        (await request(`/chat/runs/${opened.runId}/permission-mode`, { mode: "bypassPermissions" }))
          .status,
      ).toBe(500);
      expect(liveMode).toBeUndefined();
      const saved = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(saved.config.permissionMode).not.toBe("bypassPermissions");
      expect(
        (
          await request(`/chat/runs/${opened.runId}/permission`, {
            requestId: "permission-1",
            decision: "denied",
          })
        ).status,
      ).toBe(200);
      while (!(await reader.read()).done) {}
    } finally {
      waitPermission = false;
      reader.releaseLock();
    }
  });

  for (const answer of ["approved", "denied"] as const) {
    test(`goal review after a permission is ${answer}`, async () => {
      const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
      const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
        record: { decision: "accept" },
      });
      waitPermission = true;
      try {
        const response = await request("/chat/stream", {
          messages: [{ role: "user", content: "/goal Verify checkout after reading context." }],
        });
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No stream");
        let text = "";
        const decoder = new TextDecoder();
        while (!text.includes('"permission_request"')) {
          const part = await reader.read();
          if (part.done) throw new Error("Expected a permission request");
          text += decoder.decode(part.value);
        }
        const opened = text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "thread");
        expect(review).not.toHaveBeenCalled();
        expect(
          (
            await request(`/chat/runs/${opened.runId}/permission`, {
              requestId: "permission-1",
              decision: answer,
            })
          ).status,
        ).toBe(200);
        while (!(await reader.read()).done) {}
        reader.releaseLock();
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(review).toHaveBeenCalledTimes(answer === "approved" ? 1 : 0);
        const saved = (await (
          await request(`/chat/threads/${opened.thread.id}`)
        ).json()) as ChatThread;
        expect(saved.supervision?.status).toBe(answer === "approved" ? "accept" : "paused");
      } finally {
        waitPermission = false;
        prepare.mockRestore();
        review.mockRestore();
      }
    });
  }

  for (const [name, answer, reviews] of [
    ["answered", "Blue", 1],
    ["dismissed", CHAT_QUESTION_DISMISS_ANSWER, 0],
  ] as const) {
    test(`goal review after a question is ${name}`, async () => {
      const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
      const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
        record: { decision: "accept" },
      });
      waitQuestion = true;
      try {
        const response = await request("/chat/stream", {
          messages: [{ role: "user", content: "/goal Paint checkout in the color I choose." }],
        });
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No stream");
        let text = "";
        const decoder = new TextDecoder();
        while (!text.includes('"question_request"')) {
          const part = await reader.read();
          if (part.done) throw new Error("Expected a question");
          text += decoder.decode(part.value);
        }
        const opened = text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "thread");
        const reply = await request(`/chat/runs/${opened.runId}/answer`, {
          requestId: "question-1",
          answers: { choice: [answer] },
        });
        expect(reply.status).toBe(200);
        while (!(await reader.read()).done) {}
        reader.releaseLock();
        expect(review).toHaveBeenCalledTimes(reviews);
        const saved = (await (
          await request(`/chat/threads/${opened.thread.id}`)
        ).json()) as ChatThread;
        expect(saved.supervision?.status).toBe(reviews ? "accept" : "paused");
      } finally {
        waitQuestion = false;
        prepare.mockRestore();
        review.mockRestore();
      }
    });
  }

  describe("a goal checked by the provider", () => {
    const start = (content = "/goal Verify checkout.") =>
      turn({
        messages: [{ role: "user", content }],
        supervisorOptions: { driver: "provider" },
      });
    const threadOf = (events: ChatEvent[]) => {
      const event = events.find((event) => event.type === "thread");
      if (event?.type !== "thread") throw new Error("No thread");
      return event;
    };
    const load = async (id: string) =>
      ChatThreadSchema.parse(await (await request(`/chat/threads/${id}`)).json());
    let prepare: ReturnType<typeof spyOn>;
    let review: ReturnType<typeof spyOn>;
    beforeEach(() => {
      goalCalls.length = 0;
      nativeGoal = { status: "complete", reason: "Tests pass." };
      prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
      review = spyOn(supervisor, "reviewStop").mockResolvedValue({
        record: { decision: "accept" },
      });
    });
    afterEach(() => {
      nativeGoal = undefined;
      prepare.mockRestore();
      review.mockRestore();
    });

    test.each([
      [{ status: "complete", reason: "Tests pass." }, "accept", "accept"],
      [{ status: "blocked", reason: "No access." }, "blocked", "blocked"],
      [{ status: "limited" }, "limit", undefined],
      [{ status: "paused" }, "paused", undefined],
      [{ status: "unavailable" }, "unavailable", undefined],
    ] as const)("saves a %j outcome without an ORC review", async (update, status, decision) => {
      nativeGoal = update;
      const { events } = await start();
      const saved = await load(threadOf(events).thread.id);
      expect(goalCalls).toEqual(["Verify checkout."]);
      expect(prepare).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(saved.supervision).toMatchObject({ driver: "provider", status });
      expect(saved.messages.at(-1)?.turn?.supervisor?.decision).toBe(decision as never);
      expect(saved.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
      if (update.status === "complete") expect(saved.supervision?.progress).toBe("Tests pass.");
      if (update.status === "blocked") expect(saved.supervision?.remaining).toBe("No access.");
    });

    test("an ordinary message after an unfinished goal is paused clears it natively", async () => {
      nativeGoal = { status: "paused" };
      const { events } = await start();
      const id = threadOf(events).thread.id;
      const paused = await app.request(`/api/chat/threads/${id}/config`, {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ supervisor: false }),
      });
      expect(paused.status).toBe(200);
      await turn({ threadId: id, messages: [{ role: "user", content: "Hello" }] });
      expect(goalCalls.at(-1)).toBeNull();
      expect((await load(id)).providerGoal).toBeUndefined();
    });

    test("switching to the ORC supervisor clears the native goal and reviews the reply", async () => {
      nativeGoal = { status: "paused" };
      const { events } = await start();
      const id = threadOf(events).thread.id;
      const switched = await app.request(`/api/chat/threads/${id}/config`, {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ supervisorOptions: { driver: "orc" } }),
      });
      expect(switched.status).toBe(200);
      await turn({ threadId: id, messages: [{ role: "user", content: "/goal resume" }] });
      expect(goalCalls.at(-1)).toBeNull();
      expect(review).toHaveBeenCalledTimes(1);
      const saved = await load(id);
      expect(saved.supervision?.driver).toBe("orc");
      expect(saved.providerGoal).toBeUndefined();
    });

    test("Pause stops the running reply", async () => {
      waitPermission = true;
      interruptible = true;
      const before = interrupted;
      try {
        const response = await request("/chat/stream", {
          messages: [{ role: "user", content: "/goal Verify checkout." }],
          supervisorOptions: { driver: "provider" },
        });
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No stream");
        const decoder = new TextDecoder();
        let text = "";
        while (!text.includes('"permission_request"')) {
          const part = await reader.read();
          if (part.done) throw new Error("Expected a permission request");
          text += decoder.decode(part.value);
        }
        const { id } = threadOf(parseEvents(text.slice(0, text.lastIndexOf("\n\n")))).thread;
        const paused = await app.request(`/api/chat/threads/${id}/config`, {
          method: "PATCH",
          headers: AUTH,
          body: JSON.stringify({ supervisor: false }),
        });
        expect(paused.status).toBe(200);
        while (!(await reader.read()).done) {}
        expect(interrupted).toBe(before + 1);
        expect((await load(id)).supervision?.status).toBe("paused");
      } finally {
        waitPermission = false;
        interruptible = false;
      }
    });

    test("turning goals off leaves an ordinary reply running after a finished goal", async () => {
      const { events } = await start();
      const id = threadOf(events).thread.id;
      waitPermission = true;
      interruptible = true;
      const before = interrupted;
      try {
        const response = await request("/chat/stream", {
          threadId: id,
          messages: [{ role: "user", content: "Hello" }],
        });
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No stream");
        const decoder = new TextDecoder();
        let text = "";
        while (!text.includes('"permission_request"')) {
          const part = await reader.read();
          if (part.done) throw new Error("Expected a permission request");
          text += decoder.decode(part.value);
        }
        const { runId } = threadOf(parseEvents(text.slice(0, text.lastIndexOf("\n\n"))));
        const off = await app.request(`/api/chat/threads/${id}/config`, {
          method: "PATCH",
          headers: AUTH,
          body: JSON.stringify({ supervisor: false }),
        });
        expect(off.status).toBe(200);
        expect(interrupted).toBe(before);
        const reply = await request(`/chat/runs/${runId}/permission-mode`, {
          mode: "bypassPermissions",
        });
        expect(reply.status).toBe(200);
        while (!(await reader.read()).done) {}
        expect(interrupted).toBe(before);
      } finally {
        waitPermission = false;
        interruptible = false;
        liveMode = undefined;
      }
    });

    test("explains when the agent has no goal of its own", async () => {
      nativeGoal = undefined;
      const { events } = await start();
      expect(JSON.stringify(events)).toContain("This agent has no goal of its own");
    });
  });

  test("a goal is reviewed when a permission mode switch approves the pending request", async () => {
    const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
    const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
      record: { decision: "accept" },
    });
    waitPermission = true;
    try {
      const response = await request("/chat/stream", {
        messages: [{ role: "user", content: "/goal Read the context." }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No stream");
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Expected a permission request");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread");
      const reply = await request(`/chat/runs/${opened.runId}/permission-mode`, {
        mode: "bypassPermissions",
      });
      expect(reply.status).toBe(200);
      while (!(await reader.read()).done) {}
      reader.releaseLock();
      expect(review).toHaveBeenCalledTimes(1);
    } finally {
      waitPermission = false;
      liveMode = undefined;
      prepare.mockRestore();
      review.mockRestore();
    }
  });

  test("permission replies unblock the correct run and concurrent sends are refused", async () => {
    waitPermission = true;
    const response = await request("/chat/stream", {
      sendWhileRunning: "queue",
      messages: [{ role: "user", content: "wait for approval" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes('"permission_request"')) {
      const part = await reader.read();
      if (part.done) throw new Error("Ended before permission");
      text += decoder.decode(part.value);
    }
    const opened = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)))
      .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
    expect(
      (
        await request("/chat/stream", {
          threadId: opened.thread.id,
          messages: [{ role: "user", content: "duplicate" }],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(`/api/chat/threads/${opened.thread.id}/config`, {
          method: "PATCH",
          headers: AUTH,
          body: JSON.stringify({ agentOptions: {} }),
        })
      ).status,
    ).toBe(409);
    // The send preference changes the composer only, so it applies right away.
    expect(
      (
        await app.request(`/api/chat/threads/${opened.thread.id}/config`, {
          method: "PATCH",
          headers: AUTH,
          body: JSON.stringify({ sendWhileRunning: "steer" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(`/chat/runs/${opened.runId}/permission`, {
          requestId: "wrong",
          decision: "approved",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(`/chat/runs/${opened.runId}/permission`, {
          requestId: "permission-1",
          decision: "denied",
        })
      ).status,
    ).toBe(200);
    while (!(await reader.read()).done) {
      /* drain completed turn */
    }
    reader.releaseLock();
    expect(decision).toBe("denied");
    const saved = (await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread;
    expect(saved.config.sendWhileRunning).toBe("steer");
    expect(
      (
        await request(`/chat/runs/${opened.runId}/permission`, {
          requestId: "permission-1",
          decision: "approved",
        })
      ).status,
    ).toBe(409);
    waitPermission = false;
  });

  test("allow for session answers the same request on later turns and a denial carries its reason", async () => {
    waitPermission = true;
    const read = async (response: Response) => {
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No stream");
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes('"permission_request"') && !text.includes('"type":"session"')) {
        const part = await reader.read();
        if (part.done) break;
        text += decoder.decode(part.value);
      }
      return { reader, text };
    };
    try {
      const first = await read(
        await request("/chat/stream", { messages: [{ role: "user", content: "grant it" }] }),
      );
      const opened = first.text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      expect(
        (
          await request(`/chat/runs/${opened.runId}/permission`, {
            requestId: "permission-1",
            decision: "approved",
            feedback: "ignored",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(`/chat/runs/${opened.runId}/permission`, {
            requestId: "permission-1",
            decision: "session",
          })
        ).status,
      ).toBe(200);
      while (!(await first.reader.read()).done) {}
      expect(decision).toBe("session");
      decision = undefined;
      const second = await read(
        await request("/chat/stream", {
          threadId: opened.thread.id,
          messages: [{ role: "user", content: "again" }],
        }),
      );
      while (!(await second.reader.read()).done) {}
      expect(second.text).not.toContain('"permission_request"');
      expect<string | undefined>(decision).toBe("session");

      const other = await read(
        await request("/chat/stream", { messages: [{ role: "user", content: "deny it" }] }),
      );
      const runId = (
        other.text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>
      ).runId;
      expect(
        (
          await request(`/chat/runs/${runId}/permission`, {
            requestId: "permission-1",
            decision: "denied",
            feedback: "use bun",
          })
        ).status,
      ).toBe(200);
      while (!(await other.reader.read()).done) {}
      expect<string | undefined>(decision).toBe("denied");
      expect(decisionFeedback).toBe("use bun");

      requestAllowSession = false;
      decision = undefined;
      const guarded = await read(
        await request("/chat/stream", {
          threadId: opened.thread.id,
          messages: [{ role: "user", content: "rule-bound" }],
        }),
      );
      expect(guarded.text).toContain('"permission_request"');
      const guardedRun = (
        guarded.text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>
      ).runId;
      expect(
        (
          await request(`/chat/runs/${guardedRun}/permission`, {
            requestId: "permission-1",
            decision: "session",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(`/chat/runs/${guardedRun}/permission`, {
            requestId: "permission-1",
            decision: "approved",
          })
        ).status,
      ).toBe(200);
      while (!(await guarded.reader.read()).done) {}
    } finally {
      waitPermission = false;
      requestAllowSession = undefined;
    }
  });

  test("cancelling while awaiting permission closes the agent and expires the approval", async () => {
    waitPermission = true;
    const response = await request("/chat/stream", {
      messages: [{ role: "user", content: "cancel permission wait" }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing reader");
    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes('"permission_request"')) {
      const part = await reader.read();
      if (part.done) throw new Error("Ended early");
      text += decoder.decode(part.value);
    }
    const opened = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)))
      .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
    const previousClosed = closed;
    expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(200);
    while (!(await reader.read()).done) {
      /* wait for finally cleanup */
    }
    expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(409);
    reader.releaseLock();
    expect(closed).toBeGreaterThan(previousClosed);
    const stoppedThread = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${opened.thread.id}`)).json(),
    );
    expect(stoppedThread.messages.at(-1)?.turn?.outcome).toBe("stopped");
    expect(stoppedThread.messages.at(-1)?.turn?.durationMs).toBeGreaterThanOrEqual(0);
    expect(
      ((await (await request(`/chat/threads/${opened.thread.id}`)).json()) as ChatThread).runtimeId,
    ).toBe("early-native-fixture");
    expect(
      (
        await request(`/chat/runs/${opened.runId}/permission`, {
          requestId: "permission-1",
          decision: "approved",
        })
      ).status,
    ).toBe(409);
    waitPermission = false;
    await turn({
      threadId: opened.thread.id,
      messages: [{ role: "user", content: "continue after stopping" }],
    });
    expect(calls[calls.length - 1]?.id).toBe("early-native-fixture");
  });

  test("Stop interrupts a capable session and the next send resumes the same native session", async () => {
    interruptible = true;
    waitPermission = true;
    try {
      const response = await request("/chat/stream", {
        messages: [{ role: "user", content: "interrupt native turn" }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing reader");
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const previousInterrupted = interrupted;
      expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(200);
      while (!(await reader.read()).done) {
        /* wait for finally cleanup */
      }
      reader.releaseLock();
      // Stop used the native interrupt, not a kill; the turn ended as stopped.
      expect(interrupted).toBeGreaterThan(previousInterrupted);
      const stoppedThread = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(stoppedThread.messages.at(-1)?.turn?.outcome).toBe("stopped");
      // The terminal result is consumed even on Stop, so its native id is authoritative.
      expect(stoppedThread.runtimeId).toBe("native-fixture");
      // The next send continues the same native session instead of starting a new one.
      waitPermission = false;
      calls.length = 0;
      await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "continue after interrupt" }],
      });
      // The resumed id is the one the terminal result recorded, not the early pin.
      expect(calls[calls.length - 1]?.id).toBe("native-fixture");
    } finally {
      interruptible = false;
      waitPermission = false;
    }
  });

  test("Stop falls back to close when the backend does not advertise interrupt", async () => {
    interruptible = true;
    interruptCapability = false;
    waitPermission = true;
    try {
      const response = await request("/chat/stream", {
        messages: [{ role: "user", content: "cancel without interrupt capability" }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing reader");
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const previousInterrupted = interrupted;
      const previousClosed = closed;
      expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(200);
      while (!(await reader.read()).done) {
        /* wait for finally cleanup */
      }
      reader.releaseLock();
      // Capability gate: an interrupt method alone is not enough; Stop kills as before.
      expect(interrupted).toBe(previousInterrupted);
      expect(closed).toBeGreaterThan(previousClosed);
      const stoppedThread = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(stoppedThread.messages.at(-1)?.turn?.outcome).toBe("stopped");
    } finally {
      interruptible = false;
      interruptCapability = true;
      waitPermission = false;
    }
  });

  test("Claude steering and Stop ride the native steer/interrupt contract", async () => {
    const originalClaude = createBackend("claude");
    const claudeCapabilities = originalClaude.capabilities;
    expect(claudeCapabilities).toMatchObject({ steering: true, interrupt: true });
    interruptible = true;
    waitPermission = true;
    registerBackend("claude", () => ({
      ...originalClaude,
      preflight: async () => ({ ok: true }),
      startSession: async (opts) => {
        const call = { id: null, opts };
        calls.push(call);
        return { ...session(call), capabilities: claudeCapabilities };
      },
      resumeSession: async (id, opts) => {
        const call = { id, opts };
        calls.push(call);
        return { ...session(call), capabilities: claudeCapabilities };
      },
    }));
    try {
      const response = await request("/chat/stream", {
        agent: "claude",
        messages: [{ role: "user", content: "claude native steer and stop" }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing reader");
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const previousSteers = nativeSteers.length;
      const steered = await request(`/chat/runs/${opened.runId}/steer`, {
        input: "focus on tests",
        requestId: crypto.randomUUID(),
      });
      expect(steered.status).toBe(409);
      expect(nativeSteers.length).toBe(previousSteers);
      const previousInterrupted = interrupted;
      expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(200);
      while (!(await reader.read()).done) {
        /* wait for finally cleanup */
      }
      reader.releaseLock();
      expect(interrupted).toBeGreaterThan(previousInterrupted);
      const stoppedThread = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(stoppedThread.messages.at(-1)?.turn?.outcome).toBe("stopped");
      expect(stoppedThread.runtimeId).toBe("native-fixture");
      waitPermission = false;
      calls.length = 0;
      await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "continue after claude stop" }],
      });
      // The result's identity is the one the next turn resumes.
      expect(calls[calls.length - 1]?.id).toBe("native-fixture");
    } finally {
      registerBackend("claude", () => originalClaude);
      interruptible = false;
      waitPermission = false;
    }
  });

  test("a turn that leaves no resumable session completes cleanly and the next send starts fresh", async () => {
    noResumable = true;
    try {
      const first = await turn({
        messages: [{ role: "user", content: "run an extension command" }],
      });
      const opened = first.events.find((event) => event.type === "thread") as Extract<
        ChatEvent,
        { type: "thread" }
      >;
      // The backend said the session is not resumable; that is not an error.
      expect(first.events.some((event) => event.type === "error")).toBe(false);
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(saved.messages.at(-1)?.turn?.outcome).toBe("completed");
      // No native id was pinned, even though the session could report one.
      expect(saved.runtimeId).toBeFalsy();
      // The next send starts a fresh native session instead of resuming a missing one.
      const before = calls.length;
      const second = await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "continue" }],
      });
      expect(second.response.status).toBe(200);
      expect(calls[before]?.id).toBeNull();
      // The fresh turn establishes its own resumable session.
      expect(second.events.some((event) => event.type === "error")).toBe(false);
    } finally {
      noResumable = false;
    }
  });

  test("a stopped turn that left no resumable session can be continued with a fresh send", async () => {
    // The reported scenario: interrupting an extension-command turn (which Pi never
    // persists) must not pin a dead native id; the next send starts fresh.
    noResumable = true;
    interruptible = true;
    waitPermission = true;
    try {
      const response = await request("/chat/stream", {
        messages: [{ role: "user", content: "extension command, then stop" }],
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing reader");
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      expect((await request(`/chat/runs/${opened.runId}/cancel`, {})).status).toBe(200);
      while (!(await reader.read()).done) {
        /* wait for finally cleanup */
      }
      reader.releaseLock();
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(saved.messages.at(-1)?.turn?.outcome).toBe("stopped");
      // The terminal result (resumable:false) was consumed even though we stopped,
      // so no native id was pinned despite the session being able to report one.
      expect(saved.runtimeId).toBeFalsy();
      const before = calls.length;
      waitPermission = false;
      const next = await turn({
        threadId: opened.thread.id,
        messages: [{ role: "user", content: "continue after stop" }],
      });
      expect(next.response.status).toBe(200);
      expect(calls[before]?.id).toBeNull();
    } finally {
      noResumable = false;
      interruptible = false;
      waitPermission = false;
    }
  });

  test("a slow reader and a reattach receive compact text without crossing a tool boundary", async () => {
    const sent = Promise.withResolvers<void>();
    burst = { chunks: 5000, sent: sent.resolve };
    waitPermission = true;
    const expected = Array.from({ length: burst.chunks }, (_, i) => `Δ${i}\n`).join("");
    try {
      const first = await request("/chat/stream", {
        messages: [{ role: "user", content: "stream burst" }],
      });
      await sent.promise;
      const reader = first.body?.getReader();
      if (!reader) throw new Error("No stream");
      const decoder = new TextDecoder();
      let data = "";
      while (!data.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        data += decoder.decode(part.value, { stream: true });
      }
      const initial = parseEvents(data);
      const opened = initial.find((event) => event.type === "thread");
      if (!opened) throw new Error("No thread");
      const live = await request(`/chat/threads/${opened.thread.id}/live`);
      expect(live.status).toBe(200);
      const approved = await request(`/chat/runs/${opened.runId}/permission`, {
        requestId: "permission-1",
        decision: "approved",
      });
      expect(approved.status).toBe(200);
      const replay = parseEvents(await live.text());
      const beforeTool = replay.slice(
        0,
        replay.findIndex((event) => event.type === "tool_use"),
      );
      const chunks = beforeTool.filter((event) => event.type === "text");
      expect(chunks.map((event) => event.text).join("")).toBe(expected);
      expect(chunks.length).toBeLessThan(10);
      expect(replay.some((event) => event.type === "permission_request")).toBe(true);
      expect(replay.at(-1)?.type).toBe("done");
      const slow = initial.filter((event) => event.type === "text");
      expect(slow.map((event) => event.text).join("")).toBe(expected);
      expect(slow.length).toBeLessThan(10);
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      expect(saved.messages.at(-1)?.content).toBe(`${expected}\n\nHello from the native session`);
      await reader.cancel();
    } finally {
      waitPermission = false;
      burst = undefined;
    }
  });

  test("a turn keeps running after the browser disconnects and can be reattached", async () => {
    waitPermission = true;
    const controller = new AbortController();
    const response = await app.request("/api/chat/stream", {
      method: "POST",
      headers: AUTH,
      signal: controller.signal,
      body: JSON.stringify({ messages: [{ role: "user", content: "background turn" }] }),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    try {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"permission_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended early");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const previousClosed = closed;
      controller.abort();
      expect(closed).toBe(previousClosed);
      const listed = (await (await request("/chat/threads")).json()) as {
        threads: { id: string; running: boolean }[];
      };
      expect(listed.threads.find((thread) => thread.id === opened.thread.id)?.running).toBe(true);
      const live = await request(`/chat/threads/${opened.thread.id}/live`);
      expect(live.status).toBe(200);
      const liveReader = live.body?.getReader();
      if (!liveReader) throw new Error("No live stream");
      let replay = "";
      while (!replay.includes('"permission_request"')) {
        const part = await liveReader.read();
        if (part.done) throw new Error("Live stream ended early");
        replay += decoder.decode(part.value);
      }
      expect(replay).toContain('"type":"thread"');
      expect(
        (
          await request(`/chat/runs/${opened.runId}/permission`, {
            requestId: "permission-1",
            decision: "approved",
          })
        ).status,
      ).toBe(200);
      while (true) {
        const part = await liveReader.read();
        if (part.done) break;
        replay += decoder.decode(part.value);
      }
      expect(replay).toContain("Hello from the native session");
      expect(replay).toContain('"type":"done"');
      const saved = (await (
        await request(`/chat/threads/${opened.thread.id}`)
      ).json()) as ChatThread;
      expect(
        saved.messages.some((message) => message.content === "Hello from the native session"),
      ).toBe(true);
      expect(decision).toBe("approved");
      expect((await request(`/chat/threads/${opened.thread.id}/live`)).status).toBe(204);
    } finally {
      waitPermission = false;
      reader.releaseLock();
    }
  });

  test("database failures release workers and report unsaved responses", async () => {
    getSqlite().exec(
      "CREATE TEMP TRIGGER fail_chat_insert BEFORE INSERT ON chat_threads WHEN NEW.title = 'fail-persist' BEGIN SELECT RAISE(FAIL, 'fixture storage failure'); END",
    );
    for (let attempt = 0; attempt < 5; attempt++)
      expect(
        (await request("/chat/stream", { messages: [{ role: "user", content: "fail-persist" }] }))
          .status,
      ).toBe(500);
    getSqlite().exec(
      "CREATE TEMP TRIGGER fail_chat_update BEFORE UPDATE ON chat_threads WHEN NEW.title = 'fail-final-persist' BEGIN SELECT RAISE(FAIL, 'fixture final save failure'); END",
    );
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await turn({ messages: [{ role: "user", content: "fail-final-persist" }] });
      expect(result.response.status).toBe(200);
      expect(result.events).toContainEqual({
        type: "error",
        message:
          "This response could not be saved. The conversation up to its last saved turn is intact; send again to continue.",
      });
    }
  });
});

test("capability discovery requires auth and preserves provider/session isolation", async () => {
  expect((await request("/chat/capabilities?agent=codex", undefined, false)).status).toBe(401);
  const capabilities = await (await request("/chat/capabilities?agent=codex")).json();
  expect(capabilities).toMatchObject({
    backend: "codex-cli",
    capabilities: {
      version: 1,
      source: "adapter",
      steering: true,
      approvals: true,
      fork: true,
      rollback: false,
    },
  });
  const acpx = await (await request("/chat/capabilities?agent=gemini")).json();
  expect(acpx).toMatchObject({
    capabilities: { approvals: false, questions: false, livePermissions: false, steering: false },
  });
  const claude = await (await request("/chat/capabilities?agent=claude")).json();
  expect(claude).toMatchObject({
    backend: "claude",
    capabilities: { steering: true, interrupt: true, approvals: true, questions: true },
  });
  expect((await request("/chat/capabilities?agent=--invalid")).status).toBe(400);
});

test("steering enters the active native session and persists the message without starting another turn", async () => {
  hangTurn = "tool";
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "working" }],
  });
  if (!response.body) throw new Error("Missing response stream");
  const reader = response.body.getReader();
  let text = "";
  const decoder = new TextDecoder();
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)));
  const started = events.find((event) => event.type === "thread");
  const before = calls.length;
  const steeringId = crypto.randomUUID();
  try {
    expect(
      (
        await request(
          `/chat/runs/${started.runId}/steer`,
          { input: "focus on tests", requestId: steeringId },
          false,
        )
      ).status,
    ).toBe(401);
    expect(
      (await request(`/chat/runs/${started.runId}/steer`, { input: " ", requestId: steeringId }))
        .status,
    ).toBe(400);
    const originalPrompt = calls.at(-1)?.prompt;
    getSqlite().exec(
      "CREATE TEMP TRIGGER fail_steering_save BEFORE UPDATE ON chat_threads WHEN instr(NEW.data, 'blocked steering') > 0 BEGIN SELECT RAISE(FAIL, 'fixture steering save failure'); END",
    );
    try {
      expect(
        (
          await request(`/chat/runs/${started.runId}/steer`, {
            input: "blocked steering",
            requestId: steeringId,
          })
        ).status,
      ).toBe(500);
      expect(calls.at(-1)?.prompt).toBe(originalPrompt);
    } finally {
      getSqlite().exec("DROP TRIGGER IF EXISTS fail_steering_save");
    }
    const steered = await request(`/chat/runs/${started.runId}/steer`, {
      input: "focus on tests",
      requestId: steeringId,
    });
    expect(steered.status).toBe(200);
    expect(calls.length).toBe(before);
    expect(calls.at(-1)?.prompt).toBe("focus on tests");
    const steeringCount = nativeSteers.length;
    expect(
      (
        await request(`/chat/runs/${started.runId}/steer`, {
          input: "focus on tests",
          requestId: steeringId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(`/chat/runs/${started.runId}/steer`, {
          input: "different",
          requestId: steeringId,
        })
      ).status,
    ).toBe(409);
    expect(nativeSteers.length).toBe(steeringCount);
    const parallelId = crypto.randomUUID();
    steeringDelay = 20;
    const parallel = await Promise.all(
      [1, 2].map(() =>
        request(`/chat/runs/${started.runId}/steer`, {
          input: "parallel steering",
          requestId: parallelId,
        }),
      ),
    );
    steeringDelay = 0;
    expect(parallel.map((response) => response.status)).toEqual([200, 200]);
    expect(nativeSteers.filter((input) => input === "parallel steering")).toHaveLength(1);
    const durableId = crypto.randomUUID();
    getSqlite().exec(
      "CREATE TEMP TRIGGER fail_delivery_status BEFORE UPDATE ON chat_threads WHEN instr(NEW.data, 'durable steering') > 0 AND NOT EXISTS (SELECT 1 FROM chat_activity WHERE thread_id = NEW.id AND instr(data, 'Sending this message') > 0) BEGIN SELECT RAISE(FAIL, 'fixture delivery status failure'); END",
    );
    try {
      expect(
        (
          await request(`/chat/runs/${started.runId}/steer`, {
            input: "durable steering",
            requestId: durableId,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(`/chat/runs/${started.runId}/steer`, {
            input: "durable steering",
            requestId: durableId,
          })
        ).status,
      ).toBe(200);
      expect(nativeSteers.filter((input) => input === "durable steering")).toHaveLength(1);
      const durable = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${started.thread.id}`)).json(),
      );
      expect(durable.messages.filter((message) => message.id === durableId)).toHaveLength(1);
    } finally {
      getSqlite().exec("DROP TRIGGER IF EXISTS fail_delivery_status");
    }
    const uncertainId = crypto.randomUUID();
    steeringFailure = true;
    expect(
      (
        await request(`/chat/runs/${started.runId}/steer`, {
          input: "uncertain steering",
          requestId: uncertainId,
        })
      ).status,
    ).toBe(409);
    steeringFailure = false;
    const retried = await request(`/chat/runs/${started.runId}/steer`, {
      input: "uncertain steering",
      requestId: uncertainId,
    });
    expect(retried.status).toBe(409);
    // The text may already be in the conversation, so clients must not resend it
    // as a new turn; only a plain conflict is safe to queue.
    expect(((await retried.json()) as { code: string }).code).toBe("STEER_UNCONFIRMED");
    expect(nativeSteers.filter((input) => input === "uncertain steering")).toHaveLength(1);
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.some((m: { content: string }) => m.content === "focus on tests")).toBe(
      true,
    );
    // The unconfirmed steer keeps its place after the prose streamed before it.
    const uncertainAt = saved.messages.findIndex((message) => message.id === uncertainId);
    expect(uncertainAt).toBeGreaterThan(1);
    expect(saved.messages.filter((message) => message.id === uncertainId)).toHaveLength(1);
    expect(saved.messages[1]?.role).toBe("assistant");
    expect(
      saved.messages[uncertainAt]?.activity?.some(
        (item) => item.type === "status" && item.text.includes("Delivery unconfirmed"),
      ),
    ).toBe(true);
    await request(`/chat/runs/${started.runId}/cancel`, {});
    while (!(await reader.read()).done) {}
    expect(
      (
        await request(`/chat/runs/${started.runId}/steer`, {
          input: "too late",
          requestId: steeringId,
        })
      ).status,
    ).toBe(409);
  } finally {
    hangTurn = undefined;
    steeringFailure = false;
    steeringDelay = 0;
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("the record of a live turn follows a refused and an accepted steer, and goes once saved", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  agentPids = [4242];
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "working" }],
  });
  if (!response.body) throw new Error("Missing response stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let streamed = "";
  while (!streamed.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    streamed += decoder.decode(part.value);
  }
  const started = parseEvents(streamed).find((event) => event.type === "thread");
  if (started?.type !== "thread") throw new Error("Missing thread event");
  const steer = (input: string) =>
    request(`/chat/runs/${started.runId}/steer`, { input, requestId: crypto.randomUUID() });
  const prose = "First I will inspect the workspace.";
  try {
    steerRefused = true;
    await steer("refused");
    steerRefused = false;
    expect(readTurnJournal(started.runId)).toMatchObject({
      agentPids: [4242],
      live: { content: prose },
      sealed: [],
    });
    expect((await steer("focus on tests")).status).toBe(200);
    const recorded = readTurnJournal(started.runId);
    const messages = new ChatStore(getSqlite()).get(started.thread.id)?.messages ?? [];
    expect(recorded?.live.content).toBe("");
    expect(recorded?.sealed).toMatchObject([
      {
        message: { content: prose },
        beforeId: messages.find((message) => message.content === "focus on tests")?.id,
      },
    ]);
  } finally {
    hangTurn = undefined;
    narrateBeforeTool = false;
    steerRefused = false;
    agentPids = [];
    await request(`/chat/runs/${started.runId}/cancel`, {});
    while (!(await reader.read()).done) {}
  }
  expect(listTurnJournals()).not.toContain(started.runId);
});

async function seedInterruptedChat(nativeId: string) {
  const startedAt = Date.now() - 60_000;
  const transcript = join(home, `${nativeId}.jsonl`);
  const say = (role: "user" | "assistant", text: string) =>
    appendFileSync(
      transcript,
      `${JSON.stringify({
        type: "response_item",
        timestamp: new Date().toISOString(),
        payload: {
          type: "message",
          role,
          content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        },
      })}\n`,
    );
  say("user", "go");
  say("assistant", "ALPHA");
  say("assistant", "OMEGA");
  getDb()
    .insert(gateway_sessions)
    .values({
      id: `source-${nativeId}`,
      backend: "codex",
      mode: "direct",
      status: "stopped",
      chat_id: LIVE_CHAT_ID,
      runtime_session_id: nativeId,
      cwd: home,
      transcript_path: transcript,
    })
    .run();
  const { response, events } = await turn({
    agent: "codex",
    messages: [{ role: "user", content: "go" }],
  });
  expect(response.status).toBe(200);
  const started = events.find((event) => event.type === "thread");
  if (started?.type !== "thread") throw new Error("Missing thread event");
  const store = new ChatStore(getSqlite());
  const thread = store.get(started.thread.id);
  if (!thread) throw new Error("Missing chat");
  const runId = crypto.randomUUID();
  thread.runtimeId = nativeId;
  thread.sourceId = `source-${nativeId}`;
  thread.messages = thread.messages.slice(0, 1);
  thread.turn = {
    runId,
    startedAt,
    status: "running",
    pid: 2_147_483_647,
    host: hostname(),
    lastHeartbeatAt: startedAt,
    epoch: (thread.turn?.epoch ?? 0) + 1,
  };
  store.save(thread);
  const journal = new TurnJournal(runId, () => ({
    threadId: thread.id,
    provider: { agent: "codex", providerId: "codex" },
    live: {
      id: crypto.randomUUID(),
      role: "assistant",
      content: "ALPHA",
      timestamp: startedAt,
      activity: [],
    },
    sealed: [],
  }));
  journal.close();
  await reconcileChatTurnLeases({ db: getSqlite() });
  const contents = () => store.get(thread.id)?.messages.map((message) => message.content);
  expect(contents()).toEqual(["go", "ALPHA"]);
  const send = async (content: string) => {
    const body = { threadId: thread.id, agent: "codex", messages: [{ role: "user", content }] };
    return (await request("/chat/stream", body)).text();
  };
  return { send, contents, say };
}

async function withPreflight(
  preflight: AgentBackend["preflight"],
  run: () => Promise<void>,
): Promise<void> {
  const stub = createBackend("codex-cli");
  registerBackend("codex-cli", () => ({ ...stub, preflight }));
  try {
    await run();
  } finally {
    registerBackend("codex-cli", () => stub);
  }
}

test("a refused send during the catch-up does not cost the recovered reply", async () => {
  const chat = await seedInterruptedChat("refused-catch-up");
  const recovery = recoverInterruptedOutput({ pollMs: 20, quietMs: 1_500 });
  await withPreflight(
    async () => ({ ok: false, error: "fixture preflight failure" }),
    async () => {
      expect(await chat.send("too early")).toContain("fixture preflight failure");
    },
  );
  await recovery;
  expect(chat.contents()).toEqual(["go", "ALPHA\n\nOMEGA"]);
});

test("a send keeps the reply recovered before it and while it was prepared", async () => {
  const chat = await seedInterruptedChat("send-catch-up");
  const recovery = recoverInterruptedOutput({ pollMs: 20, quietMs: 300 });
  await withPreflight(
    async () => {
      chat.say("assistant", "LATE");
      for (let i = 0; i < 200 && !chat.contents()?.join().includes("LATE"); i++)
        await Bun.sleep(20);
      return { ok: true };
    },
    async () => void (await chat.send("next")),
  );
  await recovery;
  expect(chat.contents()).toEqual([
    "go",
    "ALPHA\n\nOMEGA\n\nLATE",
    "next",
    "Hello from the native session",
  ]);
});

test("a send that arrives first imports the missed reply itself", async () => {
  const chat = await seedInterruptedChat("first-catch-up");
  const recovery = recoverInterruptedOutput({ pollMs: 20, quietMs: 5_000 });
  await chat.send("next");
  expect(chat.contents()).toEqual([
    "go",
    "ALPHA\n\nOMEGA",
    "next",
    "Hello from the native session",
  ]);
  await recovery;
});

for (const scenario of ["plain", "secret", "dismissed"] as const) {
  test(`a ${scenario} question answer stays in the transcript in order`, async () => {
    waitQuestion = true;
    secretQuestion = scenario === "secret";
    const response = await request("/chat/stream", {
      messages: [{ role: "user", content: `answer ${scenario}` }],
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No stream");
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (!text.includes('"question_request"')) {
        const part = await reader.read();
        if (part.done) throw new Error("Ended before question");
        text += decoder.decode(part.value);
      }
      const opened = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
      const answers = {
        choice: [scenario === "dismissed" ? CHAT_QUESTION_DISMISS_ANSWER : "Blue"],
      };
      const answered = await request(`/chat/runs/${opened.runId}/answer`, {
        requestId: "question-1",
        answers,
      });
      expect(answered.status).toBe(200);
      const body = (await answered.json()) as { ok: boolean; message: ChatMessage };
      expect(body.ok).toBe(true);
      expect(body.message.role).toBe("user");
      expect(body.message.content).toBe(
        scenario === "secret"
          ? "Choose a color: (hidden)"
          : scenario === "dismissed"
            ? "Choose a color: (dismissed)"
            : "Choose a color: Blue",
      );
      // Redaction applies to the transcript only: the agent receives the raw answer.
      // Native delivery may run as an inbox background task, so assert after the drain.
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        text += decoder.decode(part.value);
      }
      expect(questionAnswers).toEqual({
        choice: [scenario === "dismissed" ? CHAT_QUESTION_DISMISS_ANSWER : "Blue"],
      });
      expect(text).toContain('"type":"interjection"');
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${opened.thread.id}`)).json(),
      );
      const at = saved.messages.findIndex((message) => message.id === body.message.id);
      expect(at).toBeGreaterThan(0);
      // The work before the question is sealed above the answer; the reply follows it.
      expect(saved.messages[at - 1]?.role).toBe("assistant");
      expect(saved.messages[at]?.content).toBe(body.message.content);
      const last = saved.messages.at(-1);
      expect(last?.role).toBe("assistant");
      expect(last?.content).toBe("Hello from the native session");
      expect(last?.turn?.outcome).toBe("completed");
      if (scenario === "secret") {
        expect(JSON.stringify(saved.messages)).not.toContain("Blue");
        const interjection = text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
          .find((event) => event.type === "interjection");
        expect(interjection?.message.content).toBe("Choose a color: (hidden)");
      }
    } finally {
      waitQuestion = false;
      secretQuestion = false;
      reader.releaseLock();
    }
  });
}

test("a steer splits the turn so the transcript keeps chronological order", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  reportedModel = "effective-model";
  const response = await request("/chat/stream", {
    agent: "codex",
    model: "requested-model",
    messages: [{ role: "user", content: "working" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  const steeringId = crypto.randomUUID();
  try {
    const steered = await request(`/chat/runs/${started.runId}/steer`, {
      input: "focus on tests",
      requestId: steeringId,
    });
    expect(steered.status).toBe(200);
    // A reattach replays only the live segment: the sealed prose is already stored.
    const live = await request(`/chat/threads/${started.thread.id}/live`);
    expect(live.status).toBe(200);
    const liveReader = live.body?.getReader();
    if (!liveReader) throw new Error("No live stream");
    let replay = "";
    while (!replay.includes('"type":"thread"')) {
      const part = await liveReader.read();
      if (part.done) throw new Error("Live stream ended early");
      replay += decoder.decode(part.value);
    }
    expect(replay).toContain(started.runId);
    expect(replay).not.toContain("First I will inspect the workspace.");
    expect(replay).not.toContain('"type":"interjection"');
    await request(`/chat/runs/${started.runId}/cancel`, {});
    while (!(await reader.read()).done) {}
    await liveReader.cancel();
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(saved.messages[1]?.content).toBe("First I will inspect the workspace.");
    expect(saved.messages[2]?.id).toBe(steeringId);
    expect(saved.messages[2]?.content).toBe("focus on tests");
    expect(saved.config.model).toBe("requested-model");
    expect(
      saved.messages.filter((entry) => entry.role === "assistant").map((entry) => entry.model),
    ).toEqual(["effective-model", "effective-model"]);
    expect(saved.messages.at(-1)?.turn?.outcome).toBe("stopped");
  } finally {
    hangTurn = undefined;
    narrateBeforeTool = false;
    reportedModel = undefined;
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a steer confirming after the turn ended never duplicates the reply", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  steerAfterClose = true;
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "late ack" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  const steeringId = crypto.randomUUID();
  try {
    const steered = request(`/chat/runs/${started.runId}/steer`, {
      input: "late ack steer",
      requestId: steeringId,
    });
    // The dispatch is recorded; the acknowledgement waits until the turn closes.
    await Bun.sleep(20);
    await request(`/chat/runs/${started.runId}/cancel`, {});
    expect((await steered).status).toBe(200);
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    const ids = saved.messages.map((message) => message.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(saved.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(saved.messages[1]?.content).toBe("First I will inspect the workspace.");
    expect(saved.messages[2]?.id).toBe(steeringId);
    expect(saved.messages[2]?.activity).toBeUndefined();
    expect(saved.messages.at(-1)?.turn?.outcome).toBe("stopped");
  } finally {
    hangTurn = undefined;
    narrateBeforeTool = false;
    steerAfterClose = false;
    closeGate = undefined;
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a steer sent as the reply completes is refused, not sealed into the finished turn", async () => {
  slowClose = true;
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "finishing" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("Hello from the native session")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  try {
    // The reply is complete; the finalizer is still capturing usage and closing.
    const refused = await request(`/chat/runs/${started.runId}/steer`, {
      input: "too late",
      requestId: crypto.randomUUID(),
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code?: string }).code).not.toBe("STEER_UNCONFIRMED");
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(saved.messages[1]?.content).toBe("Hello from the native session");
    expect(saved.messages[1]?.turn?.outcome).toBe("completed");
    expect(saved.messages.some((message) => message.content === "too late")).toBe(false);
  } finally {
    slowClose = false;
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("an answer confirming while the turn ends is recorded exactly once", async () => {
  waitQuestion = true;
  answerAfterClose = true;
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "late answer" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes('"question_request"')) {
    const part = await reader.read();
    if (part.done) throw new Error("Ended before question");
    text += decoder.decode(part.value);
  }
  const opened = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  try {
    const answered = request(`/chat/runs/${opened.runId}/answer`, {
      requestId: "question-1",
      answers: { choice: ["Blue"] },
    });
    await Bun.sleep(20);
    await request(`/chat/runs/${opened.runId}/cancel`, {});
    const result = await answered;
    expect(result.status).toBe(200);
    const body = (await result.json()) as { ok: boolean; message: ChatMessage };
    expect(body.message.content).toBe("Choose a color: Blue");
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${opened.thread.id}`)).json(),
    );
    const ids = saved.messages.map((message) => message.id);
    expect(new Set(ids).size).toBe(ids.length);
    const recorded = saved.messages.filter((message) => message.id === body.message.id);
    expect(recorded).toHaveLength(1);
    const at = saved.messages.findIndex((message) => message.id === body.message.id);
    // The work streamed before the answer stays above it, never duplicated below.
    expect(saved.messages[at - 1]?.role).toBe("assistant");
    const toolOwners = saved.messages.filter((message) =>
      message.activity?.some((item) => item.type === "tool" && item.id === "tool-1"),
    );
    expect(toolOwners).toHaveLength(1);
    expect(saved.messages.some((message) => message.turn?.outcome)).toBe(true);
  } finally {
    waitQuestion = false;
    answerAfterClose = false;
    closeGate = undefined;
    await request(`/chat/runs/${opened.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a tool result after a steer updates the sealed segment instead of a nameless stub", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  completeHungTool = true;
  const prepare = spyOn(supervisor, "prepareSupervision").mockResolvedValue(undefined);
  const review = spyOn(supervisor, "reviewStop").mockResolvedValue({
    record: { decision: "accept" },
  });
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "/goal long build" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  try {
    expect(
      (
        await request(`/chat/runs/${started.runId}/steer`, {
          input: "keep going",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(200);
    // The running tool asks for approval; approving it delivers the result while
    // the turn is still live, after the seal.
    while (!text.includes('"permission_request"')) {
      const part = await reader.read();
      if (part.done) throw new Error("stream ended before the tool approval");
      text += decoder.decode(part.value);
    }
    expect(
      (
        await request(`/chat/runs/${started.runId}/permission`, {
          requestId: "permission-tool",
          decision: "approved",
        })
      ).status,
    ).toBe(200);
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const sealedTool = saved.messages[1]?.activity?.find(
      (item) => item.type === "tool" && item.id === "tool-hang",
    );
    expect(sealedTool && "result" in sealedTool ? sealedTool.result : undefined).toBe("build ok");
    expect(sealedTool && "input" in sealedTool ? sealedTool.input : undefined).toBe(
      '{"command":"ci --fix"}',
    );
    // The same-id re-announcement updated the sealed entry; no duplicate was created.
    const toolEntries = saved.messages.flatMap((message) =>
      (message.activity ?? []).filter((item) => item.type === "tool" && item.id === "tool-hang"),
    );
    expect(toolEntries).toHaveLength(1);
    expect(saved.messages.at(-1)?.content).toBe("Build finished.");
    expect(saved.messages.at(-1)?.turn?.outcome).toBe("completed");
    expect(JSON.stringify(saved.messages)).not.toContain('"name":"Tool"');
    expect(saved.supervision?.request).toBe("long build");
    expect(saved.supervision?.status).toBe("accept");
    expect(review).toHaveBeenCalledTimes(1);
  } finally {
    prepare.mockRestore();
    review.mockRestore();
    hangTurn = undefined;
    narrateBeforeTool = false;
    completeHungTool = false;
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("parallel steers keep dispatch order when acknowledgements resolve out of order", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  steerDelayByPrompt.set("first steer", 40);
  steerDelayByPrompt.set("second steer", 5);
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "parallel order" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  try {
    const first = request(`/chat/runs/${started.runId}/steer`, {
      input: "first steer",
      requestId: firstId,
    });
    await Bun.sleep(10);
    const second = request(`/chat/runs/${started.runId}/steer`, {
      input: "second steer",
      requestId: secondId,
    });
    // The second acknowledgement resolves first; the transcript must not reorder.
    expect((await Promise.all([first, second])).map((response) => response.status)).toEqual([
      200, 200,
    ]);
    await request(`/chat/runs/${started.runId}/cancel`, {});
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "user",
      "assistant",
    ]);
    expect(saved.messages[1]?.content).toBe("First I will inspect the workspace.");
    expect(saved.messages[2]?.id).toBe(firstId);
    expect(saved.messages[3]?.id).toBe(secondId);
  } finally {
    hangTurn = undefined;
    narrateBeforeTool = false;
    steerDelayByPrompt.clear();
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a reattach re-emits a permission still pending after an interjection", async () => {
  parallelRequests = true;
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "two prompts" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes('"question_request"')) {
    const part = await reader.read();
    if (part.done) throw new Error("Ended before prompts");
    text += decoder.decode(part.value);
  }
  const opened = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  try {
    expect(
      (
        await request(`/chat/runs/${opened.runId}/answer`, {
          requestId: "question-1",
          answers: { choice: ["Blue"] },
        })
      ).status,
    ).toBe(200);
    // The interjection advanced the replay cutoff past both prompt events; the
    // permission is still pending and must reach a reattaching client.
    const live = await request(`/chat/threads/${opened.thread.id}/live`);
    expect(live.status).toBe(200);
    const liveReader = live.body?.getReader();
    if (!liveReader) throw new Error("No live stream");
    let replay = "";
    while (!replay.includes('"permission_request"')) {
      const part = await liveReader.read();
      if (part.done) throw new Error("Live stream ended before the pending permission");
      replay += decoder.decode(part.value);
    }
    expect(replay).toContain("permission-1");
    expect(replay).not.toContain('"question_request"');
    await liveReader.cancel();
    expect(
      (
        await request(`/chat/runs/${opened.runId}/permission`, {
          requestId: "permission-1",
          decision: "approved",
        })
      ).status,
    ).toBe(200);
    while (!(await reader.read()).done) {}
  } finally {
    parallelRequests = false;
    await request(`/chat/runs/${opened.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a refused steer leaves no trace in the transcript", async () => {
  hangTurn = "tool";
  narrateBeforeTool = true;
  steerRefused = true;
  const response = await request("/chat/stream", {
    agent: "codex",
    messages: [{ role: "user", content: "refused steer" }],
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No stream");
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("tool_use")) {
    const part = await reader.read();
    if (part.done) throw new Error("stream ended");
    text += decoder.decode(part.value);
  }
  const started = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === "thread") as Extract<ChatEvent, { type: "thread" }>;
  const steeringId = crypto.randomUUID();
  try {
    const refused = await request(`/chat/runs/${started.runId}/steer`, {
      input: "refused text",
      requestId: steeringId,
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code?: string }).code).not.toBe("STEER_UNCONFIRMED");
    // The dispatch split is undone: no phantom message, no orphaned segment.
    const midTurn = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(midTurn.messages.map((message) => message.role)).toEqual(["user"]);
    await request(`/chat/runs/${started.runId}/cancel`, {});
    while (!(await reader.read()).done) {}
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${started.thread.id}`)).json(),
    );
    expect(saved.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(saved.messages[1]?.content).toBe("First I will inspect the workspace.");
    expect(saved.messages.some((message) => message.id === steeringId)).toBe(false);
  } finally {
    hangTurn = undefined;
    narrateBeforeTool = false;
    steerRefused = false;
    await request(`/chat/runs/${started.runId}/cancel`, {});
    await reader.cancel();
    await Bun.sleep(10);
  }
});

test("a pending permission or question keeps steering out of the running turn", async () => {
  for (const pending of ["permission", "question"] as const) {
    if (pending === "permission") waitPermission = true;
    else waitQuestion = true;
    const response = await request("/chat/stream", {
      agent: "codex",
      messages: [{ role: "user", content: "working" }],
    });
    if (!response.body) throw new Error("Missing response stream");
    const reader = response.body.getReader();
    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes(`${pending}_request`)) {
      const part = await reader.read();
      if (part.done) throw new Error("stream ended");
      text += decoder.decode(part.value);
    }
    const started = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)))
      .find((event) => event.type === "thread");
    const steers = nativeSteers.length;
    try {
      const refused = await request(`/chat/runs/${started.runId}/steer`, {
        input: "change course",
        requestId: crypto.randomUUID(),
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "CONFLICT",
        error: "Answer the pending prompt first. Queue a message instead.",
      });
      expect(nativeSteers.length).toBe(steers);
      const saved = ChatThreadSchema.parse(
        await (await request(`/chat/threads/${started.thread.id}`)).json(),
      );
      expect(saved.messages.some((m) => m.content === "change course")).toBe(false);
    } finally {
      waitPermission = false;
      waitQuestion = false;
      await request(`/chat/runs/${started.runId}/cancel`, {});
      await reader.cancel();
      await Bun.sleep(10);
    }
  }
});

test("configured direct ACP runs, negotiates and resumes through the actual chat API", async () => {
  const previous = loadConfig();
  const script = join(home, "api-acp-peer.ts");
  writeFileSync(
    script,
    `import {createInterface} from 'node:readline';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
for await(const line of createInterface({input:process.stdin})) { const m=JSON.parse(line);
 if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
 if(m.method==='session/new')emit({id:m.id,result:{sessionId:'api-acp-session'}});
 if(m.method==='session/load')emit({id:m.id,result:{}});
 if(m.method==='session/prompt'){emit({method:'session/update',params:{sessionId:'api-acp-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ACP through API'}}}});emit({id:m.id,result:{stopReason:'end_turn'}});}
}`,
  );
  updateGlobalConfig((raw) => {
    raw.agent_loop = {
      ...previous.agent_loop,
      acp_commands: { "local-acp": { command: process.execPath, args: [script] } },
    };
    raw.preferences = {
      ...previous.preferences,
      chat: { ...previous.preferences.chat, model: "", mcp: "native" },
    };
  });
  try {
    const result = await turn({
      agent: "local-acp",
      model: "",
      messages: [{ role: "user", content: "Hello ACP" }],
    });
    expect(result.response.status).toBe(200);
    expect(result.events).toContainEqual({ type: "text", text: "ACP through API" });
    const thread = result.events.find((event) => event.type === "thread");
    if (thread?.type !== "thread") throw new Error("No thread");
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${thread.thread.id}`)).json(),
    );
    expect(saved).toMatchObject({
      backend: "acp",
      runtimeId: "api-acp-session",
      capabilities: { source: "negotiated", resume: true, approvals: true, mcp: false },
    });
    const continued = await turn({
      threadId: saved.id,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(continued.events).toContainEqual({ type: "text", text: "ACP through API" });
    expect(continued.events.filter((event) => event.type === "error")).toEqual([]);
  } finally {
    updateGlobalConfig((raw) => {
      raw.agent_loop = previous.agent_loop;
      raw.preferences = previous.preferences;
    });
  }
});

test("opencode runs and resumes through the chat API on its builtin ACP backend", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const source = join(home, "opencode.ts");
  const script = process.platform === "win32" ? join(home, "opencode.exe") : source;
  writeFileSync(
    source,
    `#!/usr/bin/env bun
import {createInterface} from 'node:readline';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
const configOptions=[{id:'model',name:'Model',category:'model',type:'select',currentValue:'default',options:[{value:'custom-provider/example-model',name:'Example model'}]}];
let selected=false;
for await(const line of createInterface({input:process.stdin})) { const m=JSON.parse(line);
 if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true},mcpCapabilities:{http:true}}}});
 if(m.method==='session/new')emit({id:m.id,result:{sessionId:'api-opencode-session',configOptions}});
 if(m.method==='session/load')emit({id:m.id,result:{configOptions}});
 if(m.method==='session/set_config_option'){if(m.params.value!=='custom-provider/example-model')throw Error('Wrong model');selected=true;emit({id:m.id,result:{configOptions}});}
 if(m.method==='session/prompt'){if(!selected)throw Error('Model not selected');emit({method:'session/update',params:{sessionId:'api-opencode-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OpenCode through API'}}}});emit({id:m.id,result:{stopReason:'end_turn'}});}
}`,
    { mode: 0o755 },
  );
  if (process.platform === "win32")
    expect(
      Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
        timeout: 30_000,
      }).exitCode,
    ).toBe(0);
  const initial = readProviderSettings();
  saveProviderSettings({
    ...initial,
    providers: [
      ...initial.providers.filter((profile) => profile.agent !== "opencode"),
      {
        id: "opencode",
        name: "OpenCode fixture",
        agent: "opencode",
        enabled: true,
        executable: script,
        model: "custom-provider/example-model",
        environment: [],
      },
    ],
  });
  const prefs = loadConfig().preferences;
  updateGlobalConfig((raw) => {
    raw.preferences = { ...prefs, chat: { ...prefs.chat, model: "", mcp: "native" } };
  });
  try {
    const result = await turn({
      agent: "opencode",
      messages: [{ role: "user", content: "Hello OpenCode" }],
    });
    expect(result.response.status).toBe(200);
    expect(result.events).toContainEqual({ type: "text", text: "OpenCode through API" });
    const thread = result.events.find((event) => event.type === "thread");
    if (thread?.type !== "thread") throw new Error("No thread");
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${thread.thread.id}`)).json(),
    );
    expect(saved).toMatchObject({
      backend: "opencode",
      runtimeId: "api-opencode-session",
      capabilities: { source: "negotiated", resume: true, images: true, mcp: true },
    });
    const continued = await turn({
      threadId: saved.id,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(continued.events).toContainEqual({ type: "text", text: "OpenCode through API" });
    expect(continued.events.filter((event) => event.type === "error")).toEqual([]);
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

test("opencode chat starts on the agent default when the saved model was removed", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const source = join(home, "opencode-stale-model.ts");
  const script = process.platform === "win32" ? join(home, "opencode-stale-model.exe") : source;
  writeFileSync(
    source,
    `#!/usr/bin/env bun
import {createInterface} from 'node:readline';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
const configOptions=[{id:'model',name:'Model',category:'model',type:'select',currentValue:'custom-provider/live-model',options:[{value:'custom-provider/live-model',name:'Live model'}]}];
for await(const line of createInterface({input:process.stdin})) { const m=JSON.parse(line);
 if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true},mcpCapabilities:{http:true}}}});
 if(m.method==='session/new')emit({id:m.id,result:{sessionId:'stale-opencode-session',configOptions}});
 if(m.method==='session/set_config_option')emit({id:m.id,error:{code:-32602,message:'Invalid params: model not found: '+m.params.value}});
 if(m.method==='session/prompt'){emit({method:'session/update',params:{sessionId:'stale-opencode-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Started on default model'}}}});emit({id:m.id,result:{stopReason:'end_turn'}});}
}`,
    { mode: 0o755 },
  );
  if (process.platform === "win32")
    expect(
      Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
        timeout: 30_000,
      }).exitCode,
    ).toBe(0);
  const initial = readProviderSettings();
  saveProviderSettings({
    ...initial,
    providers: [
      ...initial.providers.filter((profile) => profile.agent !== "opencode"),
      {
        id: "opencode",
        name: "OpenCode stale model fixture",
        agent: "opencode",
        enabled: true,
        executable: script,
        model: "removed-provider/gone-model",
        environment: [],
      },
    ],
  });
  const prefs = loadConfig().preferences;
  updateGlobalConfig((raw) => {
    raw.preferences = { ...prefs, chat: { ...prefs.chat, model: "", mcp: "native" } };
  });
  try {
    const result = await turn({
      agent: "opencode",
      messages: [{ role: "user", content: "Hello after model removal" }],
    });
    expect(result.response.status).toBe(200);
    expect(result.events).toContainEqual({ type: "text", text: "Started on default model" });
    expect(
      result.events.some(
        (event) =>
          event.type === "system_status" &&
          event.text.includes('Model "removed-provider/gone-model" is not available'),
      ),
    ).toBe(true);
    expect(result.events.filter((event) => event.type === "error")).toEqual([]);
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

test("opencode resumes a session it moved into a worktree and follows its folder", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const root = mkdtempSync(join(home, "opencode-moved-"));
  const moved = join(root, "worktree");
  mkdirSync(moved, { recursive: true });
  const source = join(home, "opencode-moved.ts");
  const script = process.platform === "win32" ? join(home, "opencode-moved.exe") : source;
  writeFileSync(
    source,
    `#!/usr/bin/env bun
import {createInterface} from 'node:readline';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
let session='api-opencode-moved';
for await(const line of createInterface({input:process.stdin})) { const m=JSON.parse(line);
 if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}}});
 if(m.method==='session/new')emit({id:m.id,result:{sessionId:session}});
 if(m.method==='session/list')emit({id:m.id,result:{sessions:[{sessionId:session,cwd:${JSON.stringify(moved)},title:'Moved worktree'}]}});
 if(m.method==='session/load'){ if(m.params.cwd!==${JSON.stringify(moved)}){emit({id:m.id,error:{code:-32602,message:'Invalid params: session '+m.params.sessionId+' does not belong to cwd: '+m.params.cwd,data:{sessionId:m.params.sessionId,cwd:m.params.cwd}}});continue;} session=m.params.sessionId;emit({id:m.id,result:{}}); }
 if(m.method==='session/prompt'){emit({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Resumed in moved worktree'}}}});emit({id:m.id,result:{stopReason:'end_turn'}});}
}`,
    { mode: 0o755 },
  );
  if (process.platform === "win32")
    expect(
      Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
        timeout: 30_000,
      }).exitCode,
    ).toBe(0);
  const initial = readProviderSettings();
  saveProviderSettings({
    ...initial,
    providers: [
      ...initial.providers.filter((profile) => profile.agent !== "opencode"),
      {
        id: "opencode",
        name: "OpenCode moved fixture",
        agent: "opencode",
        enabled: true,
        executable: script,
        model: "",
        environment: [],
      },
    ],
  });
  const prefs = loadConfig().preferences;
  updateGlobalConfig((raw) => {
    raw.preferences = { ...prefs, chat: { ...prefs.chat, model: "", mcp: "native" } };
  });
  try {
    const result = await turn({
      agent: "opencode",
      model: "",
      workspace: { cwd: root },
      messages: [{ role: "user", content: "Start in the repository" }],
    });
    expect(result.response.status).toBe(200);
    const thread = result.events.find((event) => event.type === "thread");
    if (thread?.type !== "thread") throw new Error("No thread");
    const saved = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${thread.thread.id}`)).json(),
    );
    expect(saved.cwd).toBe(root);
    const continued = await turn({
      threadId: saved.id,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(continued.events).toContainEqual({ type: "text", text: "Resumed in moved worktree" });
    expect(continued.events).toContainEqual({
      type: "system_status",
      text: `This session moved to ${moved}; continuing there.`,
    });
    expect(continued.events.filter((event) => event.type === "error")).toEqual([]);
    const reloaded = ChatThreadSchema.parse(
      await (await request(`/chat/threads/${thread.thread.id}`)).json(),
    );
    expect(reloaded.cwd).toBe(moved);
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("named provider defaults reach launches and remain pinned across a default change", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  try {
    const legacyResult = await turn({
      agent: "codex",
      messages: [{ role: "user", content: "Existing conversation before provider profiles" }],
    });
    const legacy = legacyResult.events.find((event) => event.type === "thread");
    if (legacy?.type !== "thread") throw Error("Missing legacy thread");
    getSqlite()
      .query("UPDATE chat_threads SET data=json_remove(data, '$.config.providerId') WHERE id=?")
      .run(legacy.thread.id);
    const initial = readProviderSettings();
    const first = {
      id: "codex-work",
      name: "Work Codex",
      agent: "codex",
      enabled: true,
      executable: "",
      model: "work-model",
      environment: [{ name: "OPENAI_API_KEY", value: "fixture-work-secret", secret: true }],
    };
    const second = {
      ...first,
      id: "codex-personal",
      name: "Personal Codex",
      model: "personal-model",
      environment: [],
    };
    const saved = saveProviderSettings({
      ...initial,
      providers: [...initial.providers, first, second],
      default_provider_id: first.id,
    });
    const result = await turn({
      messages: [{ role: "user", content: "First named provider turn" }],
    });
    expect(result.response.status).toBe(200);
    const thread = result.events.find((event) => event.type === "thread");
    if (thread?.type !== "thread") throw Error("Missing thread");
    expect(thread.thread.config).toMatchObject({ providerId: first.id, model: "work-model" });
    expect(calls.at(-1)?.opts).toMatchObject({
      providerId: first.id,
      model: "work-model",
      env: { OPENAI_API_KEY: "fixture-work-secret" },
    });
    expect(JSON.stringify(result.events)).not.toContain("fixture-work-secret");
    const legacyResume = await turn({
      threadId: legacy.thread.id,
      messages: [{ role: "user", content: "Continue original local account" }],
    });
    expect(legacyResume.events.some((event) => event.type === "error")).toBe(false);
    expect(calls.at(-1)?.opts.env?.OPENAI_API_KEY).toBeUndefined();
    expect(calls.at(-1)?.opts.providerId).toBe("codex");
    saveProviderSettings({
      ...saved,
      default_provider_id: second.id,
      providers: saved.providers.map((profile) =>
        profile.id === first.id ? { ...profile, enabled: false } : profile,
      ),
    });
    const resumed = await turn({
      threadId: thread.thread.id,
      messages: [{ role: "user", content: "Continue with work" }],
    });
    expect(resumed.events.some((event) => event.type === "error")).toBe(false);
    expect(calls.at(-1)?.opts).toMatchObject({
      providerId: first.id,
      model: "work-model",
      env: { OPENAI_API_KEY: "fixture-work-secret" },
    });
    const newDefault = await turn({
      messages: [{ role: "user", content: "New personal conversation" }],
    });
    expect(newDefault.response.status).toBe(200);
    expect(calls.at(-1)?.opts).toMatchObject({
      providerId: second.id,
      model: "personal-model",
      env: {},
    });
    expect(
      (
        await turn({
          agent: "claude",
          providerId: second.id,
          messages: [{ role: "user", content: "Mismatch" }],
        })
      ).response.status,
    ).toBe(400);
    expect(
      (
        await turn({
          providerId: first.id,
          messages: [{ role: "user", content: "Disabled new launch" }],
        })
      ).response.status,
    ).toBe(400);
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

test("opening a native session keeps its recency; only a sent message moves it up", async () => {
  getDb()
    .insert(bridge_chats)
    .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "chat-fixture" })
    .onConflictDoNothing()
    .run();
  const transcript = join(home, "recency-native.jsonl");
  const line = (role: "user" | "assistant", text: string) =>
    `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      },
    })}\n`;
  writeFileSync(transcript, line("user", "old question") + line("assistant", "old answer"));
  // Gateway timestamps store whole seconds.
  const activity = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000);
  getDb()
    .insert(gateway_sessions)
    .values({
      id: "source-recency",
      backend: "codex",
      mode: "direct",
      status: "stopped",
      chat_id: LIVE_CHAT_ID,
      runtime_session_id: "recency-native",
      cwd: home,
      transcript_path: transcript,
      last_activity_at: activity,
      title: "Recency fixture",
    })
    .run();
  const before = Date.now();
  const opened = (await (
    await request("/chat/threads", { sourceSessionId: "source-recency" })
  ).json()) as ChatThread;
  // Opening stamps the conversation with its native activity, not the open time.
  expect(opened.updatedAt).toBe(activity.getTime());
  expect(opened.updatedAt).toBeLessThan(before);
  // Reopening reuses the same conversation instead of forking a duplicate.
  const reopened = (await (
    await request("/chat/threads", { sourceSessionId: "source-recency" })
  ).json()) as ChatThread;
  expect(reopened.id).toBe(opened.id);
  expect(reopened.updatedAt).toBe(activity.getTime());
  const sent = await turn({
    threadId: opened.id,
    messages: [{ role: "user", content: "Move this conversation up" }],
  });
  expect(sent.response.status).toBe(200);
  const after = (await (await request(`/chat/threads/${opened.id}`)).json()) as ChatThread;
  expect(after.updatedAt).toBeGreaterThanOrEqual(before);
});
