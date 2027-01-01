import { expect, test } from "bun:test";
import { join } from "node:path";
import { AgentDefinitionSchema } from "@orcai/core/agent-instances";
import type { ChatThread } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { orcHome } from "@orcai/core/home";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { closeKnowledgeService, getKnowledgeService } from "@orcai/knowledge";
import { BUILTIN_PROFILE, saveDefinition } from "../sessions/agent-definitions";
import { req, setupTestApp, teardownTestApp } from "./helpers";

test("shared project knowledge stays available without disclosing another instance's KB", async () => {
  const app = setupTestApp();
  loadConfig().knowledge.root = join(orcHome(), "knowledge");
  try {
    const create = async (id: string) => {
      saveDefinition(AgentDefinitionSchema.parse({ id, profile: BUILTIN_PROFILE }));
      const response = await req(app, "POST", `/agent-instances/${id}/thread`);
      expect(response.status).toBe(200);
      return response.json<ChatThread>();
    };
    const dev = await create("developer");
    const reviewer = await create("reviewer");
    const shared = await (await req(app, "POST", "/projects", { name: "release" })).json<{
      id: string;
    }>();
    async function seed(project_id: string, title: string) {
      const created = await req(app, "POST", "/kb/bases", { name: title, project_id });
      expect(created.status).toBe(201);
      const kb = await created.json<{ id: string }>();
      const stored = await req(app, "POST", `/kb/bases/${kb.id}/documents`, {
        title,
        content: `Orchard procedure for ${title}`,
      });
      expect(stored.status).toBe(201);
      return { kb: kb.id, doc: (await stored.json<{ id: string }>()).id };
    }
    if (!dev.projectId) throw Error("missing owner");
    const own = await seed(dev.projectId, "Developer scratch");
    const common = await seed(shared.id, "Team convention");
    await (await getKnowledgeService()).jobs.idle();
    const tool = (session: string | undefined, name: string, args: Record<string, unknown>) =>
      req(app, "POST", "/mcp/tool", { name, args }, session ? { "X-ORC-Session": session } : {});
    const note = {
      name: "launch-preference",
      description: "Launch summaries",
      content: "owner first",
    };
    const active = loadConfig().activeProject;
    try {
      const assistant = await (await req(app, "POST", "/chat/assistant/thread")).json<ChatThread>();
      const worker = {
        ...dev,
        id: crypto.randomUUID(),
        assistant: undefined,
        projectId: shared.id,
        spawnedBy: { sessionId: dev.id, at: 1, notify: "none" as const },
      };
      new ChatStore(getSqlite()).save(worker);
      loadConfig().activeProject = "release";
      expect(
        (await tool(assistant.id, "memory_create", { ...note, name: "assistant-private" })).status,
      ).toBe(200);
      expect(await (await tool(assistant.id, "memory_list", {})).text()).toContain(
        "assistant-private",
      );
      expect(await (await tool(worker.id, "memory_list", {})).text()).not.toContain(
        "assistant-private",
      );
      loadConfig().activeProject = "release";
      expect((await tool(dev.id, "memory_create", note)).status).toBe(200);
      expect(await (await tool(dev.id, "memory_read", { name: note.name })).text()).toContain(
        "owner first",
      );
      expect(
        await (await tool(dev.id, "memory_list", { project: "release" })).text(),
      ).not.toContain(note.name);
      expect(
        await (await tool(dev.id, "memory_list", { project: "agent-developer" })).text(),
      ).toContain(note.name);
      expect(
        (await tool(reviewer.id, "memory_read", { project: "agent-developer", name: note.name }))
          .status,
      ).toBe(403);
      expect(
        (
          await tool(dev.id, "memory_create", {
            ...note,
            project: "release",
            content: "shared convention",
          })
        ).status,
      ).toBe(200);
      expect(
        await (
          await tool(reviewer.id, "memory_read", { project: "release", name: note.name })
        ).text(),
      ).toContain("shared convention");
      expect(await (await tool(reviewer.id, "memory_list", {})).text()).not.toContain(note.name);
      loadConfig().activeProject = "release";
      expect(await (await tool(worker.id, "memory_read", { name: note.name })).text()).toContain(
        "shared convention",
      );
      expect(await (await tool(dev.id, "memory_read", { name: note.name })).text()).toContain(
        "owner first",
      );
      expect(await (await tool(dev.id, "kb_list", { scope: "project" })).text()).toContain(
        "Developer scratch",
      );
      expect(
        await (await tool(dev.id, "kb_list", { scope: "project", project: "release" })).text(),
      ).toContain("Team convention");
    } finally {
      loadConfig().activeProject = active;
    }
    for (const [name, query] of [
      ["kb_list", {}],
      ["kb_search", { query: "Orchard" }],
      ["kb_search", { query: "Orchard", token_budget: 2000 }],
    ] as const) {
      const result = await tool(reviewer.id, name, { ...query, scope: "all" });
      expect(result.status).toBe(200);
      const text = await result.text();
      expect(text).toContain("Team convention");
      expect(text).not.toContain("Developer scratch");
    }
    for (const [name, args] of [
      ["kb_list", { project: "agent-developer" }],
      ["kb_search", { scope: "all", kb_ids: [own.kb], query: "Orchard" }],
      ["kb_read", { id: own.doc }],
      ["kb_read", { citation: `kb:${own.doc}@1#0`, session_id: dev.id }],
      ["kb_list", { kb_id: own.kb }],
      ["kb_document", { document_id: own.doc, action: "history" }],
      ["kb_write", { kb_id: own.kb, title: "Peer", content: "unexpected", note: "test" }],
    ] as const)
      expect((await tool(reviewer.id, name, args)).status, name).toBe(403);
    for (const caller of [dev.id, undefined])
      expect(await (await tool(caller, "kb_read", { id: own.doc })).text()).toContain(
        "Developer scratch",
      );
    expect(
      await (await tool(reviewer.id, "kb_read", { project: "release", id: common.doc })).text(),
    ).toContain("Team convention");
  } finally {
    await closeKnowledgeService();
    teardownTestApp();
  }
}, 15000);

