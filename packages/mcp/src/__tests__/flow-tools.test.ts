import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import { getUserFlowsDir, reloadFlows } from "@orcai/core/flow-service";
import { closeDb, createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { tasks } from "@orcai/db/schema";
import {
  cancelFlowRun,
  getLatestFlowRunForTask,
  startFlowForTask,
} from "@orcai/runner/flow-runner";
import { eq } from "drizzle-orm";
import { executeTool } from "../tools.js";

const FLOW = "zz-mcp-flow-tools";
const definition = {
  name: FLOW,
  description: "MCP flow tools test flow",
  entry: "work",
  nodes: {
    work: { kind: "agent", skill: "orc-coder", outcomes: ["ok"] },
    done: { kind: "terminal" },
  },
  edges: [{ from: "work", to: "done", when: { outcome: "ok" } }],
};

const flowDir = () => join(getUserFlowsDir(), FLOW);

test("flow_report fences a replaced worker and preserves the first verdict", async () => {
  const id = "report-fence";
  getDb().insert(tasks).values({ id, title: id, status: "todo", flow_override: definition }).run();
  const sqlite = getSqlite();
  async function claim(session: string) {
    const run = await startFlowForTask(id);
    if (!run.ok) throw Error(run.error);
    sqlite
      .query(`INSERT INTO gateway_sessions
      (id,chat_id,backend,mode,status,role,task_id,created_at,updated_at)
      VALUES (?, '__task-loop__','codex','agent:codex','running','worker',?,unixepoch(),unixepoch())`)
      .run(session, id);
    const row = sqlite
      .query(
        "UPDATE flow_node_runs SET status='running', gateway_session_id=? WHERE flow_run_id=? RETURNING id",
      )
      .get(session, run.flowRunId) as { id: string };
    return { run: run.flowRunId, step: row.id };
  }
  const first = await claim("old-session");
  expect(
    await executeTool(
      "flow_report",
      { task: id, node: "work", node_run_id: first.step, outcome: "ok" },
      { agentSessionId: "unrelated" },
    ),
  ).toStartWith("Error:");
  expect(getLatestFlowRunForTask(id)?.nodes[0]?.outcome).toBeNull();
  await cancelFlowRun(first.run, "replace");
  const second = await claim("new-session");
  const report = { task: id, node: "work", outcome: "ok" };
  expect(await executeTool("flow_report", report, { agentSessionId: "old-session" })).toStartWith(
    "Error:",
  );
  expect(await executeTool("flow_report", { ...report, node_run_id: first.step })).toStartWith(
    "Error:",
  );
  expect(await executeTool("flow_report", report)).toStartWith("Error:");
  expect(getLatestFlowRunForTask(id)?.nodes[0]?.outcome).toBeNull();
  const active = { ...report, node_run_id: second.step, vars: { version: 1 } };
  expect(await executeTool("flow_report", active, { agentSessionId: "new-session" })).toStartWith(
    "Reported",
  );
  await executeTool(
    "flow_report",
    { ...active, vars: { version: 2 } },
    { agentSessionId: "new-session" },
  );
  expect(getLatestFlowRunForTask(id)?.vars.version).toBe(1);
});
const task = (id: string) => getDb().select().from(tasks).where(eq(tasks.id, id)).get();

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  resetConfig();
  createTestDb();
  getDb().insert(tasks).values({ id: "mcp-flow-task", title: "Flow target", status: "todo" }).run();
});

afterAll(() => {
  rmSync(flowDir(), { recursive: true, force: true });
  rmSync(join(getUserFlowsDir(), "zz-mcp-flow-broken"), { recursive: true, force: true });
  reloadFlows();
  closeDb();
  delete process.env.ORC_DB_PATH;
  resetConfig();
});

test("flow_create saves a validated user flow and refuses a duplicate or invalid one", async () => {
  const created = await executeTool("flow_create", { definition });
  expect(created).toBe(
    `Created flow: ${FLOW} at ${join(flowDir(), "flow.json")} (2 nodes, 1 edges)`,
  );
  expect(JSON.parse(readFileSync(join(flowDir(), "flow.json"), "utf8"))).toMatchObject({
    name: FLOW,
    entry: "work",
  });

  expect(await executeTool("flow_create", { definition })).toMatch(/^Error: /);
  expect(
    await executeTool("flow_create", { definition, overwrite: true, shadow_builtin: false }),
  ).toStartWith(`Created flow: ${FLOW}`);

  const broken = await executeTool("flow_create", {
    definition: {
      ...definition,
      name: "zz-mcp-flow-broken",
      edges: [{ from: "work", to: "nowhere" }],
    },
  });
  expect(broken).toMatch(/^Error: /);
  expect(existsSync(join(getUserFlowsDir(), "zz-mcp-flow-broken"))).toBe(false);

  expect(
    await executeTool("flow_create", { definition: { ...definition, name: "orc-default" } }),
  ).toMatch(/^Error: /);
});

test("flow_list returns the created user flow next to the builtins", async () => {
  const user = await executeTool("flow_list", { source: "user" });
  expect(user).toContain(`${FLOW} [user]  entry:work  2 nodes, 1 edges`);
  expect(user).not.toContain("orc-default [builtin]");
  const all = await executeTool("flow_list", {});
  expect(all).toContain("orc-default [builtin]");
  expect(all).toContain(`${FLOW} [user]`);
  expect(await executeTool("flow_list", { q: "zz-nothing-matches" })).toBe("No flows found.");
});

test("flow_attach persists a named flow or an inline definition on the task", async () => {
  expect(await executeTool("flow_attach", { task: "mcp-flow-task", name: FLOW })).toContain(
    `Attached flow "${FLOW}" to task`,
  );
  expect(task("mcp-flow-task")).toMatchObject({ flow_name: FLOW, flow_override: null });

  const inline = { ...definition, name: "inline-one-off" };
  expect(await executeTool("flow_attach", { task: "mcp-flow-task", definition: inline })).toContain(
    'Attached inline flow "inline-one-off" to task',
  );
  const row = task("mcp-flow-task");
  expect(row?.flow_name).toBeNull();
  expect(row?.flow_override).toMatchObject({ name: "inline-one-off", entry: "work" });

  expect(await executeTool("flow_attach", { task: "mcp-flow-task", name: "zz-missing" })).toBe(
    "Flow not found: zz-missing",
  );
  expect(await executeTool("flow_attach", { task: "no-such-task", name: FLOW })).toBe(
    "Task not found: no-such-task",
  );
  expect(await executeTool("flow_attach", { task: "mcp-flow-task" })).toBe(
    "Error: pass either name or definition.",
  );
  expect(
    await executeTool("flow_attach", {
      task: "mcp-flow-task",
      definition: { ...definition, entry: "missing" },
    }),
  ).toStartWith("Error: invalid flow definition:");
  expect(task("mcp-flow-task")?.flow_override).toMatchObject({ name: "inline-one-off" });
});
