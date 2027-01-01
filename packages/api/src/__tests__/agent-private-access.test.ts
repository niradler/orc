import { expect, test } from "bun:test";
import { join } from "node:path";
import { AgentDefinitionSchema } from "@orcai/core/agent-instances";
import type { ChatThread } from "@orcai/core/chat";
import { loadConfig, resetConfig } from "@orcai/core/config";
import { orcHome } from "@orcai/core/home";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { MemoryStore } from "@orcai/db/memories";
import { closeKnowledgeService } from "@orcai/knowledge";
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
      spawnedBy: { sessionId: owner.id, at: 1, notify: "none" },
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
    const inventory = await (await tool(peer.id, "agent_list", {})).text();
    expect(inventory).toContain("agent:north");
    expect(inventory).toContain("agent:south");
    expect(inventory).not.toContain("allowedPeers");
    expect(inventory).not.toContain("private-note");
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
    expect(listed).not.toContain("public-note");
    const sharedList = await (await tool(peer.id, "memory_list", { project: "shared" })).text();
    expect(sharedList).toContain("public-note");
    expect(sharedList).not.toContain("private-note");
    expect(listed).not.toContain("private-note");
    for (const [name, args] of [
      ["memory_list", { project }],
      ["memory_read", note],
      ["memory_read", { ...note, history: true }],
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
      [
        "task_update",
        { id: visible.id, link: { action: "add", to_task_id: hidden.id, link_type: "blocks" } },
      ],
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

    const startFlow = async (project_id: string, name: string) => {
      const definition = { name, entry: "done", nodes: { done: { kind: "terminal" } }, edges: [] };
      const draft = await req(app, "POST", "/factory/drafts", { project_id, definition });
      expect(draft.status).toBe(200);
      const { id: draft_id } = await draft.json<{ id: string }>();
      const saved = await req(app, "POST", `/factory/drafts/${draft_id}/save`, {});
      expect(saved.status).toBe(200);
      const { id: flow_id } = await saved.json<{ id: string }>();
      const run = await req(app, "POST", "/factory/runs", { project_id, flow_id, key: name });
      expect(run.status).toBe(200);
      const { id: run_id } = await run.json<{ id: string }>();
      return { draft_id, flow_id, run_id };
    };
    const { draft_id, flow_id, run_id } = await startFlow(projectId, "private-review");
    const publicFlow = await startFlow(shared.id, "shared-review");
    for (const [name, view] of [
      ["flow_list", { catalog: "saved" }],
      ["flow_status", { saved_runs: true }],
    ] as const) {
      const list = await (await tool(peer.id, name, view)).text();
      expect(list, name).toContain("shared-review");
      expect(list, name).not.toContain("private-review");
      expect((await tool(peer.id, name, { ...view, project })).status, name).toBe(403);
      expect(await (await tool(owner.id, name, { ...view, project })).text()).toContain(
        "private-review",
      );
    }
    // Give this caller permission to control flows, but no private project ownership.
    chats.save({ ...peer, config: { ...peer.config, permissionMode: "bypassPermissions" } });
    expect((await tool(peer.id, "flow_save", { draft_id: publicFlow.draft_id })).status).toBe(200);
    for (const [name, args] of [
      ["flow_preview", { draft_id }],
      ["flow_preview", { draft_id, outcomes: {} }],
      ["flow_save", { draft_id }],
      ["flow_preview", { project: "shared", copy_from: flow_id, definition: { name: "copy" } }],
      ["flow_status", { saved_runs: true, flow_id }],
      ["flow_status", { saved_runs: true, task: hidden.id }],
      ["flow_run", { project, flow_id, key: "unauthorized" }],
      ["flow_status", { run_id }],
      ["flow_cancel", { run_id }],
      ["flow_signal", { project, flow_id, key: "event", correlation: "one", event: "ready" }],
    ] as const) {
      expect((await tool(peer.id, name, args)).status, name).toBe(403);
    }
    expect((await tool(peer.id, "flow_status", { run_id: publicFlow.run_id })).status).toBe(200);
    for (const session of [owner.id, "child-native", undefined]) {
      expect((await tool(session, "flow_preview", { draft_id })).status).toBe(200);
      expect((await tool(session, "flow_status", { run_id })).status).toBe(200);
    }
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
await tools.call("flow_status", {run_id:${JSON.stringify(run_id)}}),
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
    expect(denied).not.toContain("private-review");
    expect(denied).toContain("shared-content");
    for (const session of [owner.id, undefined]) {
      const ok = await batch(session);
      expect(ok).toContain("private-content");
      expect(ok).toContain("Orchid Private");
      expect(ok).toContain("private-reply");
      expect(ok).toContain("not callable from tool_execute");
    }
  } finally {
    server.stop(true);
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    teardownTestApp();
  }
}, 15000);

