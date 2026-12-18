import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resetConfig } from "@orcai/core/config";
import { createSkill } from "@orcai/core/skill-service";
import { closeDb, getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { OrcMcpClient } from "@orcai/pi";
import { z } from "zod";
import { maybeAugmentCallTool, TASKS_EXTENSION_ID } from "../mcp-tasks.js";

const home = mkdtempSync(join(tmpdir(), "orc-mcp-v2-"));
const env = {
  ORC_HOME: home,
  ORC_DB_PATH: join(home, "test.sqlite"),
  ORC_ACTIVE_PROJECT: "",
  ORC_API_SECRET: "mcp-v2-fixture",
};
const saved = Object.fromEntries(
  [...Object.keys(env), "ORC_API_BASE"].map((key) => [key, process.env[key]]),
);
let server: ReturnType<typeof Bun.serve>;
const methods: string[] = [];
const httpConfig = () => ({
  apiBase: server.url.origin,
  transport: "http" as const,
  command: "orc",
  secret: env.ORC_API_SECRET,
  timeoutMs: 5000,
});
beforeAll(async () => {
  Object.assign(process.env, env);
  resetConfig();
  getSqlite();
  const { createApp } = await import("@orcai/api/server");
  const app = createApp();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method === "POST" && new URL(req.url).pathname === "/mcp")
        methods.push(z.object({ method: z.string() }).parse(await req.clone().json()).method);
      return app.fetch(req);
    },
  });
  process.env.ORC_API_BASE = server.url.origin;
  resetConfig();
});
afterAll(async () => {
  await server?.stop(true);
  closeDb();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});

test("discovery requires the same authentication as tool calls", async () => {
  const response = await fetch(new URL("/mcp", server.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
  expect(response.status).toBe(401);
});

test("the SDK verifies the skill manifest and resource bytes over modern HTTP", async () => {
  createSkill(
    "demo-mcp",
    "---\nname: demo-mcp\ndescription: Example for MCP.\n---\n\nDemo body.\n",
  );
  const pi = new OrcMcpClient(httpConfig(), "demo", home);
  try {
    const skills = new SkillsClient(await pi.connect());
    expect(skills.supported).toBe(true);
    const entry = await skills.get("skill://demo-mcp/SKILL.md");
    expect(entry.cacheScope).toBe("private");
    const file = await skills.read(entry.skill);
    expect(file.verified).toBe(true);
    expect(file.text).toContain("Demo body.");
  } finally {
    await pi.close();
  }
});

test("Pi discovers the HTTP task extension and consumes the terminal poll without another request", async () => {
  const pi = new OrcMcpClient(httpConfig(), "demo", home);
  try {
    methods.length = 0;
    const client = await pi.connect();
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getServerCapabilities()?.extensions?.[TASKS_EXTENSION_ID]).toEqual({});
    expect(methods).toContain("server/discover");
    expect((await pi.listTools()).map((t) => t.name)).toContain("tool_execute");
    const sync = await pi.call("tool_execute", { code: "return 17" });
    expect(sync.isError).toBe(false);
    expect(getSqlite().query("select count(*) as n from mcp_tasks").get()).toEqual({ n: 0 });
    const handle = await pi.callTask("tool_execute", { code: "return 23" });
    expect(
      getSqlite().query("select flavor from mcp_tasks where task_id=?").get(handle.taskId),
    ).toEqual({ flavor: "v2" });
    const result = await pi.waitForTask(handle.taskId, { pollMs: 20, timeoutMs: 5000 });
    expect(result.raw).toMatchObject({ structuredContent: { result: 23 } });
    expect(methods).toContain("tasks/get");
    expect(methods).not.toContain("tasks/result");
    const explicit = await pi.callTask("project_list", {}, { ttlMs: 70000 });
    expect(explicit.ttl).toBe(70000);
    expect((await pi.waitForTask(explicit.taskId, { pollMs: 20, timeoutMs: 3000 })).isError).toBe(
      false,
    );
    await pi.cancelTask(handle.taskId);
    expect((await pi.taskStatus(handle.taskId)).status).toBe("completed");
  } finally {
    await pi.close();
  }
});

test("Pi can answer a form while a task is running over HTTP", async () => {
  const pi = new OrcMcpClient(httpConfig(), "demo", home, async ({ message }) => {
    expect(message).toBe("Pick color");
    return { action: "accept", content: { color: "blue" } };
  });
  try {
    const result = await pi.callAndWait(
      "tool_execute",
      {
        code: 'return await tools.elicit("Pick color",{type:"object",properties:{color:{type:"string",enum:["blue","red"]}},required:["color"]})',
      },
      { pollMs: 20, timeoutMs: 4000 },
    );
    expect(result.raw).toMatchObject({
      structuredContent: { result: { action: "accept", content: { color: "blue" } } },
    });
    expect(methods).toContain("tasks/update");
  } finally {
    await pi.close();
  }
});

function stdioTransport() {
  return new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "../index.ts")],
    cwd: home,
    env,
    stderr: "pipe",
  });
}

