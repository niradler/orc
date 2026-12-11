import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import { readProviderSettings, saveProviderSettings } from "@orc/core/provider-service";
import { getSqlite } from "@orc/db/client";
import { MemoryStore } from "@orc/db/memories";
import { drainChatTurns, seedAssistant } from "../routes/chat";
import type { createApp } from "../server";
import { assistantInstructions, assistantProject } from "../sessions/assistant";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = setupTestApp();
  const settings = readProviderSettings();
  const template = settings.providers.find((item) => item.agent === "claude");
  if (!template) throw new Error("Missing built-in Claude fixture profile");
  saveProviderSettings({
    ...settings,
    providers: [
      ...settings.providers,
      { ...template, id: "own-fixture", name: "Own fixture", enabled: true },
    ],
  });
});

afterAll(async () => {
  await drainChatTurns();
  teardownTestApp();
});

const jobs = (projectId: string) =>
  getSqlite()
    .query<{ name: string }, [string]>("SELECT name FROM jobs WHERE project_id = ? ORDER BY name")
    .all(projectId)
    .map((row) => row.name);

test("the Assistant never adopts a user project named assistant, and re-seeds only missing routines", async () => {
  const userScope = join(orcHome(), "work", "assistant-app");
  mkdirSync(userScope, { recursive: true });
  getSqlite()
    .query(
      "INSERT INTO projects (id, name, status, scope, created_at, updated_at) VALUES ('usr001', 'assistant', 'active', ?, unixepoch(), unixepoch())",
    )
    .run(userScope);
  const memories = new MemoryStore(getSqlite());
  memories.create({ project_id: "usr001", name: "note", description: "mine", content: "keep" });

  const res = await req(app, "POST", "/chat/assistant/thread");
  expect(res.status).toBe(200);
  const thread = await res.json<{ projectId: string; cwd: string }>();
  expect(thread.projectId).not.toBe("usr001");
  expect(thread.cwd).toBe(join(orcHome(), "assistant"));
  expect(existsSync(join(userScope, ".apm"))).toBe(false);
  expect(memories.list("usr001").map((memory) => memory.description)).toEqual(["mine"]);
  expect(loadConfig().assistant_state?.project_id).toBe(thread.projectId);

  const own = assistantProject();
  expect(own).toEqual({ id: thread.projectId, name: "orc-assistant", scope: thread.cwd });
  expect(assistantInstructions(own.scope)).toContain("Your own project is `orc-assistant`");

  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["memory-digest", "morning-brief"]);
  expect(jobs("usr001")).toEqual([]);

  getSqlite().query("DELETE FROM jobs WHERE project_id = ? AND name = 'morning-brief'").run(own.id);
  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["memory-digest"]);

  getSqlite().query("DELETE FROM jobs WHERE project_id = ?").run(own.id);
  const { updateGlobalConfig } = await import("@orc/core/config");
  updateGlobalConfig((config) => {
    config.assistant_state = { project_id: own.id, seeded_jobs: ["memory-digest"] };
  });
  await Promise.all([seedAssistant(own), seedAssistant(own)]);
  expect(jobs(own.id)).toEqual(["morning-brief"]);
  expect(loadConfig().assistant_state?.seeded_jobs?.sort()).toEqual([
    "memory-digest",
    "morning-brief",
  ]);

  updateGlobalConfig((config) => {
    config.assistant_state = { project_id: own.id, seeded_jobs: [] };
  });
  getSqlite().query("DELETE FROM jobs WHERE project_id = ?").run(own.id);
  getSqlite()
    .query(
      "INSERT INTO jobs (id, name, project_id, command, trigger_type) VALUES ('oth001', 'memory-digest', 'usr001', 'true', 'manual')",
    )
    .run();
  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["morning-brief"]);
  expect(jobs("usr001")).toEqual(["memory-digest"]);
});
