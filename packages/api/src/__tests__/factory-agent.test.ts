import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  type AgentSession,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orcai/agent-runtime";
import { loadConfig } from "@orcai/core/config";
import type { FactoryContext, FactoryRun } from "@orcai/core/factory";
import { FlowNodeSchema } from "@orcai/core/flow";
import { createPackage } from "@orcai/core/package-service";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import { getDb, getSqlite } from "@orcai/db/client";
import { projects, tasks } from "@orcai/db/schema";
import { executeTool } from "@orcai/mcp/tools";
import {
  executeFactoryAgent,
  freezeFactoryAgent,
  readFactoryReport,
  validateFactoryAgent,
} from "@orcai/runner/factory-agent";
import { drainFactory } from "@orcai/runner/factory-dispatch";
import { bootstrapAssistant } from "../sessions/agent-definitions.js";
import { assistantSettings, saveAssistantSettings } from "../sessions/assistant.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const backend = "factory-fixture";
const node = FlowNodeSchema.parse({
  kind: "agent",
  backend,
  outcomes: ["ok", "blocked"],
  prompt: "Inspect this change",
});
const calls: { prompt: string; id: string; native: string | undefined; cwd: string }[] = [];
let app: ReturnType<typeof setupTestApp>;
let scope: string;
let handler: (id: string) => Promise<void>;
let tokens = 0;
let outcome: "completed" | "interrupted" = "completed";

function session(opts: SessionOpts, native?: string): AgentSession {
  const id = opts.orcPreviewSessionId ?? "";
  return {
    id,
    async send(prompt) {
      calls.push({ prompt, id, native, cwd: opts.cwd });
    },
    respondPermission() {},
    async close() {},
    alive() {
      return true;
    },
    async *events(): AsyncGenerator<AgentEvent> {
      await handler(id);
      yield {
        type: "result",
        data: {
          runtimeSessionId: native ?? `native-${id}`,
          usage: { input: 3, output: 2 },
          outcome,
        },
      };
    },
  };
}

const originalPackagesDir = process.env.ORC_PACKAGES_DIR;
beforeAll(() => {
  app = setupTestApp();
  scope = mkdtempSync(join(tmpdir(), "orc-factory-agent-"));
  process.env.ORC_PACKAGES_DIR = join(scope, "packages");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: scope, stdio: "pipe", timeout: 10000, windowsHide: true });
  git("init");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  getDb().insert(projects).values({ id: "prj", name: "Factory", scope }).run();
  getSqlite()
    .query(
      "INSERT INTO factory_flows(id,project_id,revision,definition,name,updated_at) VALUES('f','prj',1,'{}','demo',0)",
    )
    .run();
  registerBackend(backend, () => ({
    name: backend,
    async startSession(opts) {
      return session(opts);
    },
    async resumeSession(native, opts) {
      return session(opts, native);
    },
    async preflight() {
      return { ok: true };
    },
    async stop() {},
  }));
});
afterAll(() => {
  if (originalPackagesDir === undefined) delete process.env.ORC_PACKAGES_DIR;
  else process.env.ORC_PACKAGES_DIR = originalPackagesDir;
  teardownTestApp();
  if (scope) rmSync(scope, { recursive: true, force: true });
});

async function post(path: string, body: unknown) {
  const response = await req(app, "POST", `/factory/${path}`, body);
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

async function drive(name: string, limit = 200, isolation = "shared", reset?: boolean) {
  calls.length = 0;
  const definition = {
    name,
    entry: "build",
    isolation,
    limits: { reset_on_revisit: reset },
    nodes: {
      build: {
        ...node,
        outcomes: ["ready"],
        reset_on_revisit: reset === undefined ? undefined : !reset,
      },
      review: { ...node, outcomes: ["revise", "accepted"] },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "build", to: "review", when: { outcome: "ready" } },
      { from: "review", to: "build", when: { outcome: "revise" } },
      { from: "review", to: "done", when: { outcome: "accepted" } },
    ],
  };
  const draft = await post("drafts", { project_id: "prj", definition });
  expect(draft.errors).toEqual([]);
  const flow = await post(`drafts/${draft.id}/save`, {});
  const run = await post("runs", {
    project_id: "prj",
    flow_id: flow.id,
    key: name,
    budget: { tokens: limit },
    task_id: name === "loop" ? "assignment" : undefined,
  });
  for (let i = 0; i < 200; i++) {
    await drainFactory();
    const state = await (await req(app, "GET", `/factory/runs/${run.id}`)).json<FactoryRun>();
    if (state.status !== "running") return state;
    await Bun.sleep(10);
  }
  throw new Error("Worker did not settle");
}

