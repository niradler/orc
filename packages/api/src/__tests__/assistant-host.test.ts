import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import * as execHost from "@orcai/core/exec-host";
import { orcHome } from "@orcai/core/home";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { currentAssistant, drainChatTurns, seedAssistant } from "../routes/chat";
import type { createApp } from "../server";
import { assistantProject } from "../sessions/assistant";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
const previousHost = process.env.ORC_SSH_HOST;
let homeSpy: ReturnType<typeof spyOn> | undefined;

beforeAll(() => {
  app = setupTestApp();
});

afterAll(async () => {
  await drainChatTurns();
  teardownTestApp();
  homeSpy?.mockRestore();
  if (previousHost === undefined) delete process.env.ORC_SSH_HOST;
  else process.env.ORC_SSH_HOST = previousHost;
  resetConfig();
});

test("the Assistant anchors to the configured SSH execution host and seeds host-valid routines", async () => {
  process.env.ORC_SSH_HOST = "lab";
  resetConfig();
  homeSpy = spyOn(execHost, "hostHome").mockResolvedValue("/home/nir");

  const res = await req(app, "POST", "/chat/assistant/thread");
  expect(res.status).toBe(200);
  const thread = await res.json<{ host: string | null; cwd: string; projectId: string }>();
  // The session executes on the SSH host; the ORC-side profile stays container-local.
  expect(thread.host).toBe("lab");
  expect(thread.cwd).toBe(join(orcHome(), "assistant"));

  await seedAssistant(assistantProject());
  const routines = getSqlite()
    .query<{ name: string; working_dir: string }, [string]>(
      "SELECT name, working_dir FROM jobs WHERE project_id = ? ORDER BY name",
    )
    .all(thread.projectId);
  expect(routines.length).toBeGreaterThan(0);
  for (const routine of routines) expect(routine.working_dir).toBe("/home/nir");
});

test("a stale local Assistant thread is re-anchored to the configured execution host", async () => {
  process.env.ORC_SSH_HOST = "lab";
  resetConfig();
  homeSpy = spyOn(execHost, "hostHome").mockResolvedValue("/home/nir");

  const project = assistantProject();
  const store = new ChatStore(getSqlite());
  const stale = currentAssistant();
  // Simulate a thread created before the Assistant followed the execution host.
  store.save({ ...stale, host: null, runtimeId: "native-on-old-host", sourceId: null });
  expect(store.get(stale.id)?.host).toBeNull();

  const reopened = currentAssistant();
  expect(reopened.id).toBe(stale.id);
  expect(reopened.host).toBe("lab");
  // The old host's native session cannot be resumed, so the next turn starts fresh.
  expect(reopened.runtimeId).toBeNull();
  expect(store.get(stale.id)?.host).toBe("lab");
  expect(project.scope).toBe(join(orcHome(), "assistant"));
});
