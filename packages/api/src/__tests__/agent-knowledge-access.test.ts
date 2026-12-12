import { expect, test } from "bun:test";
import { join } from "node:path";
import { AgentDefinitionSchema } from "@orc/core/agent-instances";
import type { ChatThread } from "@orc/core/chat";
import { loadConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import { closeKnowledgeService, getKnowledgeService } from "@orc/knowledge";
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
    for (const name of ["kb_list", "kb_search", "kb_evidence"]) {
      const query = name === "kb_list" ? {} : { query: "Orchard" };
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
      ["kb_documents", { kb_id: own.kb }],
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