test("API worktree loop isolates roles, resumes each native identity, and forwards evidence", async () => {
  getDb()
    .insert(tasks)
    .values({
      id: "assignment",
      project_id: "prj",
      title: "Regressions",
      body: "Test payment retries",
      status: "todo",
    })
    .run();
  const pad = await (
    await req(app, "POST", "/scratchpads", {
      project_id: "prj",
      kind: "doc",
      title: "Verification",
      content: "Retry evidence",
    })
  ).json();
  expect((await req(app, "PUT", `/tasks/assignment/links/pad/${pad.id}`)).status).toBe(204);
  const reference = `scratchpad:${pad.id}`;
  handler = async (id) => {
    const step = getSqlite()
      .query<{ run_id: string; node_run_id: string }, [string]>(
        "SELECT run_id,id AS node_run_id FROM factory_steps WHERE session_id=?",
      )
      .get(id);
    const verdict = {
      ...step,
      outcome: ["ready", "revise", "ready", "accepted"][calls.length - 1],
      evidence: ["failed-check.log", reference],
    };
    if (calls.length === 3)
      expect(
        await executeTool("flow_report", verdict, { agentSessionId: calls[0]?.id ?? null }),
      ).toStartWith("Error:");
    const response = await app.request(`/mcp?mode=meta&preview_session=${id}&project=Factory`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${process.env.ORC_API_SECRET}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tool_invoke", arguments: { name: "flow_report", arguments: verdict } },
      }),
    });
    expect(await response.text()).toContain("Saved your verdict");
  };
  const run = await drive("loop", 200, "worktree");
  expect(run.reason).toBeNull();
  expect(run.status).toBe("completed");
  expect(run.tokens).toBe(20);
  expect(calls.map((c) => c.native)).toEqual([
    undefined,
    undefined,
    `native-${calls[0]?.id}`,
    `native-${calls[1]?.id}`,
  ]);
  expect(new Set(calls.map((c) => c.cwd)).size).toBe(1);
  expect(calls[0]?.cwd).toContain(`factory-${run.id}`);
  expect(calls[0]?.prompt).toContain("Test payment retries");
  expect(calls[2]?.prompt).toContain("failed-check.log");
  expect(calls[1]?.prompt).toContain(reference);
  expect(calls[2]?.prompt).toContain(reference);
  expect(run.task_ids).toContain("assignment");
  expect((await (await req(app, "GET", `/scratchpads/${pad.id}`)).json()).content).toBe(
    "Retry evidence",
  );
  expect(
    (await (await req(app, "GET", "/tasks/assignment/links")).json()).attachments,
  ).toHaveLength(1);
  expect(run.definition.limits.reset_on_revisit).toBe(false);
  for (const reset of [true, false]) {
    const next = await drive(`revisit-${String(reset)}`, 200, "shared", reset);
    expect(next.status).toBe("completed");
    expect(calls[2]?.native).toBe(reset ? `native-${calls[0]?.id}` : undefined);
    expect(calls[3]?.native).toBe(reset ? undefined : `native-${calls[1]?.id}`);
  }
}, 15000);

test("API fails closed on missing reports, interrupted providers, and exhausted tokens", async () => {
  handler = async () => {};
  const missing = await drive("noreport");
  expect(missing.status).toBe("halted");
  expect(missing.reason).toContain("Missing flow_report");
  expect(missing.tokens).toBe(10);
  const spent = await drive("spent", 5);
  expect(spent.status).toBe("halted");
  expect(spent.reason).toContain("token_budget");
  expect(spent.tokens).toBe(5);
  expect(calls.length).toBe(1);
  outcome = "interrupted";
  const failed = await drive("failed");
  expect(failed.status).toBe("halted");
  expect(failed.reason).toContain("interrupted");
  expect(failed.tokens).toBe(5);
  outcome = "completed";
});

