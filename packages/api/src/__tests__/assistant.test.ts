import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orc/agent-runtime";
import { AssistantSettingsSchema, type ChatThread } from "@orc/core/chat";
import { loadConfig, resetConfig, updateGlobalConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import { readProviderSettings, saveProviderSettings } from "@orc/core/provider-service";
import { closeDb, getSqlite } from "@orc/db/client";
import { MemoryStore } from "@orc/db/memories";
import { closeKnowledgeService, getKnowledgeService } from "@orc/knowledge";
import { drainChatTurns } from "../routes/chat";
import { createApp } from "../server";
import { closeSessionArchive } from "../sessions/archive";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
let original: AgentBackend;
const provider = "assistant-fixture";
const ownProject = "assistant-project";
const otherProject = "ASSISTANT-PROJECT";
const launches: { id: string; options: SessionOpts }[] = [];

function fixtureSession(id: string, options: SessionOpts): AgentSession {
  launches.push({ id, options });
  return {
    id,
    systemPromptSlot: true,
    getRuntimeSessionId: () => id,
    alive: () => true,
    send: async () => {},
    close: async () => {},
    respondPermission: () => {},
    async *events(): AsyncIterable<AgentEvent> {
      yield { type: "text", data: "Verified reply" };
      yield { type: "result", data: { runtimeSessionId: id } };
    },
  };
}

beforeAll(() => {
  setupTestApp();
  closeDb();
  process.env.ORC_DB_PATH = join(orcHome(), "assistant-fixture.db");
  resetConfig();
  app = createApp();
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
  for (const name of [ownProject, otherProject]) {
    getSqlite()
      .query(
        "INSERT INTO projects (id, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
      )
      .run(name, name, Date.now(), Date.now());
  }
});

afterAll(async () => {
  await drainChatTurns();
  registerBackend("claude", () => original);
  await closeKnowledgeService();
  await closeSessionArchive();
  teardownTestApp();
});

const saveSettings = (overrides: Partial<ReturnType<typeof AssistantSettingsSchema.parse>>) =>
  req(
    app,
    "PUT",
    "/settings/assistant",
    AssistantSettingsSchema.parse({ providerId: provider, ...overrides }),
  );
async function thread(projectId: string | null, fresh = false) {
  const res = await req(app, "POST", "/chat/assistant/thread", { projectId, fresh });
  expect(res.status).toBe(200);
  return res.json<ChatThread>();
}
async function turn(threadId: string, text: string, clientMessageId = crypto.randomUUID()) {
  const response = await req(app, "POST", "/chat/stream", {
    threadId,
    clientMessageId,
    messages: [{ role: "user", content: text }],
    agent: "codex",
    model: "ignored-model",
    permissionMode: "bypassPermissions",
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Verified reply");
}

async function mcp(
  threadId: string,
  method: string,
  params?: { name: string; arguments: Record<string, unknown> },
) {
  const raw = await app.request(`/mcp?mode=meta&session=${threadId}`, {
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

test("Assistant ownership, turn retry, settings and provider context survive request boundaries", async () => {
  expect((await app.request("/api/settings/assistant")).status).toBe(401);
  expect(
    (await req(app, "GET", "/settings/assistant", undefined, { Authorization: "Bearer wrong" }))
      .status,
  ).toBe(401);
  const regularBefore = (await (await req(app, "GET", "/settings")).json()).chat;
  expect(
    (await saveSettings({ model: "pilot-model", system: "Use the pilot checklist." })).status,
  ).toBe(200);
  const created = await Promise.all([thread(ownProject), thread(ownProject)]);
  expect(created[0]?.id).toBe(created[1]?.id);
  const value = created[0];
  if (!value) throw new Error("Assistant thread was not created");
  expect(value.assistant?.id).toBe("assistant");
  expect((await thread(otherProject)).id).not.toBe(value.id);
  const firstId = crypto.randomUUID();
  await turn(value.id, "First request", firstId);
  const first = await (await req(app, "GET", `/chat/threads/${value.id}`)).json<ChatThread>();
  expect(first.config.model).toBe("pilot-model");
  expect(first.config.permissionMode).toBe("default");
  expect(first.messages.some((message) => message.id === firstId)).toBe(true);
  expect(launches[0]?.options).toMatchObject({
    systemPromptAppend: expect.stringContaining("Use the pilot checklist."),
    toolAllowlist: [],
    isolatedTools: true,
  });
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        threadId: value.id,
        clientMessageId: firstId,
        messages: [{ role: "user", content: "First request" }],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        threadId: value.id,
        projectId: otherProject,
        messages: [{ role: "user", content: "Switch project" }],
      })
    ).status,
  ).toBe(400);

  await drainChatTurns();
  await closeSessionArchive();
  closeDb();
  resetConfig();
  app = createApp();
  expect((await thread(ownProject)).id).toBe(value.id);
  await turn(value.id, "Continue same chat");
  const second = await (await req(app, "GET", `/chat/threads/${value.id}`)).json<ChatThread>();
  expect(second.runtimeId).toBe(first.runtimeId);
  expect(second.messages.filter((message) => message.role === "user")).toHaveLength(2);

  expect(
    (await saveSettings({ model: "pilot-model", system: "Use the updated checklist." })).status,
  ).toBe(200);
  await turn(value.id, "Apply new settings");
  const third = await (await req(app, "GET", `/chat/threads/${value.id}`)).json<ChatThread>();
  expect(third.id).toBe(first.id);
  expect(third.runtimeId).not.toBe(second.runtimeId);
  expect(third.messages.filter((message) => message.role === "user")).toHaveLength(3);
  expect(launches.at(-1)?.options.systemPromptAppend).toContain("Use the updated checklist.");
  expect(launches.at(-1)?.options.systemPromptAppend).toContain("use assistant_recall");
  expect((await (await req(app, "GET", "/settings")).json()).chat).toEqual(regularBefore);
  expect(loadConfig().assistant?.system).toBe("Use the updated checklist.");
});

test("fresh Assistant conversations can retrieve same-project knowledge and memory only", async () => {
  const db = getSqlite();
  const memory = new MemoryStore(db);
  memory.create({
    project_id: ownProject,
    name: "release-check",
    description: "Verified release correction",
    content: "Run the migration check.",
  });
  memory.create({
    project_id: otherProject,
    name: "release-check",
    description: "Other project log",
    content: "Foreign project marker.",
  });

  const kbIds: string[] = [];
  for (const projectId of [ownProject, otherProject]) {
    const kb = await req(app, "POST", "/kb/bases", {
      name: "Release runbooks",
      project_id: projectId,
    });
    expect(kb.status).toBe(201);
    const { id } = await kb.json<{ id: string }>();
    kbIds.push(id);
    const marker = projectId === ownProject ? "Own project handbook." : "Foreign project handbook.";
    const doc = await req(app, "POST", `/kb/bases/${id}/documents`, {
      title: "Migration checklist",
      path: "migration-checklist.md",
      content: `# Migration checklist\n\n${marker}`,
    });
    expect(doc.status).toBe(201);
  }
  await (await getKnowledgeService()).jobs.idle();
  expect((await saveSettings({ knowledge: true, memory: true })).status).toBe(200);
  const first = await thread(ownProject);
  const next = await thread(ownProject, true);
  expect(first.id).not.toBe(next.id);
  const list = await mcp(next.id, "tools/list");
  expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
    "assistant_history_search",
    "assistant_recall",
    "kb_evidence",
    "kb_search",
    "memory_list",
    "memory_read",
  ]);
  const recalled = await mcp(next.id, "tools/call", {
    name: "memory_read",
    arguments: { name: "release-check" },
  });
  expect(JSON.stringify(recalled)).toContain("Run the migration check.");
  expect(JSON.stringify(recalled)).not.toContain("Foreign project marker.");
  const otherThread = await thread(otherProject, true);
  for (const [name, args] of [
    ["memory_read", { name: "release-check" }],
    ["memory_list", {}],
  ] as const) {
    const result = await mcp(otherThread.id, "tools/call", { name, arguments: args });
    expect(JSON.stringify(result)).toContain(
      name === "memory_read" ? "Foreign project marker." : "Other project log",
    );
    expect(JSON.stringify(result)).not.toContain("Verified release correction");
  }
  const foreign = await mcp(next.id, "tools/call", {
    name: "memory_read",
    arguments: { name: "release-check", project: otherProject },
  });
  expect(foreign.result.isError).toBe(true);
  const search = await mcp(next.id, "tools/call", {
    name: "kb_evidence",
    arguments: { query: "Migration checklist", scope: "all" },
  });
  expect(JSON.stringify(search)).toContain("Own project handbook.");
  expect(JSON.stringify(search)).not.toContain("Foreign project handbook.");
  const otherEvidence = await mcp(otherThread.id, "tools/call", {
    name: "kb_evidence",
    arguments: { query: "Migration checklist", scope: "all" },
  });
  expect(JSON.stringify(otherEvidence)).toContain("Foreign project handbook.");
  expect(JSON.stringify(otherEvidence)).not.toContain("Own project handbook.");
  const forbiddenBase = await mcp(next.id, "tools/call", {
    name: "kb_search",
    arguments: { query: "Migration checklist", kb_ids: [kbIds[1]], scope: "all" },
  });
  expect(JSON.stringify(forbiddenBase)).not.toContain("Foreign project handbook.");
  const foreignDoc = await mcp(next.id, "tools/call", {
    name: "kb_read",
    arguments: { id: "foreign-doc" },
  });
  expect(foreignDoc.result.isError).toBe(true);
  const unassigned = await thread(null);
  const historyOnly = [
    expect.objectContaining({ name: "assistant_history_search" }),
    expect.objectContaining({ name: "assistant_recall" }),
  ];
  expect((await mcp(unassigned.id, "tools/list")).result.tools).toEqual(historyOnly);
  expect((await saveSettings({})).status).toBe(200);
  expect((await mcp(next.id, "tools/list")).result.tools).toEqual(historyOnly);
});