test("project workers run with the private project they belong to", async () => {
  const previousKnowledgeRoot = process.env.ORC_KNOWLEDGE_ROOT;
  const app = setupTestApp();
  process.env.ORC_KNOWLEDGE_ROOT = join(orcHome(), "knowledge");
  resetConfig();
  try {
    const builtin = await (await req(app, "POST", "/chat/assistant/thread")).json<ChatThread>();
    const db = getSqlite();
    const privateId = builtin.projectId;
    if (!privateId) throw new Error("Missing private project");
    const privateName = db
      .query<{ name: string }, [string]>("select name from projects where id=?")
      .get(privateId)?.name;
    if (!privateName) throw new Error("Missing private project name");
    const memories = new MemoryStore(db);
    memories.create({
      project_id: privateId,
      name: "worker-note",
      description: "worker-description",
      content: "worker-private-content",
    });
    const shared = await (await req(app, "POST", "/projects", { name: "worker-shared" })).json<{
      id: string;
    }>();
    memories.create({
      project_id: shared.id,
      name: "shared-note",
      description: "shared-description",
      content: "shared-content",
    });
    const other = await (await req(app, "POST", "/projects", { name: "other-private" })).json<{
      id: string;
    }>();
    db.query("INSERT INTO assistant_bindings(instance_id,project_id) VALUES(?,?)").run(
      "other-private-owner",
      other.id,
    );
    memories.create({
      project_id: other.id,
      name: "other-note",
      description: "other-description",
      content: "other-private-content",
    });
    const addSession = (id: string, mode: string, projectId: string, chatId = "__task-loop__") =>
      db
        .query(
          "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role,project_id) VALUES(?,?,?,?,?,?,'running','worker',?)",
        )
        .run(id, "claude", mode, "/tmp", "Worker", chatId, projectId);
    const tool = (session: string, name: string, args: Record<string, unknown>) =>
      req(app, "POST", "/mcp/tool", { name, args }, { "X-ORC-Session": session });
    for (const [id, mode] of [
      ["worker-job", "job"],
      ["worker-digest", "kb-digest"],
      ["worker-flow", "agent:claude"],
      ["worker-factory", "factory"],
    ] as const) {
      addSession(id, mode, privateId);
      const read = await tool(id, "memory_read", { name: "worker-note", project: privateName });
      expect(read.status, mode).toBe(200);
      expect(await read.text(), mode).toContain("worker-private-content");
      const list = await tool(id, "memory_list", {});
      expect(list.status, mode).toBe(200);
      expect(await list.text(), mode).toContain("worker-note");
      expect((await tool(id, "kb_list", { project: privateName })).status, mode).toBe(200);
      expect((await tool(id, "job_status", { project: privateName })).status, mode).toBe(200);
      expect(
        (await tool(id, "memory_read", { name: "other-note", project: "other-private" })).status,
        mode,
      ).toBe(403);
    }
    const chats = new ChatStore(db);
    const workerChild = {
      ...builtin,
      id: crypto.randomUUID(),
      title: "Worker child",
      assistant: undefined,
      runtimeId: "worker-child-native",
      spawnedBy: { sessionId: "worker-job", at: 1, notify: "none" as const },
    };
    chats.save(workerChild);
    const childRead = await tool(workerChild.id, "memory_read", {
      name: "worker-note",
      project: privateName,
    });
    expect(childRead.status).toBe(200);
    expect(await childRead.text()).toContain("worker-private-content");
    const childList = await tool(workerChild.id, "memory_list", {});
    expect(childList.status).toBe(200);
    expect(await childList.text()).toContain("worker-note");
    expect(
      (await tool(workerChild.id, "memory_read", { name: "other-note", project: "other-private" }))
        .status,
    ).toBe(403);
    addSession("direct-private", "direct", privateId, "__live-sessions__");
    expect(
      (await tool("direct-private", "memory_read", { name: "worker-note", project: privateName }))
        .status,
    ).toBe(403);
    addSession("shared-worker", "job", shared.id);
    expect(
      (await tool("shared-worker", "memory_read", { name: "worker-note", project: privateName }))
        .status,
    ).toBe(403);
    expect(
      (
        await tool("shared-worker", "memory_read", {
          name: "shared-note",
          project: "worker-shared",
        })
      ).status,
    ).toBe(200);
  } finally {
    await closeKnowledgeService();
    if (previousKnowledgeRoot === undefined) delete process.env.ORC_KNOWLEDGE_ROOT;
    else process.env.ORC_KNOWLEDGE_ROOT = previousKnowledgeRoot;
    teardownTestApp();
  }
});

