import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobCreateFieldsSchema } from "@orcai/core/job-input";
import { copyRuleTemplate, RULE_CATALOG } from "@orcai/core/rule-catalog";
import { memoryDigestJob, morningBriefJob } from "../assistant-templates.js";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-assistant-templates-")));
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(() => {
  teardownTestApp();
  rmSync(root, { recursive: true, force: true });
});

async function check(backend: string, phase: string, tool: string, input: unknown, cwd = root) {
  const response = await req(app, "POST", "/rules/check", {
    id: crypto.randomUUID(),
    session_id: "assistant-session",
    backend,
    cwd,
    phase,
    tool,
    input,
  });
  expect(response.status).toBe(200);
  const result = (await response.json()) as {
    decision: string;
    human_requests?: { rule_id: string; target: { type: string; kind: string } }[];
  };
  expect(result.decision).toBe("abstain");
  for (const request of result.human_requests ?? [])
    expect(request.target).toMatchObject({ type: "ask_user", kind: "approval" });
  return (result.human_requests ?? []).map((request) => request.rule_id);
}

test("assistant approval presets ask the user before dangerous ORC calls in every call form", async () => {
  const activated = await req(app, "POST", "/rules/activate", {
    policy: {
      workspace: root,
      project_id: null,
      rules: RULE_CATALOG.filter((entry) => entry.id.startsWith("assistant-approve")).map((entry) =>
        copyRuleTemplate(entry.id),
      ),
    },
    expected_id: null,
    reason: "Assistant approval presets",
  });
  expect(activated.status).toBe(201);

  for (const backend of ["claude", "pi"]) {
    expect(await check(backend, "pre_tool", "mcp__orc__project_delete", { project: "x" })).toEqual([
      "assistant-approve-delete",
    ]);
    expect(
      await check(backend, "pre_tool", "mcp__orc__tool_invoke", {
        name: "project_delete",
        arguments: { project: "x" },
      }),
    ).toEqual(["assistant-approve-delete"]);
    expect(
      await check(backend, "pre_tool", "mcp__orc__tool_describe", { name: "project_delete" }),
    ).toEqual([]);
    expect(await check(backend, "pre_tool", "mcp__orc__task_list", { project: "x" })).toEqual([]);
    expect(
      await check(backend, "pre_tool", "mcp__orc__tool_invoke", {
        name: "task_list",
        arguments: { project: "x" },
      }),
    ).toEqual([]);
  }

  expect(
    await check("claude", "pre_tool", "mcp__orc__tool_execute", {
      code: 'return await tools.call("memory_delete", { name: "a" })',
    }),
  ).toEqual(["assistant-approve-delete"]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__tool_invoke", {
      name: "kb_document",
      arguments: { action: "delete", document_id: "d" },
    }),
  ).toEqual(["assistant-approve-delete"]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__channel_send", { connection: "slack" }),
  ).toEqual(["assistant-approve-channel-send"]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__tool_invoke", {
      name: "session_start",
      arguments: { prompt: "fix", permission_mode: "bypassPermissions" },
    }),
  ).toEqual(["assistant-approve-bypass-worker"]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__session_start", {
      prompt: "fix",
      permission_mode: "default",
    }),
  ).toEqual([]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__session_update", {
      session_id: "w",
      permission_mode: "auto",
    }),
  ).toEqual(["assistant-approve-bypass-worker"]);
  for (const name of ["agent_package_import", "agent_update", "agent_create"])
    expect(await check("claude", "pre_tool", `mcp__orc__${name}`, { name: "x" })).toEqual([
      "assistant-approve-skill-write",
    ]);
  expect(
    await check("claude", "pre_tool", "mcp__orc__tool_invoke", {
      name: "skill_update",
      arguments: { name: "orc-sdlc" },
    }),
  ).toEqual(["assistant-approve-skill-write"]);

  expect(
    await check("codex", "runtime:permission_request", "mcp__orc_runtime_abc__tool_invoke", {
      serverName: "orc_runtime_abc",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        tool_params: { name: "project_delete", arguments: { project: "x" } },
      },
    }),
  ).toEqual(["assistant-approve-codex"]);
  expect(
    await check("codex", "runtime:permission_request", "mcp__orc_runtime_abc__tool_describe", {
      _meta: { tool_params: { name: "project_delete" } },
    }),
  ).toEqual([]);
  expect(
    await check("codex", "runtime:permission_request", "mcp__orc_runtime_abc__session_start", {
      _meta: { tool_params: { prompt: "fix", permission_mode: "bypassPermissions" } },
    }),
  ).toEqual(["assistant-approve-codex"]);
  expect(
    await check("codex", "runtime:permission_request", "mcp__orc_runtime_abc__task_list", {
      _meta: { tool_params: { project: "x" } },
    }),
  ).toEqual([]);
});