// Direct worker tests seed partial runs outside the dispatcher. Retire them
// before another test drains the project queue.
afterEach(() => {
  getSqlite().exec(
    "UPDATE factory_steps SET status='cancelled' WHERE run_id IN (SELECT id FROM factory_runs WHERE flow_id='f') AND status='running'; UPDATE factory_runs SET status='cancelled' WHERE flow_id='f' AND status='running'",
  );
});

function assignment(run: string, attempt = 1, requireSummary = false): FactoryContext {
  const db = getSqlite();
  const step = `${run}-${attempt}`;
  if (attempt === 1)
    db.query(`INSERT INTO factory_runs(id,project_id,flow_id,revision,definition,frozen,state,status,root_id,origin,correlation,cwd,started_at)
   VALUES(?,'prj','f',1,?,'{}','{}','running',?,?,'',?,0)`).run(
      run,
      JSON.stringify({ nodes: { work: { ...node, require_summary: requireSummary } } }),
      run,
      run,
      process.cwd(),
    );
  db.query(
    "INSERT INTO factory_steps(id,run_id,node_id,kind,attempt,status) VALUES(?,?,'work','agent',?,'running')",
  ).run(step, run, attempt);
  calls.length = 0;
  tokens = 0;
  outcome = "completed";
  return {
    run_id: run,
    step_id: step,
    node_id: "work",
    node: freezeFactoryAgent(node, "prj"),
    project_id: "prj",
    task_id: null,
    cwd: process.cwd(),
    attempt,
    history: [],
    vars: { revision: "abc123" },
    signal: new AbortController().signal,
    token_limit: 200,
    bindSession(id) {
      db.query("UPDATE factory_steps SET session_id=? WHERE id=?").run(id, step);
    },
    usage(count) {
      tokens += count;
    },
  };
}

function report(ctx: FactoryContext, id: string, outcome = "ok", summary = "examined") {
  return executeTool(
    "flow_report",
    {
      run_id: ctx.run_id,
      node_run_id: ctx.step_id,
      outcome,
      summary,
      evidence: ["proof"],
    },
    { agentSessionId: id },
  );
}

test("a visit accepts exactly one declared verdict from its assigned session, then resumes in a fresh binding", async () => {
  const ctx = assignment("twice", 1, true);
  handler = async (id) => {
    expect(await report(ctx, "unrelated")).toStartWith("Error:");
    expect(await report(ctx, id, "other")).toStartWith("Error:");
    expect(await report(ctx, id, "ok", "  ")).toContain("nonblank summary");
    expect(
      await executeTool(
        "flow_report",
        { run_id: ctx.run_id, node_run_id: ctx.step_id, outcome: "ok" },
        { agentSessionId: id },
      ),
    ).toContain("nonblank summary");
    expect(await report(ctx, id)).toStartWith("Saved");
    expect(await report(ctx, id)).toStartWith("Saved");
    expect(await report(ctx, id, "blocked")).toStartWith("Error:");
  };
  const result = await executeFactoryAgent(ctx);
  expect(readFactoryReport(ctx.step_id)).toEqual(result);
  expect(result.evidence).toEqual(["proof"]);
  expect(calls[0]?.prompt).toContain("abc123");
  const first = calls[0]?.id ?? "";
  expect(tokens).toBe(5);
  expect(await report(ctx, first)).toStartWith("Error:");
  const next = assignment("twice", 2);
  handler = async (id) => {
    expect(await report(next, first)).toStartWith("Error:");
    expect(await report(next, id)).toStartWith("Saved");
  };
  await executeFactoryAgent(next);
  expect(calls[0]?.native).toBe(`native-${first}`);
  expect(calls[0]?.id).not.toBe(first);
});

test("missing report triggers one reminder only and charges each turn", async () => {
  const ctx = assignment("recover");
  handler = async (id) => {
    if (calls.length === 2) expect(await report(ctx, id)).toStartWith("Saved");
  };
  await executeFactoryAgent(ctx);
  expect(calls[1]?.prompt).toContain("Recovery reminder");
  expect(tokens).toBe(10);
  const missing = assignment("missing");
  handler = async () => {};
  await expect(executeFactoryAgent(missing)).rejects.toThrow("Missing flow_report");
  expect(calls.length).toBe(2);
});