test("Assistant history stays in its conversation and scoped connections fail closed", async () => {
  const original = await thread(null, true);
  const fresh = await thread(null, true);
  await turn(original.id, "Riverstone is the chosen release procedure.");
  const read = (threadId: string, extra = {}) =>
    mcp(threadId, "tools/call", {
      name: "assistant_history_search",
      arguments: { query: "riverstone", ...extra },
    });
  expect((await read(original.id)).result.structuredContent.matches).toEqual([
    expect.objectContaining({
      role: "user",
      excerpt: "Riverstone is the chosen release procedure.",
    }),
  ]);
  expect((await read(fresh.id)).result.structuredContent.matches).toEqual([]);
  expect((await read(fresh.id, { threadId: original.id })).result.isError).toBe(true);
  const missing = await app.request(`/mcp?assistant=1&session=${crypto.randomUUID()}`, {
    method: "POST",
    headers: { Authorization: "Bearer test-secret" },
  });
  expect(missing.status).toBe(403);
});

test("Assistant recall links earlier chat evidence and scopes by immutable ownership", async () => {
  const previous = await thread(ownProject, true);
  await turn(previous.id, "Bluecopper is our release approval code.");
  const foreign = await thread(otherProject, true);
  await turn(foreign.id, "Bluecopper is unrelated in this workspace.");
  const unassigned = await thread(null, true);
  await turn(unassigned.id, "Bluecopper is unrelated in unassigned chat.");
  const fresh = await thread(ownProject, true);
  await turn(fresh.id, "Bluecopper in the current conversation must be ignored.");
  const recall = (id: string, args = {}) =>
    mcp(id, "tools/call", {
      name: "assistant_recall",
      arguments: { query: "bluecopper", ...args },
    });
  expect((await recall(fresh.id)).result.structuredContent).toEqual({
    mode: "lexical",
    matches: [
      expect.objectContaining({
        conversation: `/chat?assistant=1&chatThread=${previous.id}&project=${ownProject}`,
        excerpt: "Bluecopper is our release approval code.",
      }),
    ],
  });
  expect((await recall(foreign.id)).result.structuredContent.matches).toEqual([]);
  expect((await recall(unassigned.id)).result.structuredContent.matches).toEqual([]);
  expect((await recall(fresh.id, { project: otherProject })).result.isError).toBe(true);
});

