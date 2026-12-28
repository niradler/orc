import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orcai/agent-runtime";
import { flowTemplates } from "@orcai/core/flow-templates";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { GLOBAL_MEMORY, MemoryStore } from "@orcai/db/memories";
import { planMemoryExport } from "@orcai/db/memory-transfer";
import { sourceFingerprint } from "@orcai/db/task-audit";
import { closeKnowledgeService, getKnowledgeService } from "@orcai/knowledge";
import { executeJob } from "@orcai/runner/executor";
import { drainFactory } from "@orcai/runner/factory-dispatch";
import { setLessonWriter, viewRun } from "@orcai/runner/factory-ledger";
import { startFlowSupervisor } from "@orcai/runner/flow-supervisor";
import { bootstrapAssistant } from "../sessions/agent-definitions.js";
import { removeTempTree, req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
const original = createBackend("claude");
const turns: string[] = [];
let sequence = 0;
let unrelated = false;
function session(_opts: SessionOpts, native?: string) {
  const id = native ?? crypto.randomUUID();
  turns.push(id);
  let prompt = "";
  return {
    id,
    async send(value: string) {
      prompt = value;
    },
    respondPermission() {},
    async close() {},
    alive() {
      return true;
    },
    async *events(): AsyncGenerator<AgentEvent> {
      const outcome = prompt.includes('["ready","empty"]')
        ? "ready"
        : prompt.includes('["draft","skip"]')
          ? "draft"
          : "proposed";
      const source =
        prompt.match(/comment:[a-z0-9]+@[a-z0-9]+(?=: [a-z0-9]+: Print one label[.])/i)?.[0] ??
        prompt.match(/(?:comment|task):[a-z0-9]+@[a-z0-9]+/i)?.[0];
      const amendment = {
        title: "Packing",
        source: unrelated ? "task:unrelated@other" : source,
        passage: "Print one label.",
        before: prompt.includes("Print twice.") ? "Print twice." : "",
        replacement: "Print one label.",
        reason: "R17 verified the change",
      };
      yield {
        type: "text",
        data: JSON.stringify({
          outcome,
          summary: outcome === "proposed" ? JSON.stringify(amendment) : "Draft one label.",
        }),
      };
      yield { type: "result", data: { runtimeSessionId: id, usage: { input: 25, output: 9 } } };
    },
  };
}
const originalRoot = process.env.ORC_KNOWLEDGE_ROOT;
const root = mkdtempSync(join(tmpdir(), "orc-learning-"));
beforeAll(async () => {
  process.env.ORC_KNOWLEDGE_ROOT = root;
  app = setupTestApp();
  bootstrapAssistant();
  registerBackend("claude", () => ({
    ...original,
    async preflight() {
      return { ok: true };
    },
    async startSession(opts) {
      return session(opts);
    },
    async resumeSession(id, opts) {
      return session(opts, id);
    },
  }));
  const svc = await getKnowledgeService();
  setLessonWriter((project_id, kb, title, content, note, edit) =>
    edit
      ? svc.updateDocument(
          { source: "api", project_id, actor: {} },
          edit.id,
          { expected_revision: edit.revision, content },
          { note },
        )
      : svc.createDocument(
          { source: "api", project_id, actor: { name: "Reviewed lesson" } },
          kb,
          { title, content },
          note,
        ),
  );
});
afterAll(async () => {
  registerBackend("claude", () => original);
  await closeKnowledgeService();
  teardownTestApp();
  if (originalRoot === undefined) delete process.env.ORC_KNOWLEDGE_ROOT;
  else process.env.ORC_KNOWLEDGE_ROOT = originalRoot;
  await removeTempTree(root);
});
async function post(path: string, body: unknown, method = "POST") {
  const result = await req(app, method, path, body);
  if (!result.ok) throw new Error(`${path} ${await result.text()}`);
  return result.json();
}
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing fixture value");
  return value;
}
async function fixture(
  mode: string,
  memory = false,
  effort = "economical",
  amend = false,
  scenario = "",
) {
  const project_id = `l${++sequence}`;
  const db = getSqlite();
  db.query("INSERT INTO projects(id,name,scope) VALUES(?,?,?)").run(
    project_id,
    `Larch${sequence}`,
    required(process.env.ORC_HOME),
  );
  const svc = await getKnowledgeService();
  const kb = svc.createKb({ source: "ui", actor: {} }, { name: "Guide", project_id });
  const def = required(
    structuredClone(flowTemplates.find((t) => t.id === "template:wiki-curator")?.definition),
  );
  if (mode !== "suggest") {
    def.nodes.apply = { kind: "gate" };
    required(def.edges.find((e) => e.to === "proposal_ready")).to =
      mode === "approve" ? "approval" : "apply";
    def.edges.push({ from: "apply", to: "proposal_ready" });
    if (mode === "approve") {
      def.nodes.approval = { kind: "human", outcomes: ["approve", "reject", "one_off"] };
      def.edges.push(
        { from: "approval", to: "apply", when: { outcome: "approve" } },
        { from: "approval", to: "no_change", when: { outcome: "reject" } },
        { from: "approval", to: "no_change", when: { outcome: "one_off" } },
      );
    }
  }
  if (def.nodes.check) def.nodes.check.inputs = { resume_from: "synthesize" };
  const draft = await post("/factory/drafts", { project_id, definition: def });
  expect(draft.errors).toEqual([]);
  const flow = await post(`/factory/drafts/${draft.id}/save`, {});
  const ctx = { source: "ui" as const, actor: {}, project_id };
  const doc =
    amend && !memory
      ? svc.createDocument(ctx, kb.id, { title: "Packing", content: "Keep dry. Print twice." })
      : undefined;
  const job = await post("/jobs", {
    project_id,
    name: `Curator${sequence}`,
    trigger_type: "cron",
    enabled: true,
    cron_expr: "*/15 * * * *",
    action: {
      type: "flow",
      flow_id: flow.id,
      learning: {
        mode,
        effort,
        reuse_session: true,
        revision: flow.revision,
        on_completion: true,
        ...(mode === "suggest"
          ? {}
          : {
              target: memory
                ? { kind: "memory", name: amend ? "packing" : undefined }
                : { kind: "kb", kb_id: kb.id, document_id: doc?.id },
            }),
      },
    },
  });
  async function fire() {
    const id = await executeJob({ jobId: job.id, triggerBy: "cron" });
    const row = db
      .query<{ stdout: string }, [string]>("SELECT stdout FROM job_runs WHERE id=?")
      .get(id);
    return JSON.parse(required(row).stdout);
  }
  const task = await post("/tasks", {
    title: "Packing",
    project_id,
    body: mode === "automatic" ? "Lesson: Print one label." : "Print one label.",
    required_review: true,
    status: "doing",
  });
  expect((await fire()).skipped).toBe("empty");
  svc.addComment(ctx, kb.id, { body: "password=withheld-test-marker" });
  if (amend && memory)
    new MemoryStore(db).create({
      project_id,
      name: "packing",
      description: "Packing",
      content: "Print twice.",
    });
  const sourceDoc =
    scenario === "source"
      ? svc.createDocument(ctx, kb.id, { title: "Source", content: "Label rules." })
      : doc;
  if (amend)
    svc.addComment(ctx, kb.id, {
      body: "Print one label.",
      ...(sourceDoc ? { document_id: sourceDoc.id } : {}),
    });
  if (scenario === "pattern") {
    const next = await post("/tasks", {
      title: "Packing again",
      project_id,
      body: "Print one label.",
      required_review: true,
      status: "doing",
    });
    await post(`/tasks/${next.id}`, { status: "review", comment: "Checked again" }, "PATCH");
    await post(`/tasks/${next.id}`, { status: "done" }, "PATCH");
  }
  if (scenario === "two") svc.addComment(ctx, kb.id, { body: "Use a blue carton." });
  await post(`/tasks/${task.id}`, { status: "review", comment: "Checked scan" }, "PATCH");
  await post(`/tasks/${task.id}`, { status: "done" }, "PATCH");
  if (mode === "automatic") {
    expect((await fire()).skipped).toBe("awaiting authorization");
    const request = required(
      db
        .query<{ id: string; version: number }, []>(
          "SELECT id,version FROM human_requests ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    );
    new HumanRequestStore(db).respond(request.id, request.version, {
      kind: "question",
      answer: "authorize",
    });
  }
  if (scenario === "overlap")
    svc.createDocument(ctx, kb.id, { title: "Warehouse policy", content: "Print two labels." });
  const start = turns.length;
  async function completion() {
    const stop = startFlowSupervisor();
    try {
      for (let n = 0; n < 100; n++) {
        const found = db
          .query<{ stdout: string }, [string]>(
            "SELECT stdout FROM job_runs WHERE job_id=? AND trigger_by='completion' AND status='success'",
          )
          .get(job.id);
        if (found) return JSON.parse(found.stdout).flow_run_id;
        await Bun.sleep(15);
      }
      throw new Error("Completion was not delivered");
    } finally {
      stop();
    }
  }
  const run = scenario === "restart" ? await completion() : (await fire()).flow_run_id;
  expect(run).toBeTruthy();
  expect(
    db
      .query("SELECT 1 FROM learning_inputs WHERE project_id=? AND run_id='withheld'")
      .get(project_id),
  ).toBeTruthy();
  for (let i = 0; i < 80; i++) {
    await drainFactory();
    const latest = viewRun(run);
    if (latest.status !== "running" || latest.steps.some((s) => s.status === "waiting")) break;
    await Bun.sleep(10);
  }
  const final = viewRun(run);
  expect(final.reason).toBeNull();
  expect(turns.slice(start)).toHaveLength(3);
  expect(turns[start] === turns[start + 1]).toBe(effort === "economical");
  expect(turns[start + 2]).not.toBe(turns[start]);
  const receipt = () =>
    required(
      db
        .query<{ decision: string; document_id: string; memory_name: string }, [string]>(
          "SELECT * FROM learning_runs WHERE run_id=?",
        )
        .get(run),
    );
  const answer = (outcome: string) =>
    post(`/factory/runs/${run}/answer`, {
      step_id: final.steps.find((s) => s.node_id === "approval")?.id,
      outcome,
      summary: "Operator decision",
    });
  return { sourceDoc, kb, task, project_id, fire, receipt, answer, svc, job, doc, run, def };
}
test("suggestions compare independent reviewed tasks in one bounded batch", async () => {
  const f = await fixture("suggest", false, "thorough", false, "pattern");
  expect(
    getSqlite()
      .query("SELECT count(*) AS n FROM learning_inputs WHERE run_id=? AND source LIKE 'task:%'")
      .get(f.run),
  ).toEqual({ n: 2 });
  expect((await f.fire()).skipped).toBe("empty");
});
test("an economical run's token budget fits the bundled five-step learning flow", async () => {
  const f = await fixture("suggest");
  const row = required(
    getSqlite()
      .query<{ definition: string }, [string]>("SELECT definition FROM factory_runs WHERE id=?")
      .get(f.run),
  );
  expect(JSON.parse(row.definition).limits.max_tokens).toBe(60000);
});
test("approved exact lesson, duplicate delivery and invalidated source", async () => {
  const f = await fixture("approve");
  expect(f.receipt().decision).toBeNull();
  expect((await f.fire()).skipped).toBe("busy");
  await f.answer("approve");
  expect(f.receipt().decision).toBe("published");
  let transient = "";
  expect(() =>
    getSqlite().transaction(() => {
      transient = f.svc.createDocument({ source: "ui", actor: {} }, f.kb.id, {
        title: "Transient",
        content: "Uncommitted",
      }).id;
      throw new Error("Cancel publication");
    })(),
  ).toThrow("Cancel publication");
  expect(existsSync(join(root, "documents", f.kb.id, `${transient}.md`))).toBeFalse();
  const doc = f.receipt().document_id;
  const ctx = { source: "mcp" as const, actor: {}, project_id: f.project_id };
  expect(f.svc.getDocument(ctx, doc).content).toContain("Print one label.");
  expect(() => f.svc.getDocument({ ...ctx, project_id: "other" }, doc)).toThrow();
  expect((await f.fire()).skipped).toBe("empty");
  getSqlite().query("UPDATE tasks SET body='changed' WHERE id=?").run(f.task.id);
  expect(() => f.svc.getDocument(ctx, doc)).toThrow();
  expect(() => f.svc.readCitation(ctx, doc, 1, 0)).toThrow();
  expect(f.svc.listDocuments(f.kb.id).documents).toHaveLength(0);
});
test("human-approved amendments change the original document and memory only at the cited revision", async () => {
  const f = await fixture("approve", false, "thorough", true);
  await f.answer("approve");
  if (!f.doc) throw new Error("Expected original document");
  expect(f.receipt().document_id).toBe(f.doc.id);
  const updated = f.svc.getDocument({ source: "ui", actor: {} }, f.doc?.id);
  expect(updated.revision).toBe(2);
  expect(updated.content).toContain("Keep dry. Print one label.");
  expect(updated.content).toContain("Source: comment:");
  f.svc.updateDocument({ source: "ui", actor: {} }, f.doc.id, {
    expected_revision: 2,
    content: "Owner edit",
  });
  expect(f.svc.getDocument({ source: "ui", actor: {} }, f.doc.id).content).toBe("Owner edit");
  expect(
    f.svc.getDocument({ source: "mcp", project_id: f.project_id, actor: {} }, f.doc.id).content,
  ).toBe("Owner edit");
  const memory = await fixture("approve", true, "economical", true);
  await memory.answer("approve");
  const store = new MemoryStore(getSqlite());
  expect(store.get(memory.project_id, "packing").content).toBe("Print one label.");
  expect(store.history(memory.project_id, "packing")).toHaveLength(2);
  const stale = await fixture("approve", true, "economical", true);
  store.update(stale.project_id, "packing", { content: "Other change" });
  await stale.answer("approve");
  expect(stale.receipt().decision).toBe("review");
  expect(store.get(stale.project_id, "packing").content).toBe("Other change");
});
test("an unrelated verifier result cannot authorize a reviewed lesson", async () => {
  unrelated = true;
  try {
    const f = await fixture("automatic", true);
    expect(f.receipt().decision).toBe("review");
    expect(new MemoryStore(getSqlite()).list(f.project_id)).toHaveLength(0);
    const request = getSqlite()
      .query<{ id: string }, [string]>(
        "SELECT review_request AS id FROM learning_runs WHERE project_id=?",
      )
      .get(f.project_id);
    expect(new HumanRequestStore(getSqlite()).get(required(request).id).input.choices).toContain(
      "one_off",
    );
  } finally {
    unrelated = false;
  }
});
test("completion survives supervisor restart and failed batches retain per-flow attempts", async () => {
  const f = await fixture("suggest", false, "economical", false, "restart");
  const db = getSqlite();
  expect((await f.fire()).skipped).toBe("empty");
  const draft = await post("/factory/drafts", {
    project_id: f.project_id,
    definition: { ...f.def, name: "other-curator" },
  });
  const flow = await post(`/factory/drafts/${draft.id}/save`, {});
  expect(
    db
      .query("SELECT 1 FROM learning_inputs WHERE flow_id=? AND source=?")
      .get(flow.id, `task:${f.task.id}`),
  ).toBeNull();
  db.query("UPDATE factory_runs SET status='halted' WHERE id=?").run(f.run);
  expect((await f.fire()).skipped).toBe("deferred");
  db.query("UPDATE learning_runs SET created_at=0 WHERE run_id=?").run(f.run);
  const retry = (await f.fire()).flow_run_id;
  expect(retry).toBeTruthy();
  expect(
    db
      .query("SELECT attempts FROM learning_inputs WHERE run_id=? AND source=?")
      .get(retry, `task:${f.task.id}`),
  ).toEqual({ attempts: 2 });
  db.query("UPDATE factory_runs SET status='halted' WHERE id=?").run(retry);
  db.query("UPDATE learning_inputs SET attempts=3 WHERE run_id=?").run(retry);
  expect((await f.fire()).skipped).toBe("empty");
  const other = await post("/jobs", {
    project_id: f.project_id,
    name: "Independent check",
    trigger_type: "cron",
    enabled: true,
    cron_expr: "*/15 * * * *",
    action: {
      type: "flow",
      flow_id: flow.id,
      learning: { revision: flow.revision, on_completion: true },
    },
  });
  await executeJob({ jobId: other.id, triggerBy: "cron" });
  expect(
    db
      .query("SELECT attempts FROM learning_inputs WHERE flow_id=? AND source=?")
      .get(flow.id, `task:${f.task.id}`),
  ).toEqual({ attempts: 1 });
  for (let i = 0; i < 60; i++) {
    await drainFactory();
    if (!db.query("SELECT 1 FROM factory_runs WHERE flow_id=? AND status='running'").get(flow.id))
      break;
    await Bun.sleep(10);
  }
});
test("a different title with conflicting advice requires a recorded human decision", async () => {
  const f = await fixture("automatic", true, "economical", false, "overlap");
  expect(f.receipt().decision).toBe("review");
  const store = new HumanRequestStore(getSqlite());
  const request = store.get(
    required(
      getSqlite()
        .query<{ id: string }, [string]>(
          "SELECT review_request AS id FROM learning_runs WHERE project_id=?",
        )
        .get(f.project_id),
    ).id,
  );
  expect(request.input.prompt).toContain("overlap");
  expect(request.input.choices).not.toContain("revise");
  store.respond(request.id, request.version, { kind: "question", answer: "one_off" });
  const stop = startFlowSupervisor();
  try {
    for (let i = 0; i < 30 && f.receipt().decision === "review"; i++) await Bun.sleep(10);
    expect(f.receipt().decision).toBe("one_off");
  } finally {
    stop();
  }
  expect(new MemoryStore(getSqlite()).list(f.project_id)).toHaveLength(0);
});
test("automatic consent, fresh verification and stale project memory", async () => {
  const f = await fixture("automatic", true, "thorough");
  const store = new MemoryStore(getSqlite());
  expect(f.receipt().decision).toBe("published");
  expect(store.get(f.project_id, f.receipt().memory_name).content).toBe("Print one label.");
  getSqlite().query("UPDATE tasks SET title='changed' WHERE id=?").run(f.task.id);
  expect(store.context(f.project_id, 5)).toHaveLength(0);
  expect(() => store.get(f.project_id, f.receipt().memory_name)).toThrow();
  expect(planMemoryExport(getSqlite(), f.project_id, root).memories).toHaveLength(0);
  const writer = new MemoryStore(getSqlite(), { principal: { kind: "operator" } });
  writer.create({
    project_id: GLOBAL_MEMORY,
    name: f.receipt().memory_name,
    description: "Shared",
    content: "Default fact",
  });
  expect(store.readEffective([f.project_id], f.receipt().memory_name, "mcp").content).toBe(
    "Default fact",
  );
  store.update(
    f.project_id,
    f.receipt().memory_name,
    { content: "New owner fact" },
    { reason: "Verified by operator" },
  );
  expect(store.get(f.project_id, f.receipt().memory_name).content).toBe("New owner fact");
});
test("suggestion, rejection, one-off, disabled, stale and conflicting targets", async () => {
  const f = await fixture("suggest");
  expect(f.svc.listDocuments(f.kb.id).documents).toHaveLength(0);
  for (const outcome of ["reject", "one_off", "disabled", "stale", "feedback", "conflict"]) {
    const current = await fixture("approve");
    if (outcome === "disabled") await post(`/jobs/${current.job.id}`, { enabled: false }, "PATCH");
    if (outcome === "feedback")
      getSqlite()
        .query("UPDATE comments SET content='changed' WHERE resource_id=?")
        .run(current.task.id);
    if (outcome === "stale")
      getSqlite().query("UPDATE tasks SET body='changed' WHERE id=?").run(current.task.id);
    if (outcome === "conflict")
      current.svc.createDocument({ source: "api", actor: {} }, current.kb.id, {
        title: "Packing",
        content: "Human version",
      });
    const reject = outcome === "reject" || outcome === "one_off";
    await current.answer(reject ? outcome : "approve");
    expect(current.receipt().decision).toBe(reject ? outcome : "review");
    expect(current.receipt().document_id).toBeNull();
  }
});
test("one approved citation leaves unrelated comments available for the next scheduled run", async () => {
  const f = await fixture("approve", false, "thorough", true, "two");
  await f.answer("approve");
  expect(f.receipt().decision).toBe("published");
  const db = getSqlite();
  expect((await f.fire()).skipped).toBe("deferred");
  db.query("UPDATE learning_runs SET created_at=0 WHERE run_id=?").run(f.run);
  const next = (await f.fire()).flow_run_id;
  expect(next).toBeTruthy();
  expect(
    db
      .query(
        "SELECT c.body FROM learning_inputs i JOIN kb_comments c ON i.source='comment:'||c.id WHERE i.run_id=?",
      )
      .all(next),
  ).toEqual([{ body: "Use a blue carton." }]);
  for (let n = 0; n < 80; n++) {
    await drainFactory();
    const state = viewRun(next);
    if (state.status !== "running" || state.steps.some((step) => step.status === "waiting")) break;
    await Bun.sleep(10);
  }
});
test("a trashed source cannot support an approval or a published memory", async () => {
  const ctx = { source: "ui" as const, actor: {} };
  const f = await fixture("approve", true, "thorough", true, "source");
  const source = required(f.sourceDoc);
  f.svc.deleteDocument(ctx, source.id);
  await f.answer("approve");
  expect(f.receipt().decision).toBe("review");
  const store = new MemoryStore(getSqlite());
  expect(store.get(f.project_id, "packing").content).toBe("Print twice.");
  const g = await fixture("approve", true, "thorough", true, "source");
  await g.answer("approve");
  expect(g.receipt().decision).toBe("published");
  const doc = required(g.sourceDoc);
  g.svc.deleteDocument(ctx, doc.id);
  expect(() => store.get(g.project_id, "packing")).toThrow();
  g.svc.undeleteDocument(ctx, doc.id);
  expect(store.get(g.project_id, "packing").content).toBe("Print one label.");
});
test("published lessons keep their evidence boundary during a project move", async () => {
  const f = await fixture("approve");
  await f.answer("approve");
  const ctx = { source: "ui" as const, actor: {} };
  getSqlite().run("INSERT INTO projects(id,name) VALUES ('otherlesson','Other lesson')");
  const dest = f.svc.createKb(ctx, { name: "Other", project_id: "otherlesson" });
  const id = f.receipt().document_id;
  expect(() => f.svc.previewMove(ctx, f.kb.id, dest.id, [id])).toThrow("Reviewed lessons");
  expect(f.svc.getDocument(ctx, id).kb_id).toBe(f.kb.id);
});

test("a second publication retains the first citation until an independent owner edit", async () => {
  const f = await fixture("approve", false, "thorough", true, "source");
  await f.answer("approve");
  const id = required(f.doc).id;
  const ctx = { source: "ui" as const, actor: {} };
  const agent = { source: "mcp" as const, actor: {}, project_id: f.project_id };
  const prior = f.svc.getDocument(ctx, id);
  const db = getSqlite();
  f.svc.updateDocument(ctx, id, {
    expected_revision: 2,
    content: `${prior.content}\nSecond lesson.`,
  });

  const ref = required(
    db
      .query<{ id: string }, [string]>(
        "select review_id as id from learning_reviews where task_id=?",
      )
      .get(f.task.id),
  );
  const source = `task:${f.task.id}@${ref.id}`;
  db.query(
    "INSERT INTO learning_runs(run_id,project_id,job_id,policy,source_hash,proposal,decision,document_id,target_revision,created_at) SELECT ?,project_id,job_id,policy,?,?,'published',document_id,'3',created_at FROM learning_runs WHERE run_id=?",
  ).run(
    `second-${f.run}`,
    sourceFingerprint(db, f.project_id, source),
    JSON.stringify({ source }),
    f.run,
  );
  expect(f.svc.getDocument(agent, id).revision).toBe(3);
  f.svc.deleteDocument(ctx, required(f.sourceDoc).id);
  expect(() => f.svc.getDocument(agent, id)).toThrow();
  expect(() => f.svc.readCitation(agent, id, 2, 0)).toThrow();
});
test("revise reconsiders evidence with a fresh approval and respects the interval", async () => {
  const f = await fixture("approve");
  const db = getSqlite();
  f.svc.createDocument({ source: "ui", actor: {} }, f.kb.id, {
    title: "Packing",
    content: "Existing guidance",
  });
  await f.answer("approve");
  expect(f.receipt().decision).toBe("review");
  const store = new HumanRequestStore(db);
  const req = store.get(
    required(
      db
        .query<{ id: string }, [string]>(
          "SELECT review_request AS id FROM learning_runs WHERE run_id=?",
        )
        .get(f.run),
    ).id,
  );
  expect(req.input.choices).toContain("revise");
  store.respond(req.id, req.version, { kind: "question", answer: "revise" });
  const stop = startFlowSupervisor();
  try {
    for (let n = 0; n < 60 && f.receipt().decision === "review"; n++) await Bun.sleep(10);
  } finally {
    stop();
  }
  expect(f.receipt().decision).toBe("revise");
  expect((await f.fire()).skipped).toBe("deferred");
  db.query("UPDATE learning_runs SET created_at=0 WHERE run_id=?").run(f.run);
  const next = (await f.fire()).flow_run_id;
  expect(next).toBeTruthy();
  for (let i = 0; i < 80; i++) {
    await drainFactory();
    if (viewRun(next).steps.some((s) => s.status === "waiting")) break;
    await Bun.sleep(10);
  }
  expect(
    viewRun(next).steps.some((s) => s.status === "waiting" && s.node_id === "approval"),
  ).toBeTrue();
  expect(f.svc.listDocuments(f.kb.id).documents).toHaveLength(1);
});

test("session-bound Knowledge protects private projects and rechecks history and export", async () => {
  const owner = await post("/chat/assistant/thread", {});
  const ctx = { source: "ui" as const, actor: {} };
  const svc = await getKnowledgeService();
  const kb = svc.createKb(ctx, { name: "Private guide", project_id: owner.projectId });
  const page = svc.createDocument(ctx, kb.id, { title: "Owner fact", content: "Private draft." });
  const f = await fixture("approve");
  await f.answer("approve");
  const id = f.receipt().document_id;
  const sharedPage = svc.createDocument(ctx, f.kb.id, {
    title: "Team fact",
    content: "Private draft approval applies only to demo material.",
  });
  await svc.jobs.idle();
  for (const name of ["X-ORC-Session", "X-ORC-Session-Id"]) {
    const header = { [name]: "peer" };
    const list = await req(app, "GET", "/kb/bases?scope=all", undefined, header);
    expect(list.status).toBe(200);
    const owners = (await list.json()).knowledge_bases.map((b: { id: string }) => b.id);
    expect(owners).toContain(f.kb.id);
    expect(owners).not.toContain(kb.id);
    for (const type of ["search", "evidence"]) {
      const response = await req(
        app,
        "POST",
        `/kb/${type}`,
        { query: "Private draft", scope: "all", kb_ids: [kb.id, f.kb.id] },
        header,
      );
      expect(response.status).toBe(200);
      const result = await response.text();
      expect(result).toContain(sharedPage.id);
      expect(result).not.toContain(page.id);
    }
  }
  const visibleExport = svc.exportOkf(f.kb.id, {
    source: "mcp",
    project_id: f.project_id,
    actor: {},
  }).files;
  for (const name of ["X-ORC-Session", "X-ORC-Session-Id"]) {
    const header = { [name]: "peer" };
    for (const path of [
      `/kb/documents/${page.id}`,
      `/kb/documents/${page.id}/revisions/1`,
      `/kb/bases/${kb.id}/export/okf`,
      `/kb/bases/${kb.id}/documents`,
    ])
      expect((await req(app, "GET", path, undefined, header)).status, path).toBe(403);
    for (const type of ["search", "evidence"])
      expect(
        (
          await req(
            app,
            "POST",
            `/kb/${type}?project_id=${owner.projectId}`,
            { query: "Private" },
            header,
          )
        ).status,
      ).toBe(403);
    const scoped = { ...header, "X-ORC-Project-Id": f.project_id };
    expect(
      (await req(app, "GET", `/kb/documents/${id}/revisions/1`, undefined, scoped)).status,
    ).toBe(200);
  }
  expect(
    (
      await req(app, "GET", `/kb/documents/${id}`, undefined, {
        "X-Orc-Session": "one",
        "X-Orc-Session-Id": "two",
      })
    ).status,
  ).toBe(403);
  getSqlite().query("UPDATE tasks SET body='changed' WHERE id=?").run(f.task.id);
  for (const name of ["X-ORC-Session", "X-ORC-Session-Id"]) {
    const scoped = { [name]: "peer", "X-ORC-Project-Id": f.project_id };
    for (const path of [
      `/kb/documents/${id}`,
      `/kb/documents/${id}/revisions`,
      `/kb/documents/${id}/revisions/1`,
    ])
      expect((await req(app, "GET", path, undefined, scoped)).status, path).toBe(404);
    const listing = await req(app, "GET", `/kb/bases/${f.kb.id}/documents`, undefined, scoped);
    expect((await listing.json()).documents.map((d: { id: string }) => d.id)).toEqual([
      sharedPage.id,
    ]);
    const bundle = await req(app, "GET", `/kb/bases/${f.kb.id}/export/okf`, undefined, scoped);
    expect(bundle.status).toBe(200);
    expect(
      svc.exportOkf(f.kb.id, { source: "mcp", project_id: f.project_id, actor: {} }).files,
    ).toBeLessThan(visibleExport);
    expect(bundle.headers.get("X-Content-Type-Options")).toBe("nosniff");
  }
});