test("worker interruption is charged and a depleted budget blocks recovery", async () => {
  const ctx = assignment("interrupted");
  handler = async () => {};
  outcome = "interrupted";
  await expect(executeFactoryAgent(ctx)).rejects.toThrow("interrupted");
  expect(tokens).toBe(5);
  const low = assignment("low");
  low.token_limit = 5;
  await expect(executeFactoryAgent(low)).rejects.toThrow("Token budget");
  expect(calls.length).toBe(1);
});

test("profile and frozen reference drift fail before launch", () => {
  expect(validateFactoryAgent({ ...node, agent: "no-such-factory-profile" }, "prj")).toHaveLength(
    1,
  );
  expect(validateFactoryAgent({ ...node, reference_hash: "changed" }, "prj")).toHaveLength(1);
});

test("APM profile and package instructions are supplied by the ORC session factory", async () => {
  createPackage("factory-role", "name: factory-role\nversion: '1.0.0'\n", [
    {
      path: ".apm/agents/review.agent.md",
      content: "---\ndescription: Review\n---\nScrutinize retries.",
    },
    {
      path: ".apm/instructions/review.instructions.md",
      content: "---\ndescription: Evidence\n---\nRequire a receipt.",
    },
  ]);
  const ctx = assignment("packaged");
  ctx.node = freezeFactoryAgent({ ...node, agent: "factory-role/review" }, "prj");
  handler = async (id) => {
    expect(await report(ctx, id)).toStartWith("Saved");
  };
  await executeFactoryAgent(ctx);
  expect(calls[0]?.prompt).toContain("Scrutinize retries.");
  expect(calls[0]?.prompt).toContain("Require a receipt.");
});

test("isolated Assistant classifies and diagnoses idle workers without MCP, approvals, or main chat", async () => {
  const original = createBackend("claude");
  const cfg = loadConfig().agent_loop;
  const idle = cfg.session_idle_timeout_minutes;
  const sessions: SessionOpts[] = [];
  const replies: string[] = [];
  let release: () => void = () => {};
  registerBackend("claude", () => ({
    ...original,
    async preflight() {
      return { ok: true };
    },
    async resumeSession() {
      throw new Error("Unexpected conversation resume");
    },
    async startSession(opts) {
      sessions.push(opts);
      return {
        ...session(opts),
        async *events(): AsyncGenerator<AgentEvent> {
          yield {
            type: "text",
            data:
              replies.shift() ??
              (sessions.length === 1
                ? '{"outcome":"blocked","summary":"Needs clarification"}'
                : "Check the pending operation"),
          };
          yield { type: "result", data: { usage: { total_tokens: 7 } } };
        },
      };
    },
  }));
  try {
    bootstrapAssistant();
    saveAssistantSettings({ ...assistantSettings().settings, model: "current-router-model" });
    const route = assignment("classify");
    route.node = freezeFactoryAgent(
      { kind: "agent", agent: "$assistant", outcomes: ["ok", "blocked"] },
      "prj",
    );
    expect((await executeFactoryAgent(route)).outcome).toBe("blocked");
    expect(tokens).toBe(7);
    const ctx = assignment("stalled");
    cfg.session_idle_timeout_minutes = 0.001;
    handler = async () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    await expect(executeFactoryAgent(ctx)).rejects.toThrow("Check the pending operation");
    expect(tokens).toBe(7);
    expect(sessions).toHaveLength(2);
    for (const opts of sessions) {
      expect(opts.model).toBe("current-router-model");
      expect(opts.orcMcp).toBe(false);
      expect(opts.autoApprove).toBe(false);
      expect(opts.toolAllowlist).toEqual([]);
      expect(opts.orcPreviewSessionId).toBeUndefined();
      expect(opts.attentionContext).toBeUndefined();
    }
    expect(readFactoryReport(ctx.step_id)).toBeNull();
    cfg.session_idle_timeout_minutes = idle;
    function typed(id: string) {
      const step = assignment(id);
      step.node = freezeFactoryAgent(
        {
          kind: "agent",
          agent: "$assistant",
          outcomes: ["ok"],
          output_schema: {
            type: "object",
            properties: { valid: { type: "boolean" } },
            required: ["valid"],
          },
        },
        "prj",
      );
      getSqlite()
        .query("UPDATE factory_runs SET definition=? WHERE id=?")
        .run(JSON.stringify({ nodes: { work: step.node } }), id);
      return step;
    }
    const invalid = '{"outcome":"ok","vars":{"valid":1}}';
    replies.push(invalid, '{"outcome":"ok","vars":{"valid":true}}');
    const corrected = typed("correct-once");
    expect((await executeFactoryAgent(corrected)).vars).toEqual({ valid: true });
    expect(tokens).toBe(14);
    expect(calls[1]?.prompt).toContain("Invalid vars.valid");
    replies.push(invalid, invalid);
    const rejected = typed("twice-invalid");
    await expect(executeFactoryAgent(rejected)).rejects.toThrow("Invalid vars.valid");
    expect(calls).toHaveLength(2);
    expect(readFactoryReport(rejected.step_id)).toBeNull();
    replies.push(invalid);
    const spent = typed("spent-correction");
    spent.token_limit = 7;
    await expect(executeFactoryAgent(spent)).rejects.toThrow("Token budget");
    expect(calls).toHaveLength(1);
  } finally {
    release();
    cfg.session_idle_timeout_minutes = idle;
    registerBackend("claude", () => original);
  }
});

