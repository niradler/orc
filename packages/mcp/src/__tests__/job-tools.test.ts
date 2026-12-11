import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resetConfig } from "@orc/core/config";
import { closeDb, createTestDb, getSqlite } from "@orc/db/client";
import { createMcpServer } from "../server.js";

const saved = Object.fromEntries(
  ["ORC_HOME", "ORC_API_BASE", "ORC_API_SECRET", "ORC_DB_PATH", "ORC_ACTIVE_PROJECT"].map((k) => [
    k,
    process.env[k],
  ]),
);
const home = mkdtempSync(join(tmpdir(), "orc-mcp-jobs-"));
let server: ReturnType<typeof Bun.serve>;
let client: Client;

type ToolText = { content: { type: string; text: string }[]; isError?: boolean };
const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await client.callTool({ name, arguments: args })) as ToolText;
  return { text: result.content[0]?.text ?? "", isError: result.isError === true };
};
const jobRow = (id: string) =>
  getSqlite()
    .query<{ enabled: number; cron_expr: string | null; project_id: string | null }, [string]>(
      "SELECT enabled, cron_expr, project_id FROM jobs WHERE id = ?",
    )
    .get(id);

beforeAll(async () => {
  process.env.ORC_HOME = join(home, ".orc");
  process.env.ORC_API_SECRET = "job-tools-secret";
  process.env.ORC_DB_PATH = ":memory:";
  process.env.ORC_ACTIVE_PROJECT = "";
  resetConfig();
  createTestDb();
  getSqlite()
    .query("INSERT INTO projects (id,name) VALUES ('p1','jobs-one'),('p2','jobs-two')")
    .run();
  const { createApp } = await import("@orc/api/server");
  const app = createApp();
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => app.fetch(r) });
  process.env.ORC_API_BASE = String(server.url).replace(/\/$/, "");
  resetConfig();
  const mcp = createMcpServer({ mode: "full", projects: ["jobs-one"] });
  client = new Client({ name: "job-tools-test", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client?.close();
  await server?.stop(true);
  closeDb();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});

test("should create, reschedule, disable and delete an agent cron job in the connection's project", async () => {
  const created = await call("job_create", {
    name: "weekday-brief",
    trigger_type: "cron",
    cron_expr: "0 9 * * 1-5",
    enabled: true,
    action: {
      type: "agent",
      prompt: "Brief me on open tasks",
      agent: "claude",
      model: "claude-sonnet-4-5",
      profile: "assistant",
      permissions: "read_only",
    },
  });
  expect(created.isError).toBe(false);
  const job = JSON.parse(created.text);
  expect(job).toMatchObject({
    name: "weekday-brief",
    enabled: true,
    trigger_type: "cron",
    cron_expr: "0 9 * * 1-5",
    project_id: "p1",
    action: { type: "agent", model: "claude-sonnet-4-5", profile: "assistant" },
  });
  expect(new Date(job.next_run_at).getTime()).toBeGreaterThan(Date.now());

  const updated = JSON.parse(
    (await call("job_update", { job: "weekday-brief", cron_expr: "30 8 * * 1-5", enabled: false }))
      .text,
  );
  expect(updated).toMatchObject({ id: job.id, enabled: false, cron_expr: "30 8 * * 1-5" });
  expect(updated.next_run_at).toBeNull();
  expect(jobRow(job.id)).toEqual({ enabled: 0, cron_expr: "30 8 * * 1-5", project_id: "p1" });

  const byId = JSON.parse((await call("job_update", { job: job.id, enabled: true })).text);
  expect(byId.next_run_at).not.toBeNull();

  expect((await call("job_delete", { job: "weekday-brief" })).text).toContain(job.id);
  expect(jobRow(job.id)).toBeNull();
});

test("should reject an invalid cron expression with the API's validation message", async () => {
  const result = await call("job_create", {
    name: "bad-cron",
    trigger_type: "cron",
    cron_expr: "not a cron",
    action: { type: "command", command: "echo hi" },
  });
  expect(result).toEqual({ isError: true, text: "Invalid cron expression: not a cron" });
  expect(getSqlite().query("SELECT id FROM jobs WHERE name = 'bad-cron'").get()).toBeNull();
});

test("should reject an agent action missing its prompt before reaching the job store", async () => {
  const result = await call("job_create", {
    name: "no-prompt",
    trigger_type: "manual",
    action: { type: "agent", agent: "claude" },
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain("prompt");
});

test("should address jobs only within the named project and report unknown jobs", async () => {
  const other = JSON.parse(
    (
      await call("job_create", {
        project: "jobs-two",
        name: "nightly-digest",
        trigger_type: "manual",
        action: { type: "task", title: "Digest" },
      })
    ).text,
  );
  expect(other.project_id).toBe("p2");

  const hidden = await call("job_update", { job: "nightly-digest", enabled: true });
  expect(hidden).toEqual({ isError: true, text: "Job not found: nightly-digest" });
  expect((await call("job_delete", { job: other.id })).isError).toBe(true);
  expect(jobRow(other.id)?.project_id).toBe("p2");

  expect((await call("job_delete", { project: "jobs-two", job: "nightly-digest" })).isError).toBe(
    false,
  );
  expect(jobRow(other.id)).toBeNull();
  expect(await call("job_delete", { job: "missing" })).toEqual({
    isError: true,
    text: "Job not found: missing",
  });
});
