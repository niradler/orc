import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { resetConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import type { BrainAnswer, BrainStatus } from "@orc/core/kb";
import { createPackage } from "@orc/core/package-service";
import { closeDb } from "@orc/db/client";
import { closeKnowledgeService, getKnowledgeService } from "@orc/knowledge";
import { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
let project: string, other: string;
const original = {
  ORC_PACKAGES_DIR: process.env.ORC_PACKAGES_DIR,
  ORC_DB_PATH: process.env.ORC_DB_PATH,
};
async function restart() {
  await closeKnowledgeService();
  closeDb();
  resetConfig();
  app = createApp();
}
beforeEach(async () => {
  setupTestApp();
  process.env.ORC_DB_PATH = join(orcHome(), "brain.db");
  process.env.ORC_PACKAGES_DIR = join(orcHome(), "packages");
  await restart();
  project = (await (await req(app, "POST", "/projects", { name: "product" })).json()).id;
  other = (await (await req(app, "POST", "/projects", { name: "unrelated" })).json()).id;
});
afterEach(async () => {
  await closeKnowledgeService();
  teardownTestApp();
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const route = (suffix = "", id = project) => `/brain${suffix}?project_id=${id}`;
const configure = (mode = "autonomous", kb_id: string | null = null) =>
  req(app, "PUT", route(), { mode, kb_id });
const run = async () => (await req(app, "POST", route("/run"))).json<BrainStatus>();
const status = async () => (await req(app, "GET", route())).json<BrainStatus>();
const ask = async (query: string, id = project, session?: string) =>
  (
    await req(
      app,
      "POST",
      route("/ask", id),
      { query },
      session ? { "X-ORC-Session-Id": session, "X-ORC-Project-Id": id } : {},
    )
  ).json<BrainAnswer>();
const link = (task_id: string, citation: string, id = project) =>
  req(app, "POST", route("/link", id), { task_id, citation });
async function task(title: string, body = "", project_id = project) {
  return (await (await req(app, "POST", "/tasks", { title, body, project_id })).json())
    .id as string;
}
async function reviewed(title: string, body: string) {
  const id = await task(title, body);
  for (const status of ["review", "done"])
    expect((await req(app, "PATCH", `/tasks/${id}`, { status })).status).toBe(200);
  return id;
}

test("two persistent agents retrieve pinned evidence after restart, scoped to the requested project", async () => {
  createPackage("brain-test", "name: brain-test\nversion: 1.0.0\n", [
    {
      path: ".apm/agents/expert.agent.md",
      content: "---\nname: expert\ndescription: Review plans\n---\nReview.",
    },
  ]);
  const sessions: string[] = [];
  for (const id of ["reviewer", "architect"]) {
    const path = `/agent-instances/${id}`;
    expect(
      (await req(app, "PUT", path, { definition: { id, profile: "brain-test/expert" } })).status,
    ).toBe(200);
    const session = await (await req(app, "POST", `${path}/thread`)).json();
    expect(session.assistant.id).toBe(id);
    sessions.push(session.id);
  }
  expect(new Set(sessions).size).toBe(2);
  const cases = [
    [
      "Migration policy",
      "rollbackprobe",
      "Run rollbackprobe against the previous schema before releasing.",
      "How should schema changes be verified?",
    ],
    [
      "CDN policy",
      "cacheprobe",
      "Use cacheprobe to invalidate edge caches after changing assets.",
      "When do we purge cached assets?",
    ],
    [
      "Backups",
      "restoreprobe",
      "Verify database snapshots with restoreprobe every Monday.",
      "What checks protect database recovery?",
    ],
  ] as const;
  const ids: string[] = [];
  for (const [title, , lesson] of cases)
    ids.push(await reviewed(title, `privatecontext\nLesson: ${lesson}`));
  expect(await status()).toMatchObject({ mode: "none", items: [], pending: 0 });
  expect((await configure()).status).toBe(200);
  const start = performance.now();
  expect((await run()).items.map((i) => i.status)).toEqual(["published", "published", "published"]);
  await (await getKnowledgeService()).jobs.idle();
  expect((await ask("rollbackprobe")).items[0]?.task_id).toBe(ids[0]);
  const searchable = performance.now() - start;
  await restart();
  const times: number[] = [];
  for (const [i, [, marker, lesson, paraphrase]] of cases.entries()) {
    for (const [j, query] of [marker, paraphrase].entries()) {
      const t = performance.now();
      const result = await ask(query, project, sessions[j]);
      times.push(performance.now() - t);
      expect(result.items[0]).toMatchObject({ task_id: ids[i], text: lesson, revision: 1 });
      const citation = result.items[0]?.citation ?? "";
      const doc = await (
        await req(app, "GET", `/kb/citations/${encodeURIComponent(citation)}?project_id=${project}`)
      ).json();
      expect(doc.content).toContain(marker);
      expect(doc.content).not.toContain("privatecontext");
    }
  }
  for (const query of ["privatecontext", "unrelatedtelemetry", "What is the unrelated task for?"])
    expect(await ask(query)).toEqual({ insufficient: true, items: [] });
  console.info("Brain lexical fixture, 3 exact and 3 paraphrased top hits, 3 negative controls", {
    searchableMs: searchable,
    queryMs: times,
  });
  const target = await task("Prepare next release");
  const foreign = await task("Foreign", "", other);
  const citation = (await ask("rollbackprobe")).items[0]?.citation ?? "";
  expect(await ask("rollbackprobe", other)).toEqual({ insufficient: true, items: [] });
  expect((await link(foreign, citation, other)).status).toBe(403);
  expect((await link(foreign, citation)).status).toBe(404);
  expect((await link(target, citation.replace("@1", "@2"))).status).toBe(409);
  const reopen = (id = project, handle = citation) =>
    req(app, "GET", `${route("/citation", id)}&citation=${encodeURIComponent(handle)}`);
  expect((await reopen(other)).status).toBe(403);
  expect((await reopen(project, citation.replace("@1", "@2"))).status).toBe(409);
  expect((await reopen(project, citation.replace(/#\d+$/, "#987"))).status).toBe(404);
  expect(await (await reopen()).json()).toEqual((await ask("rollbackprobe")).items[0]);
  const first = await (await link(target, citation)).json();
  expect(first.created).toBe(true);
  expect(await (await link(target, citation)).json()).toEqual({ ...first, created: false });
  expect(
    (await req(app, "PATCH", `/tasks/${ids[0]}`, { body: "Lesson: New unreviewed policy" })).status,
  ).toBe(200);
  expect((await link(target, citation)).status).toBe(409);
  expect((await reopen()).status).toBe(409);
  expect((await ask("rollbackprobe")).insufficient).toBe(true);
  expect((await status()).items.find((i) => i.task_id === ids[0])?.status).toBe("stale");
  for (const status of ["review", "done"])
    expect((await req(app, "PATCH", `/tasks/${ids[0]}`, { status })).status).toBe(200);
  expect(
    (await run()).items
      .filter((i) => i.task_id === ids[0])
      .map((i) => i.status)
      .sort(),
  ).toEqual(["published", "stale"]);
  expect((await reopen()).status).toBe(409);
});

test("opt-in backlog is bounded, survives pause and restart, retries revoked access exactly once", async () => {
  for (let i = 0; i < 21; i++) await reviewed(`Lesson ${i}`, `Lesson: Verify snapshot ${i}`);
  expect((await status()).pending).toBe(0);
  const initial = await (await configure()).json<BrainStatus>();
  expect(initial.pending).toBe(21);
  const first = await run();
  expect(first.pending).toBe(1);
  expect(first.items.filter((i) => i.status === "published")).toHaveLength(20);
  await configure("none");
  await (await getKnowledgeService()).jobs.idle();
  await restart();
  const service = await getKnowledgeService();
  service.brain.maintain();
  expect((await req(app, "POST", route("/run"))).status).toBe(409);
  expect(await status()).toMatchObject({ mode: "none", pending: 1 });
  await configure("autonomous", initial.kb_id);
  const changeAccess = (editable_by: string[]) =>
    req(app, "PATCH", `/kb/bases/${initial.kb_id}`, { editable_by });
  expect((await changeAccess(["cli"])).status).toBe(200);
  service.brain.maintain();
  expect((await status()).items.filter((i) => i.status === "failed")).toHaveLength(1);
  expect((await changeAccess(["api", "ui"])).status).toBe(200);
  service.brain.maintain();
  const complete = await run();
  expect(complete.pending).toBe(0);
  expect(complete.items.filter((i) => i.status === "published")).toHaveLength(21);
  expect(new Set(complete.items.map((i) => i.document_id)).size).toBe(21);
});

test("skip secrets and ambiguous markers, quarantine conflicts, deduplicate and reject mutations", async () => {
  await reviewed("No marker", "do not ingest");
  const edited = await reviewed("Modified", "Lesson: Was reviewed.");
  await req(app, "PATCH", `/tasks/${edited}`, { body: "Lesson: Unreviewed update." });
  const secret = await reviewed("Sensitive", "Lesson: api_key=syntheticcredentialvalue");
  const ambiguous = await reviewed("Ambiguous", "Lesson: first\nLesson: second");
  const first = await reviewed("Runtime", "Lesson: Always use denoprobe.");
  const duplicate = await reviewed("Runtime copy", "Lesson: Always   use denoprobe.");
  const conflict = await reviewed("Runtime", "Lesson: Never use denoprobe.");
  await configure();
  const { items } = await run();
  expect(items).toHaveLength(6);
  expect(Object.fromEntries(items.map((i) => [i.task_id, i.status]))).toEqual({
    [edited]: "stale",
    [secret]: "skipped",
    [ambiguous]: "skipped",
    [first]: "review",
    [duplicate]: "duplicate",
    [conflict]: "review",
  });
  expect(JSON.stringify(items)).not.toContain("syntheticcredentialvalue");
  await (await getKnowledgeService()).jobs.idle();
  expect((await ask("denoprobe")).items).toEqual([]);
  const standard = await (
    await req(app, "POST", `/kb/evidence?project_id=${project}`, {
      query: "denoprobe",
      scope: "project",
      mode: "lexical",
    })
  ).json();
  expect(standard.items).toEqual([]);
});

test("operator-only explicit capture while paused, scoped read and changed document revision", async () => {
  const task_id = await reviewed("Reviewed release", "No automatic intake.");
  const body = {
    task_id,
    title: "Safe release",
    lesson: "Use release_probe (with flags) before deploy!",
  };
  const capture = (headers: Record<string, string> = {}, lesson = body.lesson) =>
    req(app, "POST", route("/lessons"), { ...body, lesson }, headers);
  expect((await capture({ Authorization: "Bearer wrong" })).status).toBe(401);
  for (const headers of [
    { "X-ORC-Session": "worker" },
    { "X-ORC-Session-Id": "worker" },
    { "X-ORC-Source": "mcp" },
    { "X-ORC-Project-Id": other },
  ] as Record<string, string>[]) {
    expect((await capture(headers)).status).toBe(403);
    expect(
      (await req(app, "PUT", route(), { mode: "autonomous", kb_id: null }, headers)).status,
    ).toBe(403);
  }
  expect((await capture({}, "test-secret")).status).toBe(400);
  expect((await capture({}, "MY_API_TOKEN=synthetic")).status).toBe(400);
  expect((await req(app, "POST", route("/lessons", other), body)).status).toBe(404);
  const saved = await (await capture()).json();
  expect(saved.created).toBe(true);
  expect(await (await capture()).json()).toEqual({ ...saved, created: false });
  const second = await reviewed("Second approval", "No marker.");
  for (const changes of [{ title: "Different title" }, { lesson: "Conflicting guidance." }]) {
    expect(
      (await req(app, "POST", route("/lessons"), { ...body, task_id: second, ...changes })).status,
    ).toBe(409);
  }
  expect((await configure("autonomous", saved.kb_id)).status).toBe(200);
  expect(
    (await req(app, "PUT", route("", other), { mode: "autonomous", kb_id: saved.kb_id })).status,
  ).toBe(403);
  expect((await run()).items).toHaveLength(1);
  await (await getKnowledgeService()).jobs.idle();
  const answer = (await ask("release_probe")).items[0];
  expect(answer?.text).toBe(body.lesson);
  expect(
    (
      await req(app, "PATCH", `/kb/documents/${saved.document_id}`, {
        expected_revision: 1,
        content: "Changed release_probe.",
      })
    ).status,
  ).toBe(200);
  await (await getKnowledgeService()).jobs.idle();
  expect((await ask("release_probe")).insufficient).toBe(true);
  expect((await link(task_id, answer?.citation ?? "")).status).toBe(409);
});