test("a second stdio client can answer a running HTTP task", async () => {
  const pi = new OrcMcpClient(httpConfig(), "demo", home, async () => ({ action: "cancel" }));
  const client = new Client(
    { name: "second-client", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = stdioTransport();
  try {
    const handle = await pi.callTask("tool_execute", {
      code: 'return await tools.elicit("Pick color",{type:"object",properties:{color:{type:"string"}}})',
    });
    try {
      const status = () =>
        getSqlite()
          .query<{ status: string }, [string]>("SELECT status FROM mcp_tasks WHERE task_id=?")
          .get(handle.taskId)?.status;
      const deadline = Date.now() + 3000;
      while (status() === "working" && Date.now() < deadline) await Bun.sleep(20);
      expect(status()).toBe("input_required");
      await client.connect(transport, { timeout: 8000 });
      expect(status()).toBe("input_required");
      const pending = await client.request(
        { method: "tasks/get", params: { taskId: handle.taskId } },
        z.object({ inputRequests: z.record(z.string(), z.unknown()) }),
      );
      const key = Object.keys(pending.inputRequests)[0];
      if (!key) throw new Error("expected a pending form");
      await client.request(
        {
          method: "tasks/update",
          params: {
            taskId: handle.taskId,
            inputResponses: { [key]: { action: "accept", content: { color: "blue" } } },
          },
        },
        z.object({}),
      );
      const finish = Date.now() + 3000;
      while (status() !== "completed" && Date.now() < finish) await Bun.sleep(20);
      expect(status()).toBe("completed");
      expect((await pi.taskResult(handle.taskId)).raw).toMatchObject({
        structuredContent: { result: { action: "accept", content: { color: "blue" } } },
      });
    } finally {
      await pi.cancelTask(handle.taskId);
    }
  } finally {
    await client.close();
    await transport.close();
    await pi.close();
  }
}, 15000);

test("another process can cancel the active executor", async () => {
  const client = new Client(
    { name: "cancel-test", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = stdioTransport();
  try {
    await client.connect(transport, { timeout: 8000 });
    const aborted = Promise.withResolvers<void>();
    const handle = maybeAugmentCallTool(
      {
        method: "tools/call",
        params: {
          name: "session_wait",
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { [TASKS_EXTENSION_ID]: {} },
            },
          },
        },
      },
      async (signal) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        await aborted.promise;
        return { content: [] };
      },
      { owner: "global", eligibleTools: new Set(["session_wait"]) },
    );
    if (!handle || !("taskId" in handle)) throw new Error("expected task");
    try {
      await client.request(
        { method: "tasks/cancel", params: { taskId: handle.taskId } },
        z.object({}),
      );
      await aborted.promise;
    } finally {
      aborted.resolve();
    }
  } finally {
    await client.close();
    await transport.close();
  }
}, 15000);

test("an open client observes a stdio executor exiting mid-task", async () => {
  const client = new Client(
    { name: "owner", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = stdioTransport();
  const pi = new OrcMcpClient(httpConfig(), "demo", home);
  try {
    await client.connect(transport, { timeout: 8000 });
    client.acceptResultType("tools/call", "task");
    const { taskId } = await client.request(
      {
        method: "tools/call",
        params: {
          name: "tool_execute",
          arguments: {
            code: 'return await tools.elicit("Wait for owner",{type:"object",properties:{choice:{type:"string"}}})',
          },
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { [TASKS_EXTENSION_ID]: {} },
              elicitation: { form: {} },
            },
          },
        },
      },
      z.object({ taskId: z.string() }),
    );
    expect(["input_required", "working"]).toContain((await pi.taskStatus(taskId)).status);
    await client.close();
    await transport.close();
    const deadline = Date.now() + 3000;
    let state = await pi.taskStatus(taskId);
    while (state.status !== "failed" && Date.now() < deadline) {
      await Bun.sleep(50);
      state = await pi.taskStatus(taskId);
    }
    expect(state.status).toBe("failed");
    expect(state.statusMessage).toContain("restarted");
  } finally {
    await pi.close();
    await client.close();
    await transport.close();
  }
}, 15000);

test("modern stdio without Tasks asks once through the durable human request", async () => {
  const client = new Client(
    { name: "form-test", version: "1" },
    { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {} } } },
  );
  const transport = stdioTransport();
  try {
    await client.connect(transport, { timeout: 8000 });
    const call = client.callTool({
      name: "tool_execute",
      arguments: {
        code: 'return await tools.elicit("Pick a planet",{type:"object",properties:{planet:{type:"string"}},required:["planet"]})',
      },
    });
    const store = new HumanRequestStore(getSqlite());
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const pending = store
        .list()
        .find(
          (r) =>
            r.status === "pending" &&
            r.input.kind === "question" &&
            r.input.prompt.includes("Pick a planet"),
        );
      if (pending) {
        store.respond(
          pending.id,
          pending.version,
          { kind: "question", answer: "Mars" },
          { actor: "test" },
        );
        break;
      }
      await Bun.sleep(30);
    }
    expect((await call).structuredContent).toMatchObject({
      result: { action: "accept", content: { planet: "Mars" } },
    });
  } finally {
    await client.close();
    await transport.close();
  }
}, 15000);

for (const mode of ["auto", "legacy"] as const) {
  test(`stdio serves ${mode} clients from the same entry point`, async () => {
    const client = new Client(
      { name: "stdio-test", version: "1" },
      { versionNegotiation: { mode } },
    );
    const transport = stdioTransport();
    try {
      await client.connect(transport, { timeout: 8000 });
      expect(client.getProtocolEra()).toBe(mode === "auto" ? "modern" : "legacy");
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("tool_search");
      expect(
        (await client.callTool({ name: "tool_search", arguments: { query: "session_wait" } }))
          .content.length,
      ).toBeGreaterThan(0);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 15000);
}