test("mixed-case user projects cannot capture a persistent agent's private home", async () => {
  const app = setupTestApp();
  loadConfig().knowledge.root = join(orcHome(), "knowledge");
  try {
    const db = getSqlite();
    const project = async (name: string) => {
      const r = await req(app, "POST", "/projects", { name });
      expect(r.status).toBe(201);
      return r.json<{ id: string }>();
    };
    const publicDev = await project("AGENT-DEVELOPER");
    await project("agent-reviewer");
    const open = async (id: string) => {
      saveDefinition(AgentDefinitionSchema.parse({ id, profile: BUILTIN_PROFILE }));
      const r = await req(app, "POST", `/agent-instances/${id}/thread`);
      expect(r.status).toBe(200);
      return r.json<ChatThread>();
    };
    const dev = await open("developer"),
      peer = await open("reviewer");
    const call = (id: string, name: string, args: Record<string, unknown>) =>
      req(app, "POST", "/mcp/tool", { name, args }, { "X-ORC-Session": id });
    const note = { name: "marker", content: "private-demo-value", description: "private note" };
    const owner = () => db.query("SELECT project_id FROM memories WHERE name='marker'").get();
    expect((await call(dev.id, "memory_create", note)).status).toBe(200);
    expect(owner()).toEqual({ project_id: dev.projectId });
    expect(
      (await call(peer.id, "memory_read", { name: note.name, project: "AGENT-DEVELOPER" })).status,
    ).toBe(404);
    const home = db
      .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
      .get(dev.projectId ?? "")?.name;
    expect(home).toMatch(/^orc-agent-/);
    expect(
      (await req(app, "PATCH", `/projects/${publicDev.id}`, { name: home?.toUpperCase() })).status,
    ).toBe(200);
    expect(
      (await call(dev.id, "memory_update", { name: note.name, content: "still private" })).status,
    ).toBe(200);
    expect(await (await call(dev.id, "memory_read", { name: note.name })).text()).toContain(
      "still private",
    );
    expect(owner()).toEqual({ project_id: dev.projectId });
    expect(
      (await call(dev.id, "memory_create", { ...note, name: "explicit", project: home })).status,
    ).toBe(409);
    expect((await call(peer.id, "kb_list", { project: home })).status).toBe(409);
    expect(await (await call(peer.id, "memory_list", {})).text()).not.toContain(note.name);
  } finally {
    await closeKnowledgeService();
    teardownTestApp();
  }
}, 15000);
