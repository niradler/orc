import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { resetConfig, updateGlobalConfig } from "@orc/core/config";
import { encryptSecret } from "@orc/core/secrets";
import { closeDb, getSqlite } from "@orc/db/client";
import { closeKnowledgeService, getKnowledgeService } from "@orc/knowledge";
import { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

afterEach(async () => {
  await closeKnowledgeService();
  teardownTestApp();
});

test("a reviewed task publishes one cited lesson that is searchable after restart", async () => {
  setupTestApp();
  closeDb();
  const testHome = process.env.ORC_HOME;
  if (!testHome) throw new Error("Test home was not initialized");
  process.env.ORC_DB_PATH = join(testHome, "lesson-pilot.db");
  resetConfig();
  let app = createApp();

  const projectId = (await (await req(app, "POST", "/projects", { name: "release-pilot" })).json())
    .id;
  const otherProjectId = (
    await (await req(app, "POST", "/projects", { name: "other-team" })).json()
  ).id;
  const base = async (name: string, project_id: string | null, editable_by = ["ui", "api"]) =>
    (await (await req(app, "POST", "/kb/bases", { name, project_id, editable_by })).json()).id;
  const kbId = await base("Release playbook", projectId);
  const foreignKbId = await base("Foreign base", otherProjectId);
  const globalKbId = await base("Global base", null);
  const readOnlyKbId = await base("Read only", projectId, ["cli"]);
  const taskId = (
    await (
      await req(app, "POST", "/tasks", { title: "Review rollback", project_id: projectId })
    ).json()
  ).id;
  const foreignTaskId = (
    await (
      await req(app, "POST", "/tasks", { title: "Other release", project_id: otherProjectId })
    ).json()
  ).id;
  const changeStatus = async (status: string) => {
    expect((await req(app, "PATCH", `/tasks/${taskId}`, { status })).status).toBe(200);
  };
  const path = (kb = kbId, project = projectId) =>
    `/kb/learning/lessons?project_id=${project}&kb_id=${kb}`;
  const lesson = {
    task_id: taskId,
    title: "Check rollback migrations",
    lesson: "Run rollbacksentinel against the previous schema before releasing.",
  };
  const capture = (route = path(), input = lesson, headers: Record<string, string> = {}) =>
    req(app, "POST", route, input, headers);

  expect((await capture(path(), lesson, { Authorization: "Bearer incorrect" })).status).toBe(401);
  expect((await capture(path(foreignKbId))).status).toBe(403);
  expect((await capture(path(globalKbId))).status).toBe(403);
  expect((await capture(path(readOnlyKbId))).status).toBe(403);
  expect((await capture(path(), { ...lesson, task_id: foreignTaskId })).status).toBe(404);
  expect((await capture(path(), lesson, { "X-Orc-Project-Id": otherProjectId })).status).toBe(403);
  expect((await capture(path(), { ...lesson, lesson: "contains test-secret" })).status).toBe(400);
  await changeStatus("done");
  expect((await capture()).status).toBe(400);
  await changeStatus("review");
  expect((await capture()).status).toBe(400);
  await changeStatus("done");

  const syntheticEmbeddingKey = "fixtureEmbeddingCredentialOnly";
  updateGlobalConfig((config) => {
    config.knowledge = {
      embedding: { provider: "none", api_key: encryptSecret(syntheticEmbeddingKey) },
    };
  });
  expect((await capture(path(), { ...lesson, lesson: syntheticEmbeddingKey })).status).toBe(400);
  expect((await capture(path(), { ...lesson, title: syntheticEmbeddingKey })).status).toBe(400);

  const concurrent = await Promise.all([capture(), capture()]);
  expect(concurrent.map((response) => response.status)).toEqual([200, 200]);
  const results = await Promise.all(concurrent.map((response) => response.json()));
  const docId = results[0].document_id;
  expect(results.filter((result) => result.created)).toHaveLength(1);
  expect(results.every((result) => result.document_id === docId && result.revision === 1)).toBe(
    true,
  );
  expect((await capture(path(), { ...lesson, title: "A different lesson" })).status).toBe(409);

  const doc = await (await req(app, "GET", `/kb/documents/${docId}`)).json();
  expect(doc.content).toContain(`[Source task](/tasks/${taskId}?project=${projectId})`);
  expect(doc.content).toContain("Review record");
  expect(
    (
      await req(app, "PATCH", `/kb/documents/${docId}`, {
        expected_revision: 1,
        path: "release/rollback.md",
      })
    ).status,
  ).toBe(200);
  await (await getKnowledgeService()).jobs.idle();
  await closeKnowledgeService();
  closeDb();
  resetConfig();
  app = createApp();

  expect(await (await capture()).json()).toEqual({
    document_id: docId,
    kb_id: kbId,
    revision: 1,
    created: false,
  });
  const result = await (
    await req(app, "POST", `/kb/evidence?project_id=${projectId}`, {
      query: "rollbacksentinel",
      scope: "project",
      mode: "lexical",
    })
  ).json();
  const matching = result.items.find((item: { document_id: string }) => item.document_id === docId);
  expect(matching?.citation).toMatch(new RegExp(`^kb:${docId}@2#\\d+$`));
  expect(matching?.text).toContain("rollbacksentinel");
  const cited = await (
    await req(app, "GET", `/kb/citations/${encodeURIComponent(matching.citation)}`)
  ).json();
  expect(cited.content).toContain("rollbacksentinel");
  const other = await (
    await req(app, "POST", `/kb/evidence?project_id=${otherProjectId}`, {
      query: "rollbacksentinel",
      scope: "project",
      mode: "lexical",
      kb_ids: [kbId],
    })
  ).json();
  expect(other.items).toEqual([]);

  await changeStatus("review");
  expect((await capture()).status).toBe(400);

  await changeStatus("done");
  getSqlite().run(
    `UPDATE audit_log SET created_at = 0 WHERE action = 'task.status_changed'
     AND EXISTS (SELECT 1 FROM json_each(subject_ids) WHERE value = ?)`,
    [taskId],
  );
  const expired = await capture();
  expect(expired.status).toBe(400);
  expect((await expired.json()).error).toContain("review record is missing or expired");
});