test("Assistant recall finds a paraphrase and falls back to keywords when embeddings fail", async () => {
  const priorKnowledge = loadConfig().knowledge;
  let unavailable = false;
  const embedder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (unavailable) return new Response(null, { status: 503 });
      const { input } = (await request.json()) as { input: string[] };
      return Response.json({
        embeddings: input.map((text) => (/replica|redundancy/.test(text) ? [1, 0] : [0, 1])),
      });
    },
  });
  try {
    updateGlobalConfig((config) => {
      config.knowledge = {
        ...priorKnowledge,
        session_embeddings: true,
        embedding: { provider: "ollama", base_url: embedder.url.href, model: "nomic-embed-text" },
      };
    });
    expect((await saveSettings({ memory: true })).status).toBe(200);
    const source = await thread(ownProject, true);
    await turn(source.id, "Set up a replica in Dublin.");
    const fresh = await thread(ownProject, true);
    const recall = async (query: string) =>
      (await mcp(fresh.id, "tools/call", { name: "assistant_recall", arguments: { query } })).result
        .structuredContent;
    const match = expect.objectContaining({
      conversation: `/chat?assistant=1&chatThread=${source.id}&project=${ownProject}`,
      excerpt: "Set up a replica in Dublin.",
    });
    expect(await recall("Where is our redundancy?")).toEqual({
      mode: "hybrid",
      matches: [match],
    });
    expect(await recall("replica")).toEqual({ mode: "hybrid", matches: [match] });
    unavailable = true;
    expect(await recall("replica")).toEqual({ mode: "lexical", matches: [match] });
  } finally {
    await saveSettings({});
    updateGlobalConfig((config) => {
      config.knowledge = priorKnowledge;
    });
    await embedder.stop(true);
  }
});

test("archiving and purging a project never reopen its Assistant as unassigned", async () => {
  const unassigned = await thread(null, true);
  const response = await req(app, "POST", "/projects", { name: "retired-assistant" });
  expect(response.status).toBe(201);
  const { id: projectId } = await response.json<{ id: string }>();
  const retired = await thread(projectId, true);
  const messageId = crypto.randomUUID();
  await turn(retired.id, "Archived project history stays scoped.", messageId);

  for (const [ttl, expected] of [
    [1, 202],
    [0, 204],
  ] as const) {
    expect((await req(app, "DELETE", `/projects/${projectId}?ttl_days=${ttl}`)).status).toBe(
      expected,
    );
    expect((await thread(null)).id).toBe(unassigned.id);
    expect((await req(app, "GET", `/chat/threads/${retired.id}`)).status).toBe(404);
    expect((await req(app, "GET", `/chat/threads/by-message/${messageId}`)).status).toBe(404);
    const session = await app.request(`/mcp?assistant=1&session=${retired.id}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-secret" },
    });
    expect(session.status).toBe(403);
  }
});