test("the delete preset alone asks for tool_invoke deletes and ignores other tools' names", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "orc-delete-only-")));
  const activated = await req(app, "POST", "/rules/activate", {
    policy: {
      workspace,
      project_id: null,
      rules: [copyRuleTemplate("assistant-approve-delete")],
    },
    expected_id: null,
    reason: "Delete preset only",
  });
  expect(activated.status).toBe(201);
  const ask = (tool: string, input: unknown) => check("claude", "pre_tool", tool, input, workspace);
  expect(
    await ask("mcp__orc__tool_invoke", { name: "project_delete", arguments: { project: "x" } }),
  ).toEqual(["assistant-approve-delete"]);
  expect(await ask("mcp__orc__project_delete", { project: "x" })).toEqual([
    "assistant-approve-delete",
  ]);
  expect(
    await ask("mcp__orc__tool_execute", {
      code: 'return await tools.call("project_delete", { project: "x" })',
    }),
  ).toEqual(["assistant-approve-delete"]);
  expect(await ask("mcp__orc__job_create", { name: "nightly_delete", project: "x" })).toEqual([]);
  expect(
    await ask("mcp__orc__tool_invoke", {
      name: "job_create",
      arguments: { name: "nightly_delete", project: "x" },
    }),
  ).toEqual([]);
  rmSync(workspace, { recursive: true, force: true });
});

test("the memory digest is a built-in agent profile, absent from skills", async () => {
  const response = await req(app, "GET", "/skills?source=builtin");
  expect(response.status).toBe(200);
  const names = ((await response.json()) as { skills: { name: string }[] }).skills.map(
    (skill) => skill.name,
  );
  expect(names).not.toContain("orc-assistant");
  expect(names).not.toContain("memory-digest");
  const id = "orc-assistant/memory-digest";
  const inventory = await (await req(app, "GET", "/agents")).json();
  expect(inventory.agents).toContainEqual(expect.objectContaining({ id, source: "package" }));
  const url = `/agents/${encodeURIComponent(id)}`;
  const profile = await req(app, "GET", url);
  expect(await profile.json()).toMatchObject({
    id,
    content: expect.stringContaining("memory_list"),
  });
  expect((await req(app, "DELETE", url)).status).toBe(400);
});

test("assistant job templates parse and create through the jobs API", async () => {
  const project = await req(app, "POST", "/projects", { name: "assistant", scope: root });
  expect(project.status).toBe(201);
  const { id } = (await project.json()) as { id: string };
  for (const template of [memoryDigestJob(id, "claude"), morningBriefJob(id, "claude")]) {
    expect(template.action).toMatchObject({
      agent: "claude",
      permissions: "read_only",
      mcp: "meta",
    });
    expect(JobCreateFieldsSchema.safeParse(template).success).toBe(true);
    const created = await req(app, "POST", "/jobs", template);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      name: template.name,
      cron_expr: template.cron_expr,
      project_id: id,
      action: { type: "agent", agent: "claude", permissions: "read_only", mcp: "meta" },
    });
  }
});
