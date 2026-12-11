import { expect, test } from "bun:test";
import { AgentDefinitionSchema } from "@orc/core/agent-instances";
import type { ChatThread } from "@orc/core/chat";
import { loadConfig, resetConfig } from "@orc/core/config";
import { ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { MemoryStore } from "@orc/db/memories";
import { BUILTIN_PROFILE, saveDefinition } from "../sessions/agent-definitions";
import { req, setupTestApp, teardownTestApp } from "./helpers";

test("a peer delivery grant does not grant access to private notes or transcripts", async () => {
  const previousBase = process.env.ORC_API_BASE;
  const app = setupTestApp();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  process.env.ORC_API_BASE = server.url.origin;
  resetConfig();
  try {
    const create = async (id: string) => {
      saveDefinition(
        AgentDefinitionSchema.parse({
          id,
          profile: BUILTIN_PROFILE,
          allowedPeers: id === "north" ? ["south"] : [],
        }),
      );
      const response = await req(app, "POST", `/agent-instances/${id}/thread`);
      expect(response.status).toBe(200);
      return response.json<ChatThread>();
    };
    const peer = await create("south");
    const owner = await create("north");
    const db = getSqlite();
    const chats = new ChatStore(db);
    const projectId = owner.projectId;
    if (!projectId) throw new Error("Missing private project");
    const project = db
      .query<{ name: string }, [string]>("select name from projects where id=?")
      .get(projectId)?.name;
    if (!project) throw new Error("Missing private project name");
    owner.runtimeId = "north-native";
    owner.messages.push({
      id: "sample",
      role: "assistant",
      content: "private-reply",
      timestamp: 1,
    });
    chats.save(owner);
    chats.save({
      ...owner,
      id: crypto.randomUUID(),
      assistant: undefined,
      runtimeId: "child-native",
      spawnedBy: { sessionId: owner.id, at: 1, notify: false },
    });
    const shared = await (await req(app, "POST", "/projects", { name: "shared" })).json<{
      id: string;
    }>();
    const memories = new MemoryStore(db);
    memories.create({
      project_id: projectId,
      name: "private-note",
      description: "private-description",
      content: "private-content",
    });
    memories.create({
      project_id: shared.id,
      name: "public-note",
      description: "shared-description",
      content: "shared-content",
    });
    const tool = (session: string | undefined, name: string, args: Record<string, unknown>) =>
      req(app, "POST", "/mcp/tool", { name, args }, session ? { "X-ORC-Session": session } : {});
    const note = { name: "private-note", project };
    const builtin = await (await req(app, "POST", "/chat/assistant/thread")).json<ChatThread>();
    const builtinStatus = { session_id: builtin.id };
    expect((await tool(peer.id, "session_status", builtinStatus)).status).toBe(403);
    expect((await tool(builtin.id, "session_status", builtinStatus)).status).toBe(200);
    expect((await tool("unknown-caller", "memory_read", note)).status).toBe(403);
    const sharedId = crypto.randomUUID();
    chats.save({
      ...owner,
      id: sharedId,
      projectId: shared.id,
      assistant: undefined,
      runtimeId: "shared-native",
      messages: [{ id: "shared", role: "assistant", content: "shared-reply", timestamp: 2 }],
    });
    expect(
      await (await tool(peer.id, "session_status", { session_id: sharedId })).text(),
    ).toContain("shared-reply");
    db.run(
      `INSERT INTO session_archives(id, project_id,source_id,agent,native_id,title,metadata,content_hash,created_at,updated_at) VALUES ('private-archive', ?, 'test','claude','archived','Confidential history','{}','','2026-01-01','2026-01-01')`,
      [projectId],
    );
    const archived = await tool(peer.id, "session_search", {});
    expect(archived.status).toBe(200);
    expect(await archived.text()).not.toContain("Confidential history");
    expect(await (await tool(owner.id, "session_search", {})).text()).toContain(
      "Confidential history",
    );
    for (const session of [owner.id, owner.runtimeId, "child-native", undefined]) {
      expect(await (await tool(session, "memory_read", note)).text()).toContain("private-content");
      expect(
        await (await tool(session, "session_status", { session_id: owner.id })).text(),
      ).toContain("private-reply");
    }
    expect(
      await (await tool(peer.id, "memory_read", { name: "public-note", project: "shared" })).text(),
    ).toContain("shared-content");
    const listed = await (await tool(peer.id, "memory_list", {})).text();
    expect(listed).toContain("public-note");
    expect(listed).not.toContain("private-note");
    for (const [name, args] of [
      ["kb_search", { project, query: "migration" }],
      ["kb_evidence", { project, query: "migration", session_id: owner.id }],
      ["search", { project, resources: ["knowledge"], query: "migration" }],
      ["memory_list", { project }],
      ["memory_read", note],
      ["memory_history", note],
      ["memory_update", { ...note, content: "changed" }],
      ["context", { project_id: projectId }],
      ["session_status", { session_id: owner.id }],
      ["session_update", { session_id: owner.id, project_id: shared.id }],
      ["session_update", { session_id: sharedId, project_id: projectId }],
      ["session_status", { session_id: owner.runtimeId }],
      ["session_wait", { session_id: owner.id }],
      ["session_read", { id: owner.id }],
      ["session_read", { id: "private-archive" }],
      ["session_read", { id: "private-archive", revision: 1, ordinal: 0 }],
    ] as const) {
      const response = await tool(peer.id, name, args);
      expect(response.status, name).toBe(403);
    }
    const all = await tool(peer.id, "session_list", { project: "all" });
    expect(all.status).toBe(200);
    expect(await all.text()).not.toContain("private-reply");
    const addTask = async (project_id: string, title: string) => {
      const saved = await req(app, "POST", "/tasks", { title, project_id, body: "Task detail" });
      expect(saved.status).toBe(201);
      return saved.json<{ id: string }>();
    };
    const hidden = await addTask(projectId, "Orchid Private");
    const visible = await addTask(shared.id, "Orchid Shared");
    for (const [name, args] of [
      ["task_list", {}],
      ["task_get", { ids: [hidden.id, visible.id] }],
      ["context", {}],
      ["search", { query: "Orchid", resources: ["tasks"] }],
    ] as const) {
      const response = await tool(peer.id, name, args);
      const text = await response.text();
      expect(text, name).not.toContain("Orchid Private");
      expect(text, name).toContain("Orchid Shared");
    }
    expect(await (await tool(peer.id, "task_list", { project })).text()).not.toContain(
      "Orchid Private",
    );
    expect(await (await tool(owner.id, "task_list", { project })).text()).toContain(
      "Orchid Private",
    );
    for (const [name, args] of [
      ["task_create", { project, title: "New entry" }],
      ["task_update", { id: hidden.id, title: "Changed", status: "doing" }],
      ["task_link", { id: visible.id, action: "add", to_task_id: hidden.id, link_type: "blocks" }],
      ["flow_status", { task: hidden.id }],
      ["goal_status", { task: hidden.id }],
    ] as const) {
      expect((await tool(peer.id, name, args)).status, name).toBe(403);
    }
    expect(
      (await tool(peer.id, "task_update", { id: visible.id, title: "Updated shared task" })).status,
    ).toBe(200);
    expect(db.query("SELECT title,status FROM tasks WHERE id=?").get(hidden.id)).toEqual({
      title: "Orchid Private",
      status: "todo",
    });

    const batch = async (session?: string) => {
      const response = await app.request(`/mcp?mode=meta${session ? `&session=${session}` : ""}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${loadConfig().api.secret}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "tool_execute",
            arguments: {
              code: `return [
await tools.call("memory_read", ${JSON.stringify(note)}),
await tools.call("task_get", {ids:[${JSON.stringify(hidden.id)}]}),
await tools.call("session_status", {session_id:${JSON.stringify(owner.id)}}),
await tools.call("memory_read", {project:"shared",name:"public-note"})
];`,
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const denied = await batch(peer.id);
    expect(denied).toContain("FORBIDDEN");
    expect(denied).not.toContain("private-content");
    expect(denied).not.toContain("Orchid Private");
    expect(denied).not.toContain("private-reply");
    expect(denied).toContain("shared-content");
    for (const session of [owner.id, undefined]) {
      const ok = await batch(session);
      expect(ok).toContain("private-content");
      expect(ok).toContain("Orchid Private");
      expect(ok).toContain("private-reply");
    }
  } finally {
    server.stop(true);
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    teardownTestApp();
  }
}, 15000);
