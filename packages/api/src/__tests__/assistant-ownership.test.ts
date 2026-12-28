import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinitionSchema } from "@orcai/core/agent-instances";
import { loadConfig } from "@orcai/core/config";
import { orcHome } from "@orcai/core/home";
import { legacyMemoryDigestPrompt } from "@orcai/core/job-actions";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import { getSqlite } from "@orcai/db/client";
import { MemoryStore, upgradeMemoryDigests } from "@orcai/db/memories";
import { drainChatTurns, seedAssistant } from "../routes/chat";
import type { createApp } from "../server";
import { BUILTIN_PROFILE, saveDefinition } from "../sessions/agent-definitions";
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

  expect(assistantInstructions(own.scope)).toContain("knowledge base documents");
  expect(assistantInstructions(own.scope)).toContain("**Set guardrails**");
  expect(assistantInstructions(own.scope)).toContain("interactive dashboards");
  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["heartbeat", "memory-digest", "morning-brief"]);
  expect(jobs("usr001")).toEqual([]);
  const listing = await req(app, "GET", `/jobs?project_id=${own.id}`);
  const { jobs: routines } = await listing.json<{
    jobs: { id: string; system: boolean; name: string }[];
  }>();
  expect(routines).toHaveLength(3);
  for (const job of routines) {
    expect(job.system).toBe(true);
    const url = `/jobs/${job.id}`;
    const patch = await req(app, "PATCH", url, { enabled: false });
    expect(await patch.json()).toMatchObject({ enabled: false, system: true });
    expect((await req(app, "DELETE", url)).status).toBe(400);
  }
  const db = getSqlite();
  const digest = routines.find((job) => job.name === "memory-digest");
  if (!digest) throw new Error("Missing digest");
  const readDigest = async () =>
    (await req(app, "GET", `/jobs/${digest.id}`)).json<{ action: Record<string, unknown> }>();
  const profile = "orc-assistant/memory-digest";
  const fresh = await readDigest();
  expect(fresh).toMatchObject({ action: { profile, memory_digest: { stale_days: 30 } } });
  expect(fresh.action.prompt).not.toContain("skill_read");
  db.query(
    "UPDATE jobs SET action=json_set(json_remove(action,'$.profile'),'$.prompt',?,'$.memory_digest.stale_days',7,'$.memory_digest.native_mode','learn') WHERE id=?",
  ).run("Read the memory-digest skill with skill_read and follow it exactly.", digest.id);
  upgradeMemoryDigests(db);
  upgradeMemoryDigests(db);
  expect(await readDigest()).toMatchObject({
    enabled: false,
    action: {
      profile,
      prompt: fresh.action.prompt,
      memory_digest: { stale_days: 7, native_mode: "learn" },
    },
  });
  const legacy = db.query(
    "UPDATE jobs SET action=json_set(json_remove(action,'$.memory_digest','$.profile'),'$.prompt',?) WHERE id=?",
  );
  legacy.run("Custom review", digest.id);
  upgradeMemoryDigests(db);
  expect(await readDigest()).toMatchObject({ action: { prompt: "Custom review" } });
  expect((await readDigest()).action).not.toHaveProperty("memory_digest");
  legacy.run(legacyMemoryDigestPrompt(own.name), digest.id);
  getSqlite().query("UPDATE jobs SET system_routine=NULL WHERE project_id=?").run(own.id);
  await seedAssistant(own);
  expect(
    getSqlite()
      .query("SELECT count(*) n FROM jobs WHERE project_id=? AND system_routine IS NOT NULL")
      .get(own.id),
  ).toEqual({ n: 3 });
  upgradeMemoryDigests(db);
  expect(await readDigest()).toMatchObject({
    enabled: false,
    system: true,
    action: { profile, prompt: fresh.action.prompt, memory_digest: { stale_days: 30 } },
  });

  getSqlite().query("DELETE FROM jobs WHERE project_id = ? AND name = 'morning-brief'").run(own.id);
  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["heartbeat", "memory-digest"]);

  getSqlite().query("DELETE FROM jobs WHERE project_id = ?").run(own.id);
  const { updateGlobalConfig } = await import("@orcai/core/config");
  updateGlobalConfig((config) => {
    config.assistant_state = { project_id: own.id, seeded_jobs: ["memory-digest"] };
  });
  await Promise.all([seedAssistant(own), seedAssistant(own)]);
  expect(jobs(own.id)).toEqual(["heartbeat", "morning-brief"]);
  expect(loadConfig().assistant_state?.seeded_jobs?.sort()).toEqual([
    "heartbeat",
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
  expect(jobs(own.id)).toEqual(["heartbeat", `memory-digest-${own.id}`, "morning-brief"]);
  expect(jobs("usr001")).toEqual(["memory-digest"]);
  expect(await (await req(app, "GET", "/jobs/oth001")).json()).toMatchObject({ system: false });
  const fallback = getSqlite()
    .query<{ id: string }, [string]>("SELECT id FROM jobs WHERE name=?")
    .get(`memory-digest-${own.id}`);
  expect(await (await req(app, "GET", `/jobs/${fallback?.id}`)).json()).toMatchObject({
    system: true,
  });
  updateGlobalConfig((config) => {
    config.assistant_state = { project_id: own.id, seeded_jobs: [] };
  });
  await seedAssistant(own);
  expect(jobs(own.id)).toEqual(["heartbeat", `memory-digest-${own.id}`, "morning-brief"]);
  expect(loadConfig().assistant_state?.seeded_jobs?.sort()).toEqual([
    "heartbeat",
    "memory-digest",
    "morning-brief",
  ]);
});

test("persistent Assistant profiles reject linked APM directories before writing", () => {
  for (const id of ["linked-apm", "linked-agents"]) {
    saveDefinition(AgentDefinitionSchema.parse({ id, profile: BUILTIN_PROFILE }));
    const home = join(orcHome(), "persistents", id);
    const outside = join(orcHome(), "elsewhere", id);
    mkdirSync(outside, { recursive: true });
    const apm = join(home, ".apm");
    if (id === "linked-agents") mkdirSync(apm);
    symlinkSync(
      outside,
      id === "linked-apm" ? apm : join(apm, "agents"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(() => assistantProject(id)).toThrow("Linked agent paths");
    expect(existsSync(join(outside, "agents"))).toBe(false);
    expect(existsSync(join(outside, "assistant.agent.md"))).toBe(false);
    expect(
      getSqlite().query("SELECT project_id FROM assistant_bindings WHERE instance_id=?").get(id),
    ).toBeNull();
  }
});
