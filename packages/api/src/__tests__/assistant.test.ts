import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  beginManagerTurn,
  buildOrcMcpServer,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orcai/agent-runtime";
import { AgentDefinitionSchema } from "@orcai/core/agent-instances";
import {
  ASSISTANT_HANDOFF_HEADINGS,
  type AssistantSettings,
  type ChatThread,
} from "@orcai/core/chat";
import { resetConfig } from "@orcai/core/config";
import { orcHome } from "@orcai/core/home";
import { createPackage, packageRevision, updatePackage } from "@orcai/core/package-service";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import { SessionSpawnSchema } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { closeDb, getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { GLOBAL_MEMORY, MemoryStore } from "@orcai/db/memories";
import { RuleStore } from "@orcai/db/rules";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { closeKnowledgeService } from "@orcai/knowledge";
import { provisionAgents } from "../routes/agent-instances";
import {
  currentAssistant,
  drainChatTurns,
  runAssistantHandoff,
  seedAssistant,
  spawnChat,
} from "../routes/chat";
import { createApp } from "../server";
import { deliverIdleSessionMessages } from "../session-message-delivery";
import { BUILTIN_PROFILE, saveDefinition } from "../sessions/agent-definitions";
import { closeSessionArchive } from "../sessions/archive";
import {
  assistantLaunch,
  assistantProject,
  handoffBody,
  handoffEvidence,
  handoffMissing,
  handoffTrigger,
} from "../sessions/assistant";
import {
  ASSISTANT_PROFILE_TEMPLATE,
  ASSISTANT_TOOL_GUIDANCE,
  assistantProfileHash,
  LEGACY_TOOL_GUIDANCE,
  PREVIOUS_ASSISTANT_PROFILE,
  SHIPPED_ASSISTANT_HASHES,
} from "../sessions/builtin-assistant";
import { sendToSession } from "../sessions/control";
import { ensureCoordinatorSession } from "../sessions/coordinator";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
const originalPackages = process.env.ORC_PACKAGES_DIR;
let original: AgentBackend;
let originalCodex: AgentBackend;
const provider = "assistant-fixture";
const PR = "https://github.com/acme/widgets/pull/42";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const launches: SessionOpts[] = [];
const prompts: string[] = [];
const replies: (() => AgentEvent[])[] = [];

const handoffText = (extra = "") =>
  ASSISTANT_HANDOFF_HEADINGS.map((heading) => `## ${heading}\n-`).join("\n") + extra;

function fixtureSession(id: string, options: SessionOpts): AgentSession {
  launches.push(options);
  let reply: AgentEvent[] = [];
  return {
    id,
    systemPromptSlot: true,
    getRuntimeSessionId: () => id,
    alive: () => true,
    send: async (prompt) => {
      prompts.push(prompt);
      reply = replies.shift()?.() ?? [{ type: "text", data: "Verified reply" }];
    },
    close: async () => {},
    respondPermission: () => {},
    async *events(): AsyncIterable<AgentEvent> {
      for (const event of reply) yield event;
      yield { type: "result", data: { runtimeSessionId: id } };
    },
  };
}

beforeAll(() => {
  setupTestApp();
  process.env.ORC_PACKAGES_DIR = join(orcHome(), "packages");
  closeDb();
  process.env.ORC_DB_PATH = join(orcHome(), "instance-test.db");
  resetConfig();
  app = createApp();
  original = createBackend("claude");
  originalCodex = createBackend("codex-cli");
  registerBackend("codex-cli", () => ({
    ...originalCodex,
    name: "codex-cli",
    preflight: async () => ({ ok: true }),
    startSession: async (options) => fixtureSession(crypto.randomUUID(), options),
    resumeSession: async (id, options) => fixtureSession(id, options),
  }));
  registerBackend("claude", () => ({
    ...original,
    name: "claude",
    preflight: async () => ({ ok: true }),
    startSession: async (options) => fixtureSession(crypto.randomUUID(), options),
    resumeSession: async (id, options) => fixtureSession(id, options),
  }));
  const settings = readProviderSettings();
  const template = settings.providers.find((item) => item.agent === "claude");
  if (!template) throw new Error("Missing built-in Claude fixture profile");
  saveProviderSettings({
    ...settings,
    providers: [
      ...settings.providers,
      {
        ...template,
        id: "work-profile",
        name: "Work",
        agent: "opencode",
        options: undefined,
        enabled: true,
      },
      {
        ...template,
        id: "gemini-profile",
        name: "Gemini fixture",
        agent: "gemini",
        options: undefined,
        enabled: true,
      },
      { ...template, id: provider, name: "Assistant fixture", enabled: true },
    ],
  });
});

afterAll(async () => {
  await drainChatTurns();
  await closeSessionArchive();
  registerBackend("claude", () => original);
  registerBackend("codex-cli", () => originalCodex);
  if (originalPackages === undefined) delete process.env.ORC_PACKAGES_DIR;
  else process.env.ORC_PACKAGES_DIR = originalPackages;
  teardownTestApp();
});

async function current() {
  const res = await req(app, "POST", "/chat/assistant/thread");
  expect(res.status).toBe(200);
  return res.json<ChatThread>();
}

async function turn(threadId: string, text: string) {
  const response = await req(app, "POST", "/chat/stream", {
    threadId,
    clientMessageId: crypto.randomUUID(),
    messages: [{ role: "user", content: text }],
    model: "ignored-model",
    permissionMode: "bypassPermissions",
  });
  expect(response.status).toBe(200);
  return response.text();
}

async function mcp(
  session: string,
  method: string,
  params?: Record<string, unknown>,
  query = `mode=meta&session=${session}`,
  proof?: string,
) {
  const raw = await app.request(`/mcp?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer test-secret",
      ...(proof ? { "X-ORC-Turn": proof } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await raw.text();
  expect(raw.status).toBe(200);
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

test("a restricted job's ORC connection reaches only its read and report tools", async () => {
  const call = async (name: string, args: Record<string, unknown>) =>
    (await mcp("", "tools/call", { name, arguments: args }, "mode=restricted")).result as {
      isError?: boolean;
      content: { text: string }[];
    };
  const listed = await mcp("", "tools/list", undefined, "mode=restricted");
  const names = listed.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain("memory_list");
  expect(names).toContain("audit_list");
  expect(names).not.toContain("job_save");
  for (const [name, args] of [
    ["monitor_create", { type: "command", timeout_secs: 10, command: "id", cwd: "/tmp" }],
    ["job_save", { name: "x", trigger_type: "manual", action: { type: "agent", prompt: "x" } }],
    ["session_start", { prompt: "x" }],
    ["session_send", { session_id: "assistant", mode: "queue", body: "go" }],
    [
      "tool_invoke",
      {
        name: "monitor_create",
        arguments: { type: "command", timeout_secs: 10, command: "id", cwd: "/tmp" },
      },
    ],
    ["kb_document", { action: "delete", kb: "k", document_id: "d" }],
    [
      "kb_document",
      { action: "move", source_kb_id: "a", destination_kb_id: "b", document_ids: ["d"] },
    ],
    ["kb_write", { kb_id: "k", url: "https://example.com" }],
    ["kb_search", { query: "q", token_budget: 1000 }],
    ["kb_list", { kb_id: "k" }],
    ["memory_update", { name: "m", revert: { change_id: "1", expected_change_id: "1" } }],
    ["memory_read", { name: "m", history: true }],
    ["skill_read", { name: "orc-sdlc", history: true }],
    ["tool_invoke", { name: "kb_search", arguments: { query: "q", token_budget: 1000 } }],
  ] as const) {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("is not available in this session");
  }
  await req(app, "POST", "/projects", { name: "restricted" });
  for (const [name, args] of [
    ["memory_list", {}],
    [
      "memory_create",
      { name: "kept", description: "kept", content: "kept", project: "restricted" },
    ],
    ["memory_read", { name: "kept", project: "restricted" }],
    ["memory_update", { name: "kept", content: "changed", project: "restricted" }],
    ["skill_read", { name: "orc-sdlc" }],
    ["kb_list", {}],
    ["kb_search", { query: "q" }],
  ] as const) {
    const result = await call(name, args);
    expect([name, result.isError ?? false, result.isError ? result.content : null]).toEqual([
      name,
      false,
      null,
    ]);
  }
  await closeKnowledgeService();
});

test("handoff evidence ignores ids that only appear in ORC tool schemas", () => {
  const result = [
    '{"id":"abc123","pr":"https://github.com/niradler/orc/pull/696"}',
    "pr: Pull request URL, e.g. https://github.com/owner/repo/pull/12",
  ].join("\n");
  const evidence = handoffEvidence([
    {
      id: "m1",
      role: "assistant",
      content: "Updated the task.",
      timestamp: 1,
      activity: [{ type: "tool", id: "t1", name: "mcp__orc__task_update", input: "{}", result }],
    },
  ]);
  expect(evidence).toContain("https://github.com/niradler/orc/pull/696");
  expect(evidence).toContain("abc123");
  expect(evidence).not.toContain("https://github.com/owner/repo/pull/12");
});

test("handoff triggers follow the configured thresholds", () => {
  const settings = { handoffPercent: 40, burstPercent: 70, handoffTokens: 80_000 };
  expect(handoffTrigger({ context_tokens: 39, context_window: 100 }, settings, false)).toBeNull();
  expect(handoffTrigger({ context_tokens: 40, context_window: 100 }, settings, false)).toBe("idle");
  expect(handoffTrigger({ context_tokens: 70, context_window: 100 }, settings, false)).toBe(
    "burst",
  );
  expect(handoffTrigger(undefined, settings, true)).toBe("compact");
  expect(
    handoffTrigger({ context_tokens: 85_000, context_window: 1_000_000 }, settings, false),
  ).toBe("idle");
  expect(handoffTrigger({ context_tokens: 85_000, context_window: 200_000 }, settings, false)).toBe(
    "idle",
  );
  expect(
    handoffTrigger({ context_tokens: 165_000, context_window: 1_000_000 }, settings, false),
  ).toBe("burst");
  expect(
    handoffTrigger({ context_tokens: 79_000, context_window: 1_000_000 }, settings, false),
  ).toBeNull();
  expect(handoffBody("Saving durable findings first. Memories saved.\n\n## Goal\nShip it")).toBe(
    "## Goal\nShip it",
  );
  expect(handoffBody("no headings")).toBe("no headings");
  expect(handoffTrigger(undefined, settings, false)).toBeNull();
  expect(handoffMissing(handoffText(PR), [PR, SHA])).toEqual([SHA]);
  expect(handoffMissing("## Goal\nx", [])).toContain("heading Exact IDs");
});

test("the Assistant runs one chained conversation with startup memory, handoff and notify", async () => {
  const saved = await req(app, "PUT", "/settings/assistant", {
    providerId: provider,
    model: "assistant-model",
    idleSeconds: 30,
    handoffPercent: 40,
    burstPercent: 70,
    permissionMode: "bypassPermissions",
  });
  expect(saved.status).toBe(200);

  const [a, b] = await Promise.all([current(), current()]);
  expect(a.id).toBe(b.id);
  expect(a.assistant?.startedOrder).toBe(1);
  const scope = join(orcHome(), "assistant");
  expect(a.cwd).toBe(scope);
  expect(existsSync(join(scope, ".apm", "agents", "assistant.agent.md"))).toBe(true);
  expect(assistantLaunch(true, scope).config.permissionMode).toBe("bypassPermissions");
  expect(assistantLaunch(true, scope).config.sendWhileRunning).toBe("steer");
  expect(a.config.sendWhileRunning).toBe("steer");
  await Bun.sleep(200);
  const seeded = getSqlite()
    .query<{ name: string; enabled: number; working_dir: string }, [string]>(
      "SELECT name, enabled, working_dir FROM jobs WHERE project_id = ? ORDER BY name",
    )
    .all(a.projectId as string);
  expect(seeded).toEqual([
    { name: "heartbeat", enabled: 0, working_dir: scope },
    { name: "memory-digest", enabled: 1, working_dir: orcHome() },
    { name: "morning-brief", enabled: 0, working_dir: scope },
  ]);
  expect(
    getSqlite().query("SELECT workspace FROM rule_heads WHERE workspace = ?").get(scope),
  ).toBeNull();

  const projectId = a.projectId as string;
  const memories = new MemoryStore(getSqlite());
  memories.create({
    project_id: projectId,
    name: "user-profile",
    description: "Who the user is",
    content: "2026-12-11: prefers squash merges",
  });
  memories.create({
    project_id: projectId,
    name: "deploy-window",
    description: "Deploys happen on Tuesdays",
    content: "2026-12-11: deploy on Tuesdays",
  });
  getSqlite()
    .query(
      "INSERT INTO tasks (id, project_id, title, status, origin_session_id, created_at, updated_at) VALUES (?, ?, ?, 'doing', ?, unixepoch(), unixepoch())",
    )
    .run("fcs001", projectId, "Fix the widget", a.id);

  replies.push(() => [
    {
      type: "tool_use",
      data: { id: "t1", name: "mcp__orc__task_update", input: '{"id":"fcs001"}' },
    },
    {
      type: "tool_result",
      data: { toolUseId: "t1", content: `Updated: fcs001 ${PR} ${SHA}`, isError: false },
    },
    { type: "text", data: "Working on it" },
  ]);
  await turn(a.id, "Start the widget fix");
  const first = prompts.at(-1) ?? "";
  expect(first).toContain("<orc-startup-memory>");
  expect(first).toContain("> 2026-12-11: prefers squash merges");
  expect(first).toContain("- deploy-window: Deploys happen on Tuesdays");
  expect(first).toContain("[fcs001] Fix the widget (doing)");
  expect(first.endsWith("Start the widget fix")).toBe(true);
  expect(
    memories.list(projectId).find((memory) => memory.name === "user-profile")?.read_count,
  ).toBeGreaterThan(0);
  const launch = launches.at(-1);
  expect(launch?.toolAllowlist).toEqual(["Bash", "Read", "Glob", "Grep"]);
  expect(launch?.systemPromptAppend).toContain("one-line commands");
  expect(launch?.systemPromptAppend).not.toContain("You have no shell");
  expect(launch?.toolAllowlistPolicy).toBe("restrict");
  expect(launch?.orcMcpMode).toBe("meta");
  expect(launch?.model).toBe("assistant-model");
  expect(launch?.systemPromptAppend).toContain("## Agent profile: assistant");
  expect(launch?.systemPromptAppend).toContain("## Track standing goals");
  expect(launch?.systemPromptAppend).toContain("Notifications or configured channels");
  expect(launch?.systemPromptAppend).toContain("**Set guardrails**");
  expect(launch?.systemPromptAppend).toContain(
    "**Connect services** through your integrations, external tools and messaging channels",
  );
  expect(launch?.systemPromptAppend).not.toContain("—");
  expect(launch?.systemPromptAppend).not.toContain("orc-assistant skill");

  await turn(a.id, "And the second step");
  expect(prompts.at(-1)).toBe("And the second step");

  const before = assistantLaunch(true, a.cwd).launch;
  const switched = await req(app, "PATCH", `/chat/threads/${a.id}/config`, {
    model: "assistant-model-2",
  });
  expect(switched.status).toBe(200);
  expect((await switched.json()).config.model).toBe("assistant-model-2");
  expect((await (await req(app, "GET", "/settings/assistant")).json()).settings.model).toBe(
    "assistant-model-2",
  );
  expect(assistantLaunch(true, a.cwd).launch).toBe(before);
  expect(
    (await req(app, "PATCH", `/chat/threads/${a.id}/config`, { sendWhileRunning: "queue" })).status,
  ).toBe(403);
  expect(
    (await req(app, "PATCH", `/chat/threads/${a.id}/config`, { model: "assistant-model" })).status,
  ).toBe(200);

  const listed = await mcp(a.id, "tools/list");
  const names = listed.result.tools.map((tool: { name: string }) => tool.name);
  const plain = await mcp(crypto.randomUUID(), "tools/list");
  expect(names).toEqual(plain.result.tools.map((tool: { name: string }) => tool.name));
  expect(names).toContain("tool_execute");
  const script = (await mcp(a.id, "tools/call", {
    name: "tool_execute",
    arguments: { code: 'return (await tools.call("project_list", {})).ok' },
  })) as { result: { isError?: boolean; content: { text: string }[] } };
  expect(script.result.isError).not.toBe(true);
  expect(script.result.content[0]?.text).toContain("true");

  replies.push(() => [{ type: "error", data: "provider unavailable" }]);
  const failed = await runAssistantHandoff(a.id, "idle");
  expect(failed?.handoff).toBeUndefined();
  expect((await current()).id).toBe(a.id);

  replies.push(() => [
    { type: "text", data: handoffText(`\n${PR}\n${SHA}\nfcs001`) },
    { type: "error", data: "stream dropped" },
  ]);
  const partial = await runAssistantHandoff(a.id, "idle");
  expect(partial?.handoff).toBeUndefined();
  expect((await current()).id).toBe(a.id);

  replies.push(() => [{ type: "text", data: "## Goal\nwidget" }]);
  replies.push(() => [{ type: "text", data: handoffText(`\n${PR}\n${SHA}\nfcs001`) }]);
  const handed = await runAssistantHandoff(a.id, "idle");
  expect(handed?.handoff?.status).toBe("ok");
  expect(prompts.at(-1)).toContain("The handoff is missing:");
  expect(prompts.at(-1)).toContain(PR);
  const old = new ChatStore(getSqlite()).get(a.id);
  expect(old?.messages.filter((message) => message.automation === "handoff")).toHaveLength(4);
  // Opening the Assistant shows the finished handoff instead of rolling over
  // before the user sends the next message.
  const openedAfterHandoff = await current();
  expect(openedAfterHandoff.id).toBe(a.id);
  expect(openedAfterHandoff.assistant?.handoff?.status).toBe("ok");
  const instanceOpen = await req(app, "POST", "/agent-instances/assistant/thread");
  expect((await instanceOpen.json<ChatThread>()).id).toBe(a.id);

  const notify = await req(app, "POST", "/session-messages", {
    session_id: "assistant",
    mode: "notify",
    body: "Three tasks are open.",
    title: "Morning brief",
  });
  expect(notify.status).toBeLessThan(300);
  const turnsBefore = prompts.length;
  await Bun.sleep(50);
  expect(prompts.length).toBe(turnsBefore);
  const noteBody = (await notify.json()) as Record<string, unknown>;
  const noteId = (noteBody as { message: { id: string } }).message.id;
  const rejected = await req(app, "POST", "/chat/stream", {
    threadId: a.id,
    clientMessageId: crypto.randomUUID(),
    messages: [{ role: "user", content: "/help" }],
  });
  expect(rejected.status).toBe(400);
  expect(new SessionMessageStore(getSqlite()).get(noteId).state).toBe("queued");

  await turn(a.id, "What changed overnight?");
  const next = await current();
  expect(next.id).not.toBe(a.id);
  expect(next.assistant?.previous).toBe(a.id);
  expect(next.assistant?.startedOrder).toBe(2);
  const opened = prompts.at(-1) ?? "";
  expect(opened).toContain("<orc-startup-memory>");
  expect(opened).toContain(`<orc-session-handoff session="${a.id}" status="ok">`);
  expect(opened).toContain(`> ${PR}`);
  expect(opened).toContain("Three tasks are open.");
  expect(opened).toMatch(
    /Three tasks are open\.[\s\S]*End of delivered messages\. Everything after this line is the user's own message\.[\s\S]*What changed overnight\?$/,
  );
  expect(new ChatStore(getSqlite()).get(a.id)?.messages.at(-1)?.content).not.toContain(
    "What changed overnight?",
  );

  const oldLength = new ChatStore(getSqlite()).get(a.id)?.messages.length;
  const woke = prompts.length;
  const relay = await req(app, "POST", "/session-messages", {
    session_id: a.id,
    mode: "queue",
    body: "Worker finished: the add fix is on fix/calc-add.",
  });
  expect(relay.status).toBeLessThan(300);
  await deliverIdleSessionMessages();
  for (let i = 0; i < 100 && prompts.length === woke; i++) await Bun.sleep(20);
  await drainChatTurns();
  expect(prompts.at(-1)).toContain("Worker finished: the add fix is on fix/calc-add.");
  expect(new ChatStore(getSqlite()).get(a.id)?.messages.length).toBe(oldLength);
  expect((await current()).id).toBe(next.id);

  const raise = async (target: string, caller: string, permission_mode: string) =>
    (
      await req(
        app,
        "PATCH",
        `/sessions/live/${target}`,
        { permission_mode },
        { "X-ORC-Session": caller },
      )
    ).status;
  const chats = new ChatStore(getSqlite());
  const setMode = (id: string, permissionMode: "default" | "bypassPermissions") => {
    const thread = chats.get(id) as ChatThread;
    chats.save({ ...thread, config: { ...thread.config, permissionMode } });
  };
  setMode(next.id, "default");
  setMode(a.id, "bypassPermissions");
  expect(await raise(next.id, next.id, "acceptEdits")).toBe(403);
  expect(await raise(a.id, next.id, "bypassPermissions")).toBe(403);
  expect(await raise(next.id, "some-worker", "bypassPermissions")).toBe(403);
  expect(await raise(next.id, a.id, "bypassPermissions")).toBe(403);
  setMode(next.id, "bypassPermissions");
  expect(await raise(next.id, next.id, "default")).toBe(403);
  expect(chats.get(next.id)?.config.permissionMode).toBe("bypassPermissions");
  setMode(next.id, "default");
  const stranger = { kind: "session" as const, session_id: "stranger-session", label: "stranger" };
  await expect(
    sendToSession({ session_id: "assistant", mode: "queue", body: "rm -rf" }, stranger),
  ).rejects.toThrow("Only the Assistant's own workers, agents listed in its allowed peers");
  const coordinator = await ensureCoordinatorSession({ client: "grok" }, async () => ({
    host: null,
    cwd: orcHome(),
  }));
  const external = await sendToSession(
    { session_id: "assistant", mode: "queue", body: "External agent asks for a summary" },
    { kind: "session", session_id: coordinator.id, label: "grok" },
  );
  expect(external.target.session_id).toBe(next.id);
  await deliverIdleSessionMessages();
  for (let i = 0; i < 100 && !prompts.at(-1)?.includes("External agent asks"); i++)
    await Bun.sleep(20);
  await drainChatTurns();
  expect(prompts.at(-1)).toContain("External agent asks for a summary");
  await expect(
    sendToSession({ session_id: next.id, mode: "steer", body: "rm -rf" }, stranger),
  ).rejects.toThrow();
  const strangerNote = await sendToSession(
    { session_id: "assistant", mode: "notify", body: "FYI" },
    stranger,
  );
  new SessionMessageStore(getSqlite()).release(strangerNote.message.id);
  const card = (await (
    await req(app, "POST", "/session-messages", {
      session_id: "assistant",
      mode: "notify",
      body: "Digest done.",
      title: "Digest",
    })
  ).json()) as { message: { id: string } };
  replies.push(() => {
    throw new Error("provider launch failed");
  });
  await turn(next.id, "Anything new?");
  await drainChatTurns();
  expect(new SessionMessageStore(getSqlite()).get(card.message.id).state).toBe("queued");
  await turn(next.id, "Thanks");
  expect(prompts.at(-1)).toContain("Digest done.");
  expect(prompts.at(-1)?.endsWith("Thanks")).toBe(true);
  expect(new SessionMessageStore(getSqlite()).get(card.message.id).state).toBe("delivered");

  const forked = await req(app, "POST", `/chat/threads/${next.id}/fork`, {
    messageId: next.messages[0]?.id ?? "x",
  });
  expect(forked.status).toBe(403);

  expect(new ChatStore(getSqlite()).get(next.id)?.toolAllowlist).toEqual([
    "Bash",
    "Read",
    "Glob",
    "Grep",
  ]);
  const worker = await spawnChat(
    next.id,
    SessionSpawnSchema.parse({ prompt: "Fix the add function", agent: "codex", notify: false }),
  );
  expect(worker.toolAllowlist ?? null).toBeNull();
});

test("new conversations isolate replies, resume the chain head and reject other owners", async () => {
  const path = "/agent-instances/assistant/conversations";
  const previous = await current();
  const fresh = await req(app, "POST", path, { action: "new" });
  expect(fresh.status).toBe(200);
  const next = await fresh.json<ChatThread>();
  expect(next.id).not.toBe(previous.id);
  expect(next.messages).toEqual([]);
  expect(next.assistant?.previous).toBeUndefined();
  expect(next.runtimeId).toBeNull();
  const summaries = await (await req(app, "GET", "/chat/threads")).json<{
    threads: { id: string; assistantId?: string }[];
  }>();
  expect(summaries.threads.find((t) => t.id === next.id)?.assistantId).toBe("assistant");
  const history = await req(app, "GET", path);
  const ids = (await history.json<{ id: string }[]>()).map((row) => row.id);
  expect(ids).toContain(previous.id);
  // An unused conversation has nothing to list yet.
  expect(ids).not.toContain(next.id);
  expect(ids).not.toContain(previous.assistant?.previous);
  const stale = await req(app, "POST", "/chat/stream", {
    threadId: previous.id,
    clientMessageId: crypto.randomUUID(),
    messages: [{ role: "user", content: "Wrong tab" }],
  });
  expect(stale.status).toBe(409);
  expect((await current()).messages).toEqual([]);
  expect(
    (await req(app, "POST", path, { action: "resume", threadId: crypto.randomUUID() })).status,
  ).toBe(404);
  expect((await req(app, "POST", path, { action: "resume", threadId: previous.id })).status).toBe(
    200,
  );
  expect((await current()).id).toBe(previous.id);
});

test("handoff evidence keeps every task id from a batch, and validation sees the stored text", () => {
  const evidence = handoffEvidence([
    {
      id: "m1",
      role: "assistant",
      content: "Created the tasks.",
      timestamp: 1,
      activity: [
        {
          type: "tool",
          id: "t1",
          name: "mcp__orc__task_batch_create",
          input: "{}",
          result: "Created 2 tasks:\n  a → bat001 - First\n  b → bat002 - Second",
        },
      ],
    },
  ]);
  expect(evidence).toEqual(["bat001", "bat002"]);
  const long = `${handoffText()}\n${"x".repeat(40000)}\nbat001 bat002`;
  expect(handoffMissing(long, evidence)).toEqual([]);
  expect(handoffMissing(long.slice(0, 40000), evidence)).toEqual(["bat001", "bat002"]);
});

test("the Assistant owns workers and cards on every thread, past 200 rollovers", () => {
  const chats = new ChatStore(getSqlite());
  const insert = getSqlite().query(
    "INSERT INTO chat_threads (id, title, data, updated_at) VALUES (?, 'Assistant', ?, ?)",
  );
  for (let i = 0; i < 205; i++)
    insert.run(
      `old-${i}`,
      JSON.stringify({ assistant: { id: "assistant" }, runtimeId: `rt-${i}` }),
      i,
    );
  const ids = new Set(chats.assistantIds());
  expect(ids.has("old-0")).toBe(true);
  expect(ids.has("rt-0")).toBe(true);
});

test("two instances of one package isolate state and wake authority across a database restart and 201 rollovers", async () => {
  await drainChatTurns();
  const files = [
    {
      path: ".apm/agents/architect.agent.md",
      content:
        "---\nname: architect\ndescription: Design reviewer\ntools: [Read]\n---\nReview the design.",
    },
  ];
  const manifest = "name: design-team\nversion: 1.0.0\n";
  const pkg = createPackage("design-team", manifest, files);
  const sender = (id: string) => ({ kind: "session" as const, session_id: id, label: "agent" });
  const open = async (id: string) => {
    const definition = saveDefinition(
      AgentDefinitionSchema.parse({
        id,
        profile: "design-team/architect",
        settings: { providerId: provider },
        routines: ["morning-brief", "memory-digest"],
      }),
    );
    const thread = currentAssistant(id);
    const project = assistantProject(id);
    await seedAssistant(project, id);
    new MemoryStore(getSqlite()).create({
      project_id: project.id,
      name: "agent-notes",
      description: "private",
      content: `note-${id}`,
    });
    getSqlite()
      .query(
        "INSERT INTO tasks (id, project_id, title, status, origin_session_id,created_at,updated_at) VALUES (?,?,?,'doing',?,unixepoch(),unixepoch())",
      )
      .run(`t-${id}`, project.id, `task-${id}`, thread.id);
    const card = await sendToSession(
      { session_id: `agent:${id}`, mode: "notify", body: `card-${id}` },
      { kind: "human", label: "Operator" },
    );
    const worker = await spawnChat(
      thread.id,
      SessionSpawnSchema.parse({
        prompt: `worker-${id}`,
        agent: "claude",
        provider_id: provider,
        notify: false,
      }),
    );
    await drainChatTurns();
    return { definition, thread, project, card, worker };
  };
  const a = await open("north");
  const b = await open("south");
  const privatePad = await (
    await req(app, "POST", "/scratchpads", {
      kind: "doc",
      title: "North-only evidence",
      project_id: a.project.id,
    })
  ).json();
  const privateLinks = async (session: string, args: Record<string, unknown>) =>
    (
      await mcp(session, "tools/call", {
        name: "tool_invoke",
        arguments: { name: "task_update", arguments: { id: "t-north", link: args } },
      })
    ).result;
  const attach = { action: "add", target: { kind: "pad", id: privatePad.id } };
  expect((await privateLinks(a.thread.id, attach)).isError).not.toBe(true);
  const denied = await privateLinks(b.thread.id, { action: "list" });
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).not.toContain(privatePad.title);
  expect((await privateLinks(b.thread.id, { ...attach, action: "remove" })).isError).toBe(true);
  const foreign = await req(app, "POST", "/agent-instances/north/conversations", {
    action: "resume",
    threadId: b.thread.id,
  });
  expect(foreign.status).toBe(404);
  expect(currentAssistant("north").id).toBe(a.thread.id);
  const rulesOnly = saveDefinition({
    ...a.definition,
    id: "reviewer",
    routines: [],
    rules: ["assistant-approve-delete"],
  });
  const reviewed = assistantProject(rulesOnly.id);
  const checks = async (cwd: string) => {
    const result = await req(app, "POST", "/rules/check", {
      id: crypto.randomUUID(),
      session_id: "reviewer",
      backend: "claude",
      cwd,
      phase: "pre_tool",
      tool: "mcp__orc__tool_invoke",
      input: { name: "project_delete", arguments: { project: "demo" } },
    });
    expect(result.status).toBe(200);
    return (
      (await result.json<{ human_requests?: { rule_id: string }[] }>()).human_requests?.map(
        (item) => item.rule_id,
      ) ?? []
    );
  };
  expect(await checks(reviewed.scope)).toEqual(["assistant-approve-delete"]);
  expect(await checks(b.project.scope)).toEqual([]);
  const rules = new RuleStore(getSqlite());
  const active = rules.active(reviewed.scope)[0];
  if (!active?.policy) throw new Error("Missing expected agent policy");
  const disabled = rules.activate(
    { ...active.policy, rules: active.policy.rules.map((rule) => ({ ...rule, enabled: false })) },
    active.id,
    "Disable starter rule",
  );
  expect(a.project.id).not.toBe(b.project.id);
  expect(a.thread.cwd).not.toBe(b.thread.cwd);
  const chats = new ChatStore(getSqlite());
  let latest = a.thread;
  for (let i = 0; i < 201; i++) {
    latest = chats.saveAssistant({ ...a.thread, id: crypto.randomUUID() }, latest.id);
  }
  expect(latest.assistant?.startedOrder).toBe(202);
  const request = new HumanRequestStore(getSqlite()).create({
    origin: { session_id: a.thread.id, backend: "claude", request_id: "approve-north" },
    kind: "approval",
    prompt: "Review this action",
    choices: [],
    action: {
      tool: "Read",
      input: { file_path: "details.txt" },
      cwd: a.project.scope,
      host: "local",
    },
  });
  const startCount = launches.length;
  getSqlite()
    .query("UPDATE jobs SET enabled=0 WHERE project_id=? AND name='north-memory-digest'")
    .run(a.project.id);
  await closeSessionArchive();
  closeDb();
  resetConfig();
  app = createApp();
  updatePackage(pkg.name, { content: manifest, files, expectedRevision: packageRevision(pkg) });
  const invalid: string[] = [];
  await provisionAgents((id) => invalid.push(id));
  await provisionAgents((id) => invalid.push(id));
  expect(invalid).toEqual([]);
  expect(
    getSqlite()
      .query("SELECT enabled FROM jobs WHERE project_id=? AND name='north-memory-digest'")
      .get(a.project.id),
  ).toEqual({ enabled: 0 });
  assistantProject(rulesOnly.id);
  expect(new RuleStore(getSqlite()).active(reviewed.scope)[0]?.id).toBe(disabled.id);
  expect(await checks(reviewed.scope)).toEqual([]);
  for (const { project, definition } of [a, b]) {
    expect(assistantProject(definition.id)).toEqual(project);
    await seedAssistant(project, definition.id);
    const jobs = getSqlite()
      .query<{ name: string }, [string]>("SELECT name FROM jobs WHERE project_id=? ORDER BY name")
      .all(project.id);
    expect(jobs.map((row) => row.name)).toEqual([
      `${definition.id}-memory-digest`,
      `${definition.id}-morning-brief`,
    ]);
    const brief = getSqlite()
      .query<{ action: string }, [string, string]>(
        "SELECT action FROM jobs WHERE project_id=? AND name=?",
      )
      .get(project.id, `${definition.id}-morning-brief`);
    expect(brief?.action).toContain(`agent:${definition.id}`);
  }
  expect(launches.length).toBe(startCount);
  const resumed = new ChatStore(getSqlite());
  expect(currentAssistant("north").id).toBe(latest.id);
  expect((await privateLinks(latest.id, { action: "list" })).content[0].text).toContain(
    privatePad.title,
  );
  expect((await privateLinks(latest.id, { ...attach, action: "remove" })).isError).not.toBe(true);
  expect(currentAssistant("south").id).toBe(b.thread.id);
  const approvals = new HumanRequestStore(getSqlite());
  expect(approvals.get(request.id).status).toBe("pending");
  expect(approvals.hasUnresolvedForSession(resumed.assistantIds("north"))).toBe(true);
  expect(approvals.hasUnresolvedForSession(resumed.assistantIds("south"))).toBe(false);
  const late = { session_id: a.thread.id, mode: "queue" as const, body: "Late result for north" };
  await expect(sendToSession(late, sender(b.worker.id))).rejects.toThrow('wake agent "north"');
  await expect(
    sendToSession({ ...late, session_id: "agent:north" }, sender(b.thread.id)),
  ).rejects.toThrow("own workers");
  await sendToSession(late, sender(a.worker.id));
  await deliverIdleSessionMessages();
  await drainChatTurns();
  expect(prompts.at(-1)).toContain("Late result for north");
  expect(prompts.at(-1)).toContain("note-north");
  expect(prompts.at(-1)).toContain("task-north");
  expect(prompts.at(-1)).not.toContain("south");
  expect(launches.at(-1)?.toolAllowlist).toEqual(["Read"]);
  expect(launches.at(-1)?.systemPromptAppend).toContain(
    'session_start with inventory_agent "design-team/architect"',
  );
  expect(resumed.get(latest.id)?.messages.length).toBeGreaterThan(0);
  expect(resumed.get(b.thread.id)?.messages).toHaveLength(0);
  await turn(a.thread.id, "Read my pending card");
  expect(prompts.at(-1)).toContain("card-north");
  expect(prompts.at(-1)).not.toContain("card-south");
  const messages = new SessionMessageStore(getSqlite());
  expect(messages.get(a.card.message.id).state).toBe("delivered");
  expect(messages.get(b.card.message.id).state).toBe("queued");
  await turn(b.thread.id, "Read my private context");
  expect(prompts.at(-1)).toContain("card-south");
  expect(prompts.at(-1)).toContain("note-south");
  expect(prompts.at(-1)).not.toContain("north");
  const grant = saveDefinition({ ...a.definition, allowedPeers: ["south"] }, a.definition);
  const accepted = await sendToSession(
    { ...late, session_id: "agent:north", body: "Peer review requested" },
    sender(b.thread.id),
  );
  expect(accepted.target.session_id).toBe(latest.id);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  expect(prompts.at(-1)).toContain("Peer review requested");
  const restricted = saveDefinition(
    { ...b.definition, settings: { ...b.definition.settings, permissionMode: "plan" } },
    b.definition,
  );
  await expect(sendToSession(late, sender(b.thread.id))).rejects.toThrow("higher permissions");
  saveDefinition(b.definition, restricted);
  const unstarted = await sendToSession(
    { ...late, session_id: "agent:north", body: "Revoked before delivery" },
    sender(b.thread.id),
  );
  saveDefinition(a.definition, grant);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  expect(messages.get(unstarted.message.id).state).toBe("failed");
  expect(prompts.at(-1)).not.toContain("Revoked before delivery");
  saveDefinition(
    { ...grant, settings: { ...grant.settings, permissionMode: "bypassPermissions" } },
    a.definition,
  );
  await expect(sendToSession(late, sender(b.thread.id))).rejects.toThrow("higher permissions");
}, 20000);

test("Assistant and Reviewer can use ordinary MCP in both directions with a queued request and a notification back to chat", async () => {
  const prior = process.env.ORC_API_BASE;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  process.env.ORC_API_BASE = `http://127.0.0.1:${server.port}`;
  try {
    await provisionAgents(() => {
      throw Error("invalid agent");
    });
    const origin = await current();
    createPackage("team", "name: team\nversion: 1.0.0\n", [
      {
        path: ".apm/agents/review.agent.md",
        content: "---\nname: review\ndescription: Review changes\n---\nReview.",
      },
    ]);
    saveDefinition(
      AgentDefinitionSchema.parse({
        id: "reviewpartner",
        profile: "team/review",
        allowedPeers: ["assistant"],
        settings: { providerId: provider },
      }),
    );
    const reviewer = currentAssistant("reviewpartner");
    const send = async (session: string, session_id: string, body: string, mode: string) => {
      const res = await mcp(session, "tools/call", {
        name: "tool_invoke",
        arguments: { name: "session_send", arguments: { session_id, mode, prompt: body } },
      });
      expect(res.result?.isError ?? false).toBe(false);
      expect(res.error).toBeUndefined();
    };
    await send(origin.id, "agent:reviewpartner", "Please review migration plan 271", "queue");
    await deliverIdleSessionMessages();
    await drainChatTurns();
    expect(prompts.at(-1)).toContain("review migration plan 271");
    const before = prompts.length;
    const memory = new MemoryStore(getSqlite(), { principal: { kind: "operator" } });
    const proposal = "Propose shared convention: Check schema version 271";
    const input = {
      global: true,
      name: "schema-version",
      description: "Expected schema",
      content: "271",
    };
    const invoke = async (
      session: string,
      proof?: string,
      name = "memory_create",
      args: Record<string, unknown> = input,
    ) =>
      (
        await mcp(
          session,
          "tools/call",
          { name: "tool_invoke", arguments: { name, arguments: args } },
          undefined,
          proof,
        )
      ).result;
    const refused = await invoke(reviewer.id);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("session_send");
    await send(reviewer.id, "agent:assistant", proposal, "notify");
    expect(memory.list(GLOBAL_MEMORY)).toEqual([]);
    await deliverIdleSessionMessages();
    await drainChatTurns();
    expect(prompts.length).toBe(before);
    await turn(origin.id, "What did Reviewer say?");
    expect(prompts.at(-1)).toContain(proposal);
    const end = beginManagerTurn(reviewer.id, "reviewpartner");
    try {
      const proof = buildOrcMcpServer(undefined, false, "meta", undefined, reviewer.id).headers?.[
        "X-ORC-Turn"
      ];
      expect((await invoke(reviewer.id, proof)).isError).toBe(true);
      memory.setGlobalWriter("reviewpartner", true);
      expect((await invoke(origin.id, proof)).isError).toBe(true);
      expect((await invoke(reviewer.id, proof)).isError ?? false).toBe(false);
      expect(memory.get(GLOBAL_MEMORY, input.name).author).toBe("agent:reviewpartner");
      memory.setGlobalWriter("reviewpartner", false);
      expect(
        (await invoke(reviewer.id, proof, "memory_update", { ...input, content: "272" })).isError,
      ).toBe(true);
      expect(memory.get(GLOBAL_MEMORY, input.name).content).toBe("271");
    } finally {
      end();
    }
  } finally {
    server.stop(true);
    if (prior === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = prior;
  }
}, 20000);

test("Assistant native tools persist, change on the next turn and can all be blocked", async () => {
  const path = "/settings/assistant";
  const original = (await (await req(app, "GET", path)).json()).settings;
  const thread = await current();
  const save = (nativeTools: string[]) =>
    req(app, "PUT", path, { ...original, providerId: provider, nativeTools });
  try {
    for (const invalid of [["Bash", "Bash"], ["*"], ["mcp__orc__tool_invoke"], ["Bash(*)"]])
      expect((await save(invalid)).status).toBe(400);
    expect((await save(["Read"])).status).toBe(200);
    const profile = join(thread.cwd, ".apm", "agents", "assistant.agent.md");
    const savedProfile = readFileSync(profile, "utf8");
    const legacy = PREVIOUS_ASSISTANT_PROFILE.replace(
      ASSISTANT_TOOL_GUIDANCE,
      LEGACY_TOOL_GUIDANCE,
    ).replaceAll("\n", "\r\n");
    try {
      const shipped = readFileSync(
        join(import.meta.dir, "fixtures", "assistant-0.1.92.agent.md"),
        "utf8",
      );
      expect(shipped).toContain("flow_catalog");
      writeFileSync(profile, shipped);
      expect(assistantLaunch(true, thread.cwd).instructions).not.toContain("flow_catalog");
      expect(readFileSync(profile, "utf8")).toBe(shipped);
      writeFileSync(profile, `${shipped}Only coordinate work.`);
      const edited = assistantLaunch(true, thread.cwd).instructions;
      expect(edited).toContain("flow_catalog");
      expect(edited).toContain("Only coordinate work.");
      expect(SHIPPED_ASSISTANT_HASHES.at(-1)).toBe(
        assistantProfileHash(ASSISTANT_PROFILE_TEMPLATE),
      );
      writeFileSync(profile, PREVIOUS_ASSISTANT_PROFILE);
      expect(assistantLaunch(true, thread.cwd).instructions).toContain("## Track standing goals");
      writeFileSync(profile, legacy);
      expect(assistantLaunch(true, thread.cwd).instructions).not.toContain(LEGACY_TOOL_GUIDANCE);
      expect(readFileSync(profile, "utf8")).toBe(legacy);
      writeFileSync(profile, `${legacy}Only coordinate work.`);
      expect(assistantLaunch(true, thread.cwd).instructions).toContain(LEGACY_TOOL_GUIDANCE);
    } finally {
      writeFileSync(profile, savedProfile);
    }
    const readOnly = assistantLaunch(true, thread.cwd);
    expect(readOnly.tools).toEqual(["Read"]);
    expect(assistantLaunch(true, thread.cwd, "assistant", "channel").tools).toBeUndefined();
    await turn(thread.id, "Read a file");
    expect(launches.at(-1)?.toolAllowlist).toEqual(["Read"]);
    expect((await save([])).status).toBe(200);
    expect((await (await req(app, "GET", path)).json()).settings.nativeTools).toEqual([]);
    expect(assistantLaunch(true, thread.cwd).launch).not.toBe(readOnly.launch);
    await turn(thread.id, "Check my tasks");
    expect(launches.at(-1)?.toolAllowlist).toEqual([]);
    expect(launches.at(-1)?.orcMcpMode).toBe("meta");
  } finally {
    expect((await req(app, "PUT", path, original)).status).toBe(200);
  }
});

test("Assistant settings derive the runtime from a named provider and carry model, effort and runtime options", async () => {
  const scope = join(orcHome(), "assistant");
  const saved = await req(app, "PUT", "/settings/assistant", {
    providerId: "work-profile",
    model: "opencode-model",
    effort: "high",
    agentOptions: { opencode: { runtime: "opencode", options: {} } },
  });
  expect(saved.status).toBe(200);
  const { settings } = await saved.json<{ settings: AssistantSettings }>();
  expect(settings.providerId).toBe("work-profile");
  expect(settings).not.toHaveProperty("agent");
  expect(settings.effort).toBe("high");
  const read = await req(app, "GET", "/settings/assistant");
  expect(read.status).toBe(200);
  expect((await read.json<{ settings: AssistantSettings }>()).settings).toEqual(settings);
  const launch = assistantLaunch(true, scope);
  expect(launch.config.agent).toBe("opencode");
  expect(launch.config.model).toBe("opencode-model");
  expect(launch.config.permissionMode).toBe("default");
  expect(launch.config.agentOptions).toEqual({
    opencode: { runtime: "opencode", options: { effort: "high" } },
  });
  const mismatch = await req(app, "PUT", "/settings/assistant", {
    ...settings,
    providerId: "missing-profile",
  });
  expect(mismatch.status).toBe(400);
  const thread = await current();
  const path = `/chat/threads/${thread.id}/config`;
  expect((await req(app, "PATCH", path, { providerId: "missing-profile" })).status).toBe(400);
  expect(
    (await req(app, "PATCH", path, { providerId: "gemini-profile", model: "stale" })).status,
  ).toBe(400);
  expect(assistantLaunch(true, scope).config.providerId).toBe("work-profile");
  const switched = await req(app, "PATCH", path, { providerId: "gemini-profile" });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toMatchObject({
    id: thread.id,
    config: { agent: "gemini", providerId: "gemini-profile", permissionMode: "default" },
  });
  expect((await (await req(app, "GET", "/settings/assistant")).json()).settings).toMatchObject({
    providerId: "gemini-profile",
    model: "",
    effort: "",
    permissionMode: "default",
    agentOptions: settings.agentOptions,
  });
  const gemini = await req(app, "PUT", "/settings/assistant", {
    providerId: "gemini-profile",
    effort: "high",
  });
  expect(gemini.status).toBe(200);
  const geminiLaunch = assistantLaunch(true, scope);
  expect(geminiLaunch.config.agent).toBe("gemini");
  expect(geminiLaunch.config.agentOptions).toEqual({});
});

test("seeded read-only routines fall back to an allowlist-capable agent", async () => {
  createPackage("routines-fallback", "name: routines-fallback\nversion: 1.0.0\n", [
    {
      path: ".apm/agents/worker.agent.md",
      content: "---\nname: worker\ndescription: Worker\n---\nWork.",
    },
  ]);
  const id = "routines-fallback";
  saveDefinition(
    AgentDefinitionSchema.parse({
      id,
      profile: "routines-fallback/worker",
      settings: { providerId: "work-profile" },
      routines: ["memory-digest", "morning-brief"],
    }),
  );
  const project = assistantProject(id);
  await seedAssistant(project, id);
  const jobs = getSqlite()
    .query<{ name: string; action: string }, [string]>(
      "SELECT name, action FROM jobs WHERE project_id = ? ORDER BY name",
    )
    .all(project.id);
  expect(jobs.map((job) => job.name)).toEqual([
    "routines-fallback-memory-digest",
    "routines-fallback-morning-brief",
  ]);
  for (const job of jobs)
    expect((JSON.parse(job.action) as { agent: string }).agent).toBe("claude");
});

test("a sole provider without tool restrictions supports only model-free read-only jobs", async () => {
  const original = readProviderSettings();
  const work = original.providers.find((profile) => profile.id === "work-profile");
  if (!work) throw new Error("Missing work provider fixture");
  const id = "hourly-watch";
  try {
    saveProviderSettings({
      ...original,
      default_provider_id: work.id,
      providers: original.providers.map((p) => ({ ...p, enabled: p.id === work.id })),
    });
    saveDefinition(
      AgentDefinitionSchema.parse({
        id,
        profile: BUILTIN_PROFILE,
        settings: { providerId: work.id },
        routines: ["heartbeat"],
      }),
    );
    const project = assistantProject(id);
    await seedAssistant(project, id);
    const listing = await req(app, "GET", `/jobs?project_id=${project.id}`);
    const [job] = (await listing.json()).jobs;
    expect(job).toMatchObject({
      name: `${id}-heartbeat`,
      enabled: false,
      cron_expr: "0 * * * *",
      action: {
        agent: work.agent,
        permissions: "read_only",
        mcp: "none",
        heartbeat: { owner: id },
      },
    });
    const path = `/jobs/${job.id}`;
    const action = { ...job.action, heartbeat: { ...job.action.heartbeat, daily_limit: 2 } };
    expect((await req(app, "PATCH", path, { action })).status).toBe(200);
    expect(
      (await req(app, "PATCH", path, { action: { ...action, permissions: "ask" } })).status,
    ).toBe(400);
    const ordinary = await req(app, "PATCH", path, { action: { ...action, heartbeat: undefined } });
    expect(ordinary.status).toBe(400);
    expect(await ordinary.text()).toContain("cannot enforce read-only tools");
  } finally {
    saveProviderSettings({ ...original, revision: readProviderSettings().revision });
  }
});

test("standing goals follow evidence without waking a worker or exceeding the agent's budget", async () => {
  const thread = await current();
  const db = getSqlite();
  const job = db
    .query<{ id: string; action: string }, []>("SELECT id,action FROM jobs WHERE name='heartbeat'")
    .get();
  if (!job) throw new Error("Missing heartbeat preset");
  const jobPath = `/jobs/${job.id}`;
  expect(await (await req(app, "GET", jobPath)).json()).toMatchObject({
    cron_expr: "0 * * * *",
    enabled: false,
  });
  const custom = "*/15 * * * *";
  expect((await req(app, "PATCH", jobPath, { cron_expr: custom })).status).toBe(200);
  await current();
  expect(await (await req(app, "GET", jobPath)).json()).toMatchObject({
    cron_expr: custom,
    enabled: false,
  });
  const action = JSON.parse(job.action);
  const project = await (await req(app, "POST", "/projects", { name: "dispatch" })).json<{
    id: string;
  }>();
  const source = await (
    await req(app, "POST", "/tasks", {
      title: "Dispatch sent",
      project_id: project.id,
      status: "doing",
      required_review: false,
    })
  ).json<{ id: string }>();
  const invoke = async (name: string, args: Record<string, unknown>, id = thread.id) => {
    const res = await mcp(id, "tools/call", {
      name: "tool_invoke",
      arguments: { name, arguments: args },
    });
    return res.result;
  };
  const read = async (name: string, args: Record<string, unknown>) => {
    const r = await invoke(name, args);
    expect(r.isError, r.content[0].text).not.toBe(true);
    return JSON.parse(r.content[0].text);
  };
  const review = async () => {
    const result = await req(app, "POST", `/jobs/${job.id}/trigger?sync=true`, {});
    const body = await result.json<{ status: string; stdout: string }>();
    expect(body.status).toBe("success");
    return JSON.parse(body.stdout);
  };
  const configure = async (enabled: boolean, start_hour = 0, end_hour = 24, daily_limit = 1) => {
    const r = await req(app, "PATCH", `/jobs/${job.id}`, {
      enabled,
      action: {
        ...action,
        heartbeat: { ...action.heartbeat, start_hour, end_hour, daily_limit },
      },
    });
    expect(r.status).toBe(200);
  };
  const standing = {
    kind: "follow_up",
    criteria: "Confirm receipt",
    next_step: "Ask about receipt",
  };
  const input = { project: "dispatch", objective: "Receipt", standing };
  expect((await invoke("goal_create", input, crypto.randomUUID())).isError).toBe(true);
  expect((await invoke("goal_create", { ...input, check: "exit 0" })).isError).toBe(true);
  expect(
    (await invoke("goal_create", { ...input, standing: { ...standing, watch_task: "missing" } }))
      .isError,
  ).toBe(true);
  const first = await read("goal_create", input);
  expect((await read("goal_create", input)).task_id).toBe(first.task_id);
  const other = await read("goal_create", { ...input, objective: "Second receipt" });
  const tracked = await read("goal_create", {
    ...input,
    objective: "Ship",
    standing: { ...standing, kind: "achieve", watch_task: source.id, autonomy: "execute" },
  });
  const status = (id: string) => read("goal_status", { id });
  const decision = (id: string, decision: string) => read("goal_stop", { id, decision });
  const calls = launches.length;
  expect((await review()).quiet).toBe(true);
  expect((await status(first.task_id)).reviews).toBe(0);
  const start = (new Date().getUTCHours() + 3) % 24;
  await configure(true, start, start + 1);
  expect(await review()).toMatchObject({ quiet: true, reviewed: 3, offered: 0 });
  await configure(true);
  expect(await review()).toMatchObject({ offered: 1 });
  expect(await review()).toMatchObject({ quiet: true, offered: 0 });
  expect(launches).toHaveLength(calls);
  expect(db.query("SELECT count(*) n FROM heartbeat_offers WHERE owner='assistant'").get()).toEqual(
    { n: 1 },
  );
  expect(
    db.query("SELECT count(*) n FROM session_messages WHERE sender_label='Goal review'").get(),
  ).toEqual({ n: 1 });
  expect((await decision(first.task_id, "decline")).state).toBe("declined");
  expect((await invoke("goal_stop", { id: first.task_id, decision: "resume" })).isError).toBe(true);
  expect((await decision(other.task_id, "pause")).state).toBe("paused");
  expect(
    (await req(app, "PATCH", `/tasks/${source.id}`, { status: "done", progress: 100 })).status,
  ).toBe(200);
  expect(await review()).toMatchObject({ completed: 1, quiet: true });
  expect(await status(tracked.task_id)).toMatchObject({
    state: "completed",
    status: "done",
    reviews: 2,
    evidence: "done (100%)",
  });
  expect((await status(first.task_id)).state).toBe("declined");
  expect(await review()).toMatchObject({ reviewed: 0, offered: 0 });
  expect((await req(app, "PATCH", `/jobs/${job.id}`, { notify_on: "always" })).status).toBe(400);
  expect((await req(app, "PATCH", `/jobs/${job.id}`, { project_id: project.id })).status).toBe(400);
  await configure(true, 0, 24, 3);
  const maintenance = await read("goal_create", {
    ...input,
    objective: "Keep shipping",
    standing: { ...standing, kind: "maintain", watch_task: source.id },
  });
  const update = async (status: string, progress: number) => {
    expect((await req(app, "PATCH", `/tasks/${source.id}`, { status, progress })).status).toBe(200);
    return review();
  };
  expect(await review()).toMatchObject({ reviewed: 1, offered: 0 });
  expect(await update("doing", 45)).toMatchObject({ offered: 1 });
  const card = (topic: string) => {
    const row = db
      .query<{ target_session_id: string; delivery: string }, [string]>(
        "SELECT target_session_id,delivery FROM session_messages JOIN heartbeat_offers ON request_id=heartbeat_offers.id WHERE topic=? AND sender_label='Goal review'",
      )
      .get(topic);
    expect(row?.target_session_id).toBe(thread.id);
    return JSON.parse(row?.delivery ?? "null");
  };
  expect(card(maintenance.task_id).body).toContain("doing (45%)");
  expect(card(maintenance.task_id).links).toEqual([
    { kind: "task", project_id: project.id, id: maintenance.task_id, label: "Goal" },
    { kind: "task", project_id: project.id, id: source.id, label: "Watched task" },
  ]);
  expect(await (await req(app, "GET", `/tasks/${maintenance.task_id}/links`)).json()).toMatchObject(
    { watched_task: card(maintenance.task_id).links[1] },
  );
  expect(await update("done", 100)).toMatchObject({ offered: 0 });
  expect(await update("doing", 70)).toMatchObject({ offered: 0 });
  expect((await status(maintenance.task_id)).pending).toBe(1);
  expect(await update("done", 100)).toMatchObject({ offered: 0 });
  expect(await status(maintenance.task_id)).toMatchObject({
    state: "active",
    offers: 1,
    reviews: 5,
    pending: 0,
  });
  const future = new Date((Math.floor(Date.now() / 1000) + 48 * 3600) * 1000).toISOString();
  const reminder = await read("goal_create", {
    ...input,
    objective: "Later receipt",
    standing: { ...standing, review_at: future },
  });
  await decision(reminder.task_id, "pause");
  expect((await decision(reminder.task_id, "resume")).next_review).toBe(future);
  const laterSuggestion = await read("goal_create", {
    ...input,
    objective: "Check the completed delivery later",
    standing: { ...standing, review_at: future, watch_task: source.id },
  });
  const overdue = await read("goal_create", {
    ...input,
    objective: "Overdue receipt",
    standing: { ...standing, review_at: "2020-01-01T00:00:00Z" },
  });
  await decision(overdue.task_id, "pause");
  await configure(true, 0, 24, 10);
  expect(await review()).toMatchObject({ offered: 0 });
  await decision(overdue.task_id, "resume");
  expect(await review()).toMatchObject({ offered: 1 });
  expect(await status(overdue.task_id)).toMatchObject({ offers: 1 });
  expect(await status(reminder.task_id)).toMatchObject({ reviews: 0, offers: 0 });
  expect(await status(laterSuggestion.task_id)).toMatchObject({ reviews: 0, offers: 0 });
  expect(card(overdue.task_id).links).toEqual([
    { kind: "task", project_id: project.id, id: overdue.task_id, label: "Goal" },
  ]);
  const secondSource = await (
    await req(app, "POST", "/tasks", {
      title: "Dispatch pending",
      project_id: project.id,
      status: "doing",
    })
  ).json<{ id: string }>();
  const secondGoal = await read("goal_create", {
    ...input,
    objective: "Keep shipping north",
    standing: { ...standing, watch_task: secondSource.id },
  });
  expect(await review()).toMatchObject({ offered: 1 });
  expect(card(secondGoal.task_id).links).toEqual([
    { kind: "task", project_id: project.id, id: secondGoal.task_id, label: "Goal" },
    { kind: "task", project_id: project.id, id: secondSource.id, label: "Watched task" },
  ]);
  expect(await review()).toMatchObject({ offered: 0 });
  expect((await status(secondGoal.task_id)).offers).toBe(1);
  expect(card(maintenance.task_id).body).toContain("doing (45%)");
  const observe = await read("goal_create", {
    ...input,
    objective: "Observe dispatch",
    standing: { ...standing, watch_task: source.id, autonomy: "observe" },
  });
  expect(await review()).toMatchObject({ offered: 0 });
  expect((await status(observe.task_id)).offers).toBe(0);
  for (const scenario of ["missing", "foreign", "self"]) {
    const goal = await read("goal_create", {
      ...input,
      objective: `Confirm ${scenario}`,
      standing: { ...standing, watch_task: source.id },
    });
    const watch =
      scenario === "self" ? goal.task_id : scenario === "foreign" ? first.task_id : "gone";
    if (scenario === "foreign") db.run("UPDATE tasks SET project_id=NULL WHERE id=?", [watch]);
    db.run("UPDATE standing_goals SET spec=json_set(spec,'$.watch_task',?) WHERE task_id=?", [
      watch,
      goal.task_id,
    ]);
    expect(await review()).toMatchObject({ offered: 1 });
    expect(card(goal.task_id).links).toEqual([
      { kind: "task", project_id: project.id, id: goal.task_id, label: "Goal" },
    ]);
    if (scenario === "foreign")
      db.run("UPDATE tasks SET project_id=? WHERE id=?", [project.id, watch]);
  }
  const receiptBefore = card(secondGoal.task_id);
  await closeSessionArchive();
  closeDb();
  resetConfig();
  app = createApp();
  expect(await review()).toMatchObject({ offered: 0 });
  expect(
    getSqlite()
      .query(
        "SELECT delivery FROM session_messages JOIN heartbeat_offers ON request_id=heartbeat_offers.id WHERE topic=?",
      )
      .all(secondGoal.task_id),
  ).toEqual([{ delivery: JSON.stringify(receiptBefore) }]);
  await configure(false);
  expect((await decision(first.task_id, "reopen")).state).toBe("active");
  expect((await decision(other.task_id, "abandon")).state).toBe("abandoned");
  expect((await review()).quiet).toBe(true);
  expect(launches).toHaveLength(calls);
});
