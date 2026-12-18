import { expect, test } from "bun:test";
import { AgentDefinitionSchema } from "@orcai/core/agent-instances";
import type { ChatThread } from "@orcai/core/chat";
import { loadConfig, resetConfig } from "@orcai/core/config";
import { getSqlite } from "@orcai/db/client";
import { BUILTIN_PROFILE, saveDefinition } from "../sessions/agent-definitions";
import { req, setupTestApp, teardownTestApp } from "./helpers";

test("jobs and their run logs follow the private project, even for an allowed peer", async () => {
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
          allowedPeers: id === "reviewer" ? ["auditor"] : [],
        }),
      );
      const response = await req(app, "POST", `/agent-instances/${id}/thread`);
      expect(response.status).toBe(200);
      return response.json<ChatThread>();
    };
    const owner = await create("reviewer");
    const peer = await create("auditor");
    const db = getSqlite();
    if (!owner.projectId) throw new Error("Missing private project");
    const project = db
      .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
      .get(owner.projectId)?.name;
    if (!project) throw new Error("Missing private project name");
    const shared = await (await req(app, "POST", "/projects", { name: "release" })).json<{
      id: string;
    }>();
    const tool = (session: string | undefined, name: string, args: Record<string, unknown>) =>
      req(app, "POST", "/mcp/tool", { name, args }, session ? { "X-ORC-Session": session } : {});
    const job = {
      name: "private-review",
      trigger_type: "manual",
      enabled: true,
      action: { type: "agent", agent: "claude", permissions: "read_only", prompt: "Review" },
    };
    const privateJob = await req(app, "POST", "/jobs", { ...job, project_id: owner.projectId });
    expect(privateJob.status).toBe(201);
    const { id } = await privateJob.json<{ id: string }>();
    db.run(
      "INSERT INTO job_runs (id,job_id,status,error_msg) VALUES ('private-run',?,'failed','private-error')",
      [id],
    );
    db.run(
      "INSERT INTO job_run_logs (run_id,ts,stream,line) VALUES ('private-run',1,'stderr','private-log')",
    );
    for (const [name, project_id] of [
      ["shared-review", shared.id],
      ["global-review", null],
    ] as const) {
      expect((await req(app, "POST", "/jobs", { ...job, name, project_id })).status).toBe(201);
    }
    const list = await (await tool(peer.id, "job_list", {})).text();
    expect(list).toContain("shared-review");
    expect(list).toContain("global-review");
    expect(list).not.toContain(job.name);
    const status = { run_id: "private-run", logs: true };
    expect((await tool("missing-session", "job_status", status)).status).toBe(403);
    const batch = await app.request(`/mcp?mode=meta&session=${peer.id}`, {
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
              await tools.call("job_status", ${JSON.stringify(status)}),
              await tools.call("job_list", {})
            ];`,
          },
        },
      }),
    });
    expect(batch.status).toBe(200);
    const output = await batch.text();
    expect(output).toContain("FORBIDDEN");
    expect(output).toContain("shared-review");
    expect(output).not.toContain(job.name);
    expect(output).not.toContain("private-log");
    for (const session of [owner.id, undefined]) {
      expect(await (await tool(session, "job_list", { project })).text()).toContain(job.name);
      expect(await (await tool(session, "job_status", status)).text()).toContain("private-log");
    }
    for (const [name, args] of [
      ["job_list", { project }],
      ["job_status", { run_id: status.run_id }],
      ["job_status", { ...status, project: "release" }],
      ["job_create", { ...job, name: "peer-review", project }],
      ["job_update", { job: id, enabled: false }],
      ["job_update", { job: job.name, project, name: "changed" }],
      ["job_run", { name: job.name }],
      ["job_delete", { job: id }],
    ] as const) {
      const denied = await tool(peer.id, name, args);
      expect(denied.status, name).toBe(403);
      const message = await denied.text();
      expect(message).not.toContain("private-log");
      expect(message).not.toContain("private-error");
    }
    expect(db.query("SELECT name,enabled FROM jobs WHERE id=?").get(id)).toEqual({
      name: job.name,
      enabled: 1,
    });
    expect(db.query("SELECT id FROM jobs WHERE name='peer-review'").get()).toBeNull();
    expect(db.query("SELECT id FROM job_runs WHERE job_id=?").all(id)).toEqual([
      { id: status.run_id },
    ]);
    expect(
      (await tool(peer.id, "job_create", { ...job, name: "release-report", project: "release" }))
        .status,
    ).toBe(200);
    expect(
      (
        await tool(peer.id, "job_update", {
          job: "release-report",
          enabled: false,
          project: "release",
        })
      ).status,
    ).toBe(200);
    expect((await tool(owner.id, "job_update", { job: id, enabled: false })).status).toBe(200);
    expect(db.query("SELECT enabled FROM jobs WHERE id=?").get(id)).toEqual({ enabled: 0 });
  } finally {
    server.stop(true);
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    teardownTestApp();
  }
}, 15000);
