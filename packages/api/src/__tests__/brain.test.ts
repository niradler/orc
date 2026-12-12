import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { resetConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import type { BrainStatus } from "@orc/core/kb";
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
const route = (suffix = "", id = project) => `/kb/learning${suffix}?project_id=${id}`;
const configure = (mode = "autonomous", kb_id: string | null = null) =>
  req(app, "PUT", route(), { mode, kb_id });
const run = async () => (await req(app, "POST", route("/run"))).json<BrainStatus>();
const status = async () => (await req(app, "GET", route())).json<BrainStatus>();
async function knowledge(
  session: string,
  name: string,
  args: Record<string, unknown>,
  projectName = "product",
) {
  const raw = await app.request(`/mcp?mode=meta&session=${encodeURIComponent(session)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer test-secret",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "tool_invoke",
        arguments: { name, arguments: { project: projectName, ...args } },
      },
    }),
  });
  expect(raw.status).toBe(200);
  const text = await raw.text();
  const response = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  expect(response.error).toBeUndefined();
  return response.result as { isError?: boolean; content: { text: string }[] };
}
const evidence = async (session: string, query: string, projectName = "product") => {
  const result = await knowledge(
    session,
    "kb_evidence",
    { query, scope: "project", mode: "lexical" },
    projectName,
  );
  expect(result.isError).not.toBe(true);
  return result.content[0]?.text ?? "";
};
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
  const first = sessions[0] ?? "";
  expect(await evidence(first, "rollbackprobe")).toContain("rollbackprobe");
  const searchable = performance.now() - start;
  await restart();
  const times: number[] = [];
  let citation = "";
  for (const [i, [markerTitle, marker, lesson, paraphrase]] of cases.entries()) {
    for (const [j, query] of [marker, paraphrase].entries()) {
      const session = sessions[j] ?? "";
      const t = performance.now();
      const result = await evidence(session, query);
      times.push(performance.now() - t);
      const handle = result.match(/kb:[a-zA-Z0-9_-]+@1#\d+/)?.[0] ?? "";
      expect(handle).toBeTruthy();
      if (i === 0) citation = handle;
      const read = await knowledge(session, "kb_read", { citation: handle });
      expect(read.isError).not.toBe(true);
      const doc = read.content[0]?.text;
      expect(doc).toContain(markerTitle);
      expect(doc).toContain(lesson);
      expect(doc).toContain(`/tasks/${ids[i]}?project=${project}`);
      expect(doc).not.toContain("privatecontext");
    }
  }
  for (const query of ["privatecontext", "unrelatedtelemetry", "quasar calibration"])
    expect(await evidence(first, query)).not.toMatch(/kb:.*@/);
  console.info("Project knowledge MCP retrieval timings (ms)", { searchable, times });
  expect(await evidence(first, "rollbackprobe", "unrelated")).not.toContain(citation);
  const read = async (handle = citation, name = "product") =>
    knowledge(first, "kb_read", { citation: handle }, name);
  expect((await read(citation, "unrelated")).isError).toBe(true);
  expect((await read(citation.replace("@1", "@2"))).isError).toBe(true);
  expect((await read(citation.replace(/#\d+$/, "#987"))).isError).toBe(true);
  expect(
    (await req(app, "PATCH", `/tasks/${ids[0]}`, { body: "Lesson: New unreviewed policy" })).status,
  ).toBe(200);
  expect((await read()).isError).toBe(true);
  expect(await evidence(first, "rollbackprobe")).not.toContain(citation);
  expect((await status()).items.find((i) => i.task_id === ids[0])?.status).toBe("stale");
  for (const status of ["review", "done"])
    expect((await req(app, "PATCH", `/tasks/${ids[0]}`, { status })).status).toBe(200);
  expect(
    (await run()).items
      .filter((i) => i.task_id === ids[0])
      .map((i) => i.status)
      .sort(),
  ).toEqual(["published", "stale"]);
  expect((await read()).isError).toBe(true);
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
  const session = (await (await req(app, "POST", "/chat/assistant/thread")).json()).id;
  const result = await evidence(session, "release_probe");
  expect(result).toContain(body.lesson);
  const handle = result.match(/kb:[a-zA-Z0-9_-]+@1#\d+/)?.[0];
  expect(handle).toBeTruthy();
  expect(
    (
      await req(app, "PATCH", `/kb/documents/${saved.document_id}`, {
        expected_revision: 1,
        content: "Changed release_probe.",
      })
    ).status,
  ).toBe(200);
  await (await getKnowledgeService()).jobs.idle();
  expect((await knowledge(session, "kb_read", { citation: handle })).isError).toBe(true);
  expect(await evidence(session, "release_probe")).not.toContain(body.lesson);
});

test("manual lesson cannot reuse a review after the marked task was edited", async () => {
  const task_id = await reviewed("Migration", "Lesson: Original reviewed statement");
  await req(app, "PATCH", `/tasks/${task_id}`, { body: "Lesson: New unreviewed proposal" });
  expect(
    (
      await req(app, "POST", route("/lessons"), {
        task_id,
        title: "Migration",
        lesson: "New unreviewed proposal",
      })
    ).status,
  ).toBe(409);
});
test("private lessons reject peer HTTP reads and stale or unrelated metadata stays hidden", async () => {
  const owner = await (await req(app, "POST", "/chat/assistant/thread")).json();
  const task_id = await task(
    "Secret title",
    "Lesson: Use orchardplan to check builds.",
    owner.projectId,
  );
  for (const status of ["review", "done"])
    expect((await req(app, "PATCH", `/tasks/${task_id}`, { status })).status).toBe(200);
  const published = await req(app, "POST", route("/lessons", owner.projectId), {
    task_id,
    title: "Secret title",
    lesson: "Use orchardplan to check builds.",
  });
  expect(published.status).toBe(200);
  const { document_id: id } = await published.json();
  const doc = `/kb/documents/${id}?project_id=${owner.projectId}`;
  expect((await req(app, "GET", doc)).status).toBe(200);
  for (const headers of [
    { "X-ORC-Session": "peer" },
    { "X-ORC-Session-Id": "peer", "X-ORC-Source": "mcp" },
  ] as Record<string, string>[]) {
    for (const path of [
      route("", owner.projectId),
      doc,
      `/kb/citations/kb:${id}@1%230?project_id=${owner.projectId}`,
    ])
      expect((await req(app, "GET", path, undefined, headers)).status, path).toBe(403);
    for (const kind of ["search", "evidence"])
      expect(
        (
          await req(
            app,
            "POST",
            `/kb/${kind}?project_id=${owner.projectId}`,
            { query: "orchardplan" },
            headers,
          )
        ).status,
      ).toBe(403);
  }
  const shared = await reviewed("Release", "Lesson: Confirm the version with gateprobe");
  const item = await (
    await req(app, "POST", route("/lessons"), {
      task_id: shared,
      title: "Gate protocol",
      lesson: "Confirm the version with gateprobe",
    })
  ).json();
  const listing = (name: string) =>
    knowledge(owner.id, "kb_documents", { kb_id: item.kb_id }, name);
  const history = (name: string) =>
    knowledge(owner.id, "kb_document", { document_id: item.document_id, action: "history" }, name);
  expect((await listing("product")).content[0]?.text).toContain("Gate protocol");
  expect((await listing("unrelated")).content[0]?.text).not.toContain("Gate protocol");
  expect((await history("unrelated")).isError).toBe(true);
  await req(app, "PATCH", `/tasks/${shared}`, { body: "Updated." });
  expect((await listing("product")).content[0]?.text).not.toContain("Gate protocol");
  expect((await history("product")).isError).toBe(true);
});