test("the Assistant router falls back to a capable provider when the chat agent cannot enforce its allowlist", () => {
  bootstrapAssistant();
  const previous = assistantSettings().settings;
  const routerNode = FlowNodeSchema.parse({
    kind: "agent",
    agent: "$assistant",
    outcomes: ["ok", "blocked"],
  });
  saveAssistantSettings({ ...previous, providerId: "codex", model: "chat-only-model" });
  try {
    const frozen = freezeFactoryAgent(routerNode, "prj");
    expect(frozen.backend).toBe("claude");
    expect(frozen.model).not.toBe("chat-only-model");
    const providers = readProviderSettings();
    const capable = providers.providers.filter((p) => p.agent === "claude" || p.agent === "pi");
    saveProviderSettings({
      ...providers,
      providers: providers.providers.map((p) =>
        p.agent === "claude" || p.agent === "pi" ? { ...p, enabled: false } : p,
      ),
    });
    try {
      expect(validateFactoryAgent(routerNode, "prj")[0]).toContain("Claude or Pi");
    } finally {
      const current = readProviderSettings();
      saveProviderSettings({
        ...current,
        providers: current.providers.map((p) => {
          const original = capable.find((item) => item.id === p.id);
          return original ? { ...p, enabled: original.enabled } : p;
        }),
      });
    }
  } finally {
    saveAssistantSettings(previous);
  }
});

