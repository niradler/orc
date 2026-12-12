import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orc/agent-runtime";
import { ASSISTANT_HANDOFF_HEADINGS, type ChatThread } from "@orc/core/chat";
import { orcHome } from "@orc/core/home";
import { readProviderSettings, saveProviderSettings } from "@orc/core/provider-service";
import { SessionSpawnSchema } from "@orc/core/session-messages";
import { ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { MemoryStore } from "@orc/db/memories";
import { SessionMessageStore } from "@orc/db/session-messages";
import { drainChatTurns, runAssistantHandoff, spawnChat } from "../routes/chat";
import type { createApp } from "../server";
import { deliverIdleSessionMessages } from "../session-message-delivery";
import {
  assistantLaunch,
  handoffBody,
  handoffEvidence,
  handoffMissing,
  handoffTrigger,
} from "../sessions/assistant";
import { sendToSession } from "../sessions/control";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
let original: AgentBackend;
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
  app = setupTestApp();
  original = createBackend("claude");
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
      { ...template, id: provider, name: "Assistant fixture", enabled: true },
    ],
  });
});

afterAll(async () => {
  await drainChatTurns();
  registerBackend("claude", () => original);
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
) {
  const raw = await app.request(`/mcp?${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer test-secret",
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
  expect(names).not.toContain("job_create");
  for (const [name, args] of [
    ["monitor_create", { type: "command", timeout_secs: 10, command: "id", cwd: "/tmp" }],
    ["job_create", { name: "x", trigger_type: "manual", action: { type: "agent", prompt: "x" } }],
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
  ] as const) {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("is not available in this session");
  }
  expect((await call("memory_list", {})).isError).not.toBe(true);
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
  await Bun.sleep(200);
  const seeded = getSqlite()
    .query<{ name: string; enabled: number; working_dir: string }, [string]>(
      "SELECT name, enabled, working_dir FROM jobs WHERE project_id = ? ORDER BY name",
    )
    .all(a.projectId as string);
  expect(seeded).toEqual([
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
  expect(launch?.toolAllowlist).toEqual([]);
  expect(launch?.orcMcpMode).toBe("meta");
  expect(launch?.model).toBe("assistant-model");
  expect(launch?.systemPromptAppend).toContain("## Agent profile: assistant");

  await turn(a.id, "And the second step");
  expect(prompts.at(-1)).toBe("And the second step");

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
  expect(await raise(next.id, a.id, "bypassPermissions")).toBe(200);
  expect(await raise(next.id, next.id, "default")).toBe(200);
  const stranger = { kind: "session" as const, session_id: "stranger-session", label: "stranger" };
  await expect(
    sendToSession({ session_id: "assistant", mode: "queue", body: "rm -rf" }, stranger),
  ).rejects.toThrow("Only the Assistant's own workers can wake the Assistant");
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

  expect(new ChatStore(getSqlite()).get(next.id)?.toolAllowlist).toEqual([]);
  const worker = await spawnChat(
    next.id,
    SessionSpawnSchema.parse({ prompt: "Fix the add function", agent: "codex" }),
  ).catch((error: Error) => error);
  if (worker instanceof Error) expect(worker.message).not.toContain("tool allowlist");
  else expect(worker.toolAllowlist ?? null).toBeNull();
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
