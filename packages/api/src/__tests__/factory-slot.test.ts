import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, registerBackend, type SessionOpts } from "@orcai/agent-runtime";
import { getDb, getSqlite } from "@orcai/db/client";
import { projects } from "@orcai/db/schema";
import { acquireAgentSlot } from "@orcai/runner/agent-slots";
import { drainFactory } from "@orcai/runner/factory-dispatch";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const backend = "factory-slot-fixture";
let app: ReturnType<typeof setupTestApp>;
let scope: string;

beforeAll(() => {
  app = setupTestApp();
  scope = mkdtempSync(join(tmpdir(), "orc-factory-slot-"));
  getDb().insert(projects).values({ id: "prj", name: "Factory", scope }).run();
  registerBackend(backend, () => ({
    name: backend,
    async startSession(opts: SessionOpts) {
      return {
        id: opts.orcPreviewSessionId ?? "",
        async send() {},
        respondPermission() {},
        async close() {},
        alive: () => true,
        async *events(): AsyncGenerator<AgentEvent> {
          yield { type: "result", data: { runtimeSessionId: "native", outcome: "completed" } };
        },
      };
    },
    async resumeSession() {
      throw new Error("not resumed");
    },
    async preflight() {
      return { ok: true };
    },
    async stop() {},
  }));
});

afterAll(() => {
  teardownTestApp();
  if (scope) rmSync(scope, { recursive: true, force: true });
});

async function post(path: string, body: unknown) {
  const response = await req(app, "POST", `/factory/${path}`, body);
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

const stepStatus = () =>
  getSqlite()
    .query<{ status: string }, []>("SELECT status FROM factory_steps WHERE node_id='build'")
    .get()?.status;

test("a factory agent step yields a freed worker slot to a job already waiting for it", async () => {
  const sqlite = getSqlite();
  const hold = (id: string) =>
    sqlite
      .query(
        "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role) VALUES(?,'claude','job','/tmp',?,'__task-loop__','running','worker')",
      )
      .run(id, id);
  hold("slot-holder");
  const draft = await post("drafts", {
    project_id: "prj",
    definition: {
      name: "yield-slot",
      entry: "build",
      nodes: {
        build: { kind: "agent", backend, outcomes: ["ok"], prompt: "Inspect" },
        done: { kind: "terminal" },
      },
      edges: [{ from: "build", to: "done", when: { outcome: "ok" } }],
    },
  });
  const flow = await post(`drafts/${draft.id}/save`, {});
  await post("runs", {
    project_id: "prj",
    flow_id: flow.id,
    key: "yield-slot",
    budget: { tokens: 200 },
  });
  await drainFactory();
  expect(stepStatus()).toBe("queued");

  const waiting = acquireAgentSlot(10_000, () => hold("waiting-job"));
  await Bun.sleep(50);
  sqlite.query("UPDATE gateway_sessions SET status='stopped' WHERE id='slot-holder'").run();
  await drainFactory();
  expect(stepStatus()).toBe("queued");
  await waiting;
  sqlite.query("UPDATE gateway_sessions SET status='stopped' WHERE id='waiting-job'").run();
});