test("saved document review loop corrects invalid reports and checks exact coverage in a Job", async () => {
  calls.length = 0;
  const rows = [
    { file: "policy.md", heading: "Reporting", text: "# Reporting\nContact support." },
    { file: "settings.md", heading: "Access", text: "# Installation" },
  ];
  const check = await req(app, "POST", "/jobs", {
    project_id: "prj",
    name: "check-coverage",
    enabled: true,
    trigger_type: "manual",
    command: `bun -e 'const {rows,results}=JSON.parse(await Bun.stdin.text()); if (rows.length!==results.length || !rows.every((r,i)=>results[i].file===r.file && results[i].present===r.text.includes(r.heading))) process.exit(1); console.log(JSON.stringify(results))'`,
  });
  expect(check.ok).toBe(true);
  const job_id = (await check.json()).id;
  const output_schema = {
    type: "object",
    additionalProperties: false,
    required: ["results"],
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["file", "present"],
          properties: { file: { type: "string" }, present: { type: "boolean" } },
        },
      },
    },
  };
  const definition = {
    name: "document-review",
    entry: "next",
    nodes: {
      next: { kind: "gate", loop: { for_each: "rows" } },
      review: {
        kind: "agent",
        backend,
        prompt: "Append the current file and whether its heading is present to results.",
        outcomes: ["reviewed"],
        output_schema,
      },
      verify: {
        kind: "job",
        job_id,
        inputs: { rows: { var: "rows" }, results: { var: "results" } },
      },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "next", to: "review", when: { outcome: "body" } },
      { from: "review", to: "next", when: { outcome: "reviewed" } },
      { from: "next", to: "verify", when: { outcome: "done" } },
      { from: "verify", to: "done", when: { outcome: "passed" } },
    ],
  };
  const draft = await post("drafts", { project_id: "prj", definition });
  expect(draft.errors).toEqual([]);
  const flow = await post(`drafts/${draft.id}/save`, {});
  let stale: (() => Promise<string>) | undefined;
  let incomplete = false;
  handler = async (id) => {
    const prompt = calls.at(-1)?.prompt ?? "";
    expect(prompt).toContain("Include vars matching this JSON Schema");
    const context = prompt.split("\n").find((line) => line.startsWith('{"project":'));
    if (!context) throw Error("Missing assignment");
    const { next_item: row, results, next_index: index } = JSON.parse(context).vars;
    expect(row).toEqual(rows[index]);
    expect(results).toHaveLength(index);
    const step = getSqlite()
      .query<{ run_id: string; node_run_id: string }, [string]>(
        "SELECT run_id,id AS node_run_id FROM factory_steps WHERE session_id=?",
      )
      .get(id);
    if (!step) throw Error("Missing bound step");
    const submit = (vars: unknown) =>
      executeTool("flow_report", { ...step, outcome: "reviewed", vars }, { agentSessionId: id });
    if (stale) expect(await stale()).toStartWith("Error:");
    stale = () => submit({ results: [] });
    for (const invalid of [
      {},
      { results: [{ file: row.file, present: "yes" }] },
      { results: [], unexpected: true },
    ]) {
      expect(await submit(invalid)).toContain("Invalid vars");
      expect(readFactoryReport(step.node_run_id)).toBeNull();
    }
    const present = row.text.includes(row.heading);
    expect(
      await submit({
        results: incomplete && index === 1 ? results : [...results, { file: row.file, present }],
      }),
    ).toStartWith("Saved");
  };
  async function execute(key: string) {
    const run = await post("runs", {
      project_id: "prj",
      flow_id: flow.id,
      key,
      input: { rows, results: [] },
    });
    for (let i = 0; i < 300; i++) {
      await drainFactory();
      const state = await (await req(app, "GET", `/factory/runs/${run.id}`)).json<FactoryRun>();
      if (state.status !== "running") return state;
      await Bun.sleep(10);
    }
    throw Error("Review did not settle");
  }
  const success = await execute("doc-review");
  expect(success.reason).toBeNull();
  expect(success.status).toBe("completed");
  expect(success.steps.find((s) => s.node_id === "verify")?.outcome).toBe("passed");
  expect(calls).toHaveLength(rows.length);
  incomplete = true;
  const gap = await execute("doc-review-gap");
  expect(gap.status).toBe("halted");
  expect(gap.steps.find((s) => s.node_id === "verify")?.outcome).toBe("failed");
  expect(gap.steps.some((s) => s.node_id === "done")).toBe(false);
});

