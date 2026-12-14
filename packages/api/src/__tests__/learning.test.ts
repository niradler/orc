import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  createBackend,
  registerBackend,
  type SessionOpts,
} from "@orc/agent-runtime";
import { flowTemplates } from "@orc/core/flow-templates";
import { getSqlite } from "@orc/db/client";
import { HumanRequestStore } from "@orc/db/human-requests";
import { MemoryStore } from "@orc/db/memories";
import { closeKnowledgeService, getKnowledgeService } from "@orc/knowledge";
import { executeJob } from "@orc/runner/executor";
import { drainFactory } from "@orc/runner/factory-dispatch";
import { setLessonWriter, viewRun } from "@orc/runner/factory-ledger";
import { bootstrapAssistant } from "../sessions/agent-definitions.js";
import { removeTempTree, req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
const original = createBackend("claude");
const turns: string[] = [];
let sequence = 0;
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
        prompt.match(/comment:[a-z0-9]+@[a-z0-9]+/i)?.[0] ??
        prompt.match(/(?:comment|task):[a-z0-9]+@[a-z0-9]+/i)?.[0];
      const amendment = {
        title: "Packing",
        source,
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
async function fixture(mode: string, memory = false, effort = "economical", amend = false) {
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
  if (amend && memory)
    new MemoryStore(db).create({
      project_id,
      name: "packing",
      description: "Packing",
      content: "Print twice.",
    });
  if (amend)
    svc.addComment(ctx, kb.id, {
      body: "Print one label.",
      ...(doc ? { document_id: doc.id } : {}),
    });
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
  const start = turns.length;
  const run = (await fire()).flow_run_id;
  expect(run).toBeTruthy();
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
  return { kb, task, project_id, fire, receipt, answer, svc, job, doc };
}
test("approved exact lesson, duplicate delivery and invalidated source", async () => {
  const f = await fixture("approve");
  expect(f.receipt().decision).toBeNull();
  expect((await f.fire()).skipped).toBe("busy");
  await f.answer("approve");
  expect(f.receipt().decision).toBe("published");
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
test("automatic consent, fresh verification and stale project memory", async () => {
  const f = await fixture("automatic", true, "thorough");
  const store = new MemoryStore(getSqlite());
  expect(f.receipt().decision).toBe("published");
  expect(store.get(f.project_id, f.receipt().memory_name).content).toBe("Print one label.");
  getSqlite().query("UPDATE tasks SET title='changed' WHERE id=?").run(f.task.id);
  expect(store.context(f.project_id, 5)).toHaveLength(0);
  expect(() => store.get(f.project_id, f.receipt().memory_name)).toThrow();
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