test("Assistant saves and runs only the Flow action approved for the live turn", async () => {
  const previousBase = process.env.ORC_API_BASE;
  const app = setupTestApp();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  process.env.ORC_API_BASE = server.url.origin;
  resetConfig();
  try {
    const chats = new ChatStore(getSqlite());
    const approvals = new HumanRequestStore(getSqlite());
    const thread = await (await req(app, "POST", "/chat/assistant/thread")).json<ChatThread>();
    const live = {
      ...thread,
      turn: { runId: crypto.randomUUID(), status: "running" as const, startedAt: Date.now() },
    };
    chats.save(live);
    const project = "flow-check";
    const { id: project_id } = await (await req(app, "POST", "/projects", { name: project })).json<{
      id: string;
    }>();
    const definition = {
      name: "simple",
      entry: "done",
      nodes: { done: { kind: "terminal" } },
      edges: [],
    };
    const draft = await (
      await req(app, "POST", "/factory/drafts", { project_id, definition })
    ).json<{ id: string; flow_id: string }>();
    const tool = (name: string, args: Record<string, unknown>, id = thread.id) =>
      req(app, "POST", "/mcp/tool", { name, args }, { "X-ORC-Session": id });
    const answer = async (
      name: string,
      args: Record<string, unknown>,
      approved: boolean,
      before?: () => Promise<void>,
    ) => {
      let finished = false;
      const call = tool(name, args).finally(() => {
        finished = true;
      });
      for (let i = 0; i < 100 && !finished; i++) {
        const pending = approvals
          .list()
          .find((r) => r.status === "pending" && r.input.origin.session_id === thread.id);
        if (pending) {
          expect(pending.input.action?.tool).toBe(name);
          expect(pending.input.project_id).toBe(project_id);
          await before?.();
          approvals.respond(pending.id, pending.version, { kind: "approval", approved });
          return (await call).status;
        }
        await Bun.sleep(20);
      }
      throw Error(`Expected approval, got ${(await call).status}`);
    };
    const save = { draft_id: draft.id };
    const run = { project, flow_id: draft.flow_id, key: "run-1" };
    const worker = {
      ...live,
      id: crypto.randomUUID(),
      assistant: undefined,
      spawnedBy: { sessionId: thread.id, at: 1, notify: "none" as const },
    };
    chats.save(worker);
    const denied = await tool("flow_save", save, worker.id);
    expect(denied.status, await denied.text()).toBe(403);
    expect(await answer("flow_save", save, false)).toBe(403);
    expect((await req(app, "GET", `/factory/flows/${draft.flow_id}`)).status).toBe(404);
    expect(await answer("flow_save", save, true)).toBe(200);
    expect(await answer("flow_run", run, false)).toBe(403);
    expect(
      getSqlite().query("SELECT id FROM factory_runs WHERE flow_id=?").get(draft.flow_id),
    ).toBeNull();
    expect(
      await answer("flow_run", run, true, async () => {
        const next = await (
          await req(app, "POST", "/factory/drafts", {
            project_id,
            definition: { ...definition, description: "changed" },
            flow_id: draft.flow_id,
            revision: 1,
          })
        ).json<{ id: string }>();
        expect((await req(app, "POST", `/factory/drafts/${next.id}/save`, {})).status).toBe(200);
      }),
    ).toBe(409);
    expect(await answer("flow_run", run, true)).toBe(200);
    expect(await answer("flow_run", run, true)).toBe(200);
    expect(
      getSqlite().query("SELECT id FROM factory_runs WHERE flow_id=?").all(draft.flow_id),
    ).toHaveLength(1);
    expect(
      await answer("flow_run", { ...run, key: "stopped" }, true, async () => {
        chats.save({ ...live, turn: { ...live.turn, status: "stopped" } });
      }),
    ).toBe(403);
  } finally {
    server.stop(true);
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    teardownTestApp();
    resetConfig();
  }
}, 15000);