test("a saved flow plans a batch, runs two isolated reviews, retries one and verifies ordered coverage", async () => {
  calls.length = 0;
  const rows = [
    { file: "a.md", heading: "Scope", text: "Scope" },
    { file: "b.md", heading: "Links", text: "Other" },
    { file: "c.md", heading: "History", text: "History" },
  ];
  async function job(name: string, script: string) {
    const response = await req(app, "POST", "/jobs", {
      project_id: "prj",
      name,
      enabled: true,
      trigger_type: "manual",
      command: `bun -e '${script}'`,
    });
    expect(response.ok).toBe(true);
    return (await response.json()).id;
  }
  const plan = await job(
    "plan-batch",
    "const {docs}=JSON.parse(await Bun.stdin.text()); console.log(JSON.stringify(docs))",
  );
  const verify = await job(
    "verify-batch",
    "const {plan,results}=JSON.parse(await Bun.stdin.text());const rows=JSON.parse(plan);if(results.length!==rows.length || !rows.every((r,i)=>results[i].index===i && results[i].vars.file===r.file && results[i].vars.present===r.text.includes(r.heading)))process.exit(1); console.log(JSON.stringify(results))",
  );
  const definition = {
    name: "batch-review",
    entry: "plan",
    limits: { max_parallel: 2, reset_on_revisit: false },
    nodes: {
      plan: { kind: "job", job_id: plan, inputs: { docs: rows } },
      next: {
        kind: "gate",
        loop: { for_each: "plan_output", max_parallel: 2, max_retries: 1, collect: "reports" },
      },
      review: {
        kind: "agent",
        backend,
        prompt: "Check the requested heading in next_item.",
        outcomes: ["reviewed", "failed"],
        output_schema: {
          type: "object",
          properties: { file: { type: "string" }, present: { type: "boolean" } },
          required: ["file", "present"],
        },
      },
      verify: {
        kind: "job",
        job_id: verify,
        inputs: { plan: { var: "plan_output" }, results: { var: "reports" } },
      },
      done: { kind: "terminal" },
    },
    edges: [
      { from: "plan", to: "next", when: { outcome: "passed" } },
      { from: "next", to: "review", when: { outcome: "body" } },
      { from: "review", to: "next" },
      { from: "next", to: "verify", when: { outcome: "done" } },
      { from: "verify", to: "done", when: { outcome: "passed" } },
    ],
  };
  const draft = await post("drafts", { project_id: "prj", definition });
  expect(draft.errors).toEqual([]);
  const flow = await post(`drafts/${draft.id}/save`, {});
  const started = await post("runs", { project_id: "prj", flow_id: flow.id, key: "ordered" });
  const first = Promise.withResolvers<void>();
  const visits: string[] = [];
  let live = 0,
    peak = 0;
  handler = async (id) => {
    const call = calls.find((c) => c.id === id);
    const context = call?.prompt.split("\n").find((line) => line.startsWith('{"project":'));
    if (!context) throw Error("Missing assignment");
    const { vars, handoffs } = JSON.parse(context);
    expect(call?.native).toBeUndefined();
    expect(handoffs).toEqual([]);
    expect(vars.plan_output).toBeUndefined();
    expect(vars.reports).toBeUndefined();
    const { next_index: index, next_item: row, next_retry: retry } = vars;
    expect(row).toEqual(rows[index]);
    peak = Math.max(peak, ++live);
    try {
      if (index === 0) await first.promise;
      const step = getSqlite()
        .query<{ id: string }, [string]>("SELECT id FROM factory_steps WHERE session_id=?")
        .get(id);
      if (!step) throw Error("Missing step");
      const submit = (outcome: string, vars: unknown) =>
        executeTool(
          "flow_report",
          { run_id: started.id, node_run_id: step.id, outcome, vars },
          { agentSessionId: id },
        );
      const report = { file: row.file, present: row.text.includes(row.heading) };
      expect(await submit("reviewed", { ...report, plan_output: "[]" })).toContain(
        "protected_loop_input",
      );
      expect(await submit("reviewed", { file: row.file })).toContain("Invalid vars.present");
      expect(await submit(index === 1 && retry === 0 ? "failed" : "reviewed", report)).toStartWith(
        "Saved",
      );
      visits.push(`${index}:${retry}`);
      if (index === 2) first.resolve();
    } finally {
      live--;
    }
  };
  const cfg = loadConfig().agent_loop;
  const before = cfg.max_workers;
  cfg.max_workers = 3;
  try {
    for (let i = 0; i < 300; i++) {
      await drainFactory();
      const state = await (await req(app, "GET", `/factory/runs/${started.id}`)).json<FactoryRun>();
      if (state.status !== "running") {
        expect(state.reason).toBeNull();
        expect(state.status).toBe("completed");
        expect(peak).toBe(2);
        expect(visits).toEqual(["1:0", "1:1", "2:0", "0:0"]);
        expect(state.steps.filter((s) => s.node_id === "verify").map((s) => s.outcome)).toEqual([
          "passed",
        ]);
        return;
      }
      await Bun.sleep(10);
    }
    throw Error(`No progress: ${visits}`);
  } finally {
    first.resolve();
    cfg.max_workers = before;
  }
}, 10000);
