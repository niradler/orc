import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { type AgentEvent, registerBackend, type SessionOpts } from "@orcai/agent-runtime";
import { resetConfig } from "@orcai/core/config";
import * as execHost from "@orcai/core/exec-host";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { jobs } from "@orcai/db/schema";
import { executeJob } from "../executor.js";

const backend = `stub-host-cwd-${process.pid}`;
const cwds: string[] = [];
const previous = {
  db: process.env.ORC_DB_PATH,
  home: process.env.ORC_HOME,
  ssh: process.env.ORC_SSH_HOST,
};
let homeSpy: ReturnType<typeof spyOn> | undefined;

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
  registerBackend(backend, () => ({
    name: backend,
    preflight: async () => ({ ok: true }),
    stop: async () => {},
    startSession: async (opts: SessionOpts) => {
      cwds.push(opts.cwd);
      return {
        id: "stub-session",
        send: async () => {},
        respondPermission: () => {},
        events: async function* (): AsyncIterable<AgentEvent> {
          yield { type: "result", data: { outcome: "completed", runtimeSessionId: "rt" } };
        },
        alive: () => true,
        close: async () => {},
      };
    },
    resumeSession: async () => {
      throw new Error("not resumed");
    },
  }));
});

afterAll(() => {
  homeSpy?.mockRestore();
  for (const [key, value] of [
    ["ORC_DB_PATH", previous.db],
    ["ORC_HOME", previous.home],
    ["ORC_SSH_HOST", previous.ssh],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
});

test("an agent job with a container-local working dir runs in the host home on an SSH host", async () => {
  process.env.ORC_HOME = "/data";
  process.env.ORC_SSH_HOST = "lab";
  resetConfig();
  homeSpy = spyOn(execHost, "hostHome").mockResolvedValue("/home/nir");
  const now = new Date();
  getDb()
    .insert(jobs)
    .values({
      id: "host-cwd-job",
      name: "host-cwd-job",
      command: "",
      trigger_type: "manual",
      timeout_secs: 30,
      working_dir: "/data/assistant",
      action: { type: "agent", agent: backend, prompt: "go", permissions: "auto" },
      created_at: now,
      updated_at: now,
    })
    .run();

  await executeJob({ jobId: "host-cwd-job", triggerBy: "manual" });

  // The session itself must open in the host-valid dir, not the container-local one.
  expect(cwds).toEqual(["/home/nir"]);
  const recorded = getSqlite()
    .query<{ cwd: string }, []>(
      "SELECT cwd FROM gateway_sessions WHERE title='host-cwd-job' ORDER BY rowid DESC LIMIT 1",
    )
    .get();
  expect(recorded?.cwd).toBe("/home/nir");
});
