import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrcConfigSchema } from "@orcai/core/config";
import { ConflictError, ForbiddenError, ValidationError } from "@orcai/core/errors";
import { KB_DIGEST_TEMPLATE, type KbCallContext, LEARNINGS_DESCRIPTION } from "@orcai/core/kb";
import { createTestDb, getSqlite } from "@orcai/db";
import { downgradeKbTrash, installKnowledgeBases, migrateStarterDigests } from "@orcai/db/kb";
import { KbDigestStore, kbDigestCommand } from "@orcai/db/kb-digest";
import type { KnowledgeConfig } from "../engine.js";
import { digestBackendWarning, KnowledgeService } from "../service.js";

const human: KbCallContext = { source: "ui", actor: { name: "nir" } };
const agent: KbCallContext = {
  source: "mcp",
  actor: { name: "codex", backend: "codex", session_id: "s1" },
};

let root: string;
let db: Database;
let svc: KnowledgeService;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "orc-kb-collab-"));
  db = getSqlite(createTestDb());
  const config: KnowledgeConfig = { ...OrcConfigSchema.parse({}).knowledge, root };
  svc = await KnowledgeService.open({
    db,
    config: () => config,
    root,
    embedder: null,
    defaultBackend: () => "claude",
  });
  svc.start();
});

afterEach(async () => {
  await svc.stop();
  svc.close();
  rmSync(root, { recursive: true, force: true });
});

const actions = () =>
  (
    db.query("SELECT action FROM audit_log WHERE entity_type = 'kb' ORDER BY rowid").all() as {
      action: string;
    }[]
  ).map((r) => r.action);

describe("knowledge base management over MCP", () => {
  test("agents manage KBs that allow mcp; deletes name the KB", () => {
    const kb = svc.createKb(agent, { name: "Notes", project_id: null });
    expect(svc.updateKb(agent, kb.id, { description: "d" }).description).toBe("d");
    expect(() => svc.updateKb(agent, kb.id, { parser: "basic" })).toThrow(ForbiddenError);
    expect(() => svc.deleteKb(agent, kb.id)).toThrow(ValidationError);
    expect(() => svc.deleteKb(agent, kb.id, { confirm: "notes" })).toThrow(ValidationError);
    svc.deleteKb(agent, kb.id, { confirm: "Notes" });
    expect(() => svc.getKb(kb.id)).toThrow("not found");
    expect(actions()).toEqual(["kb.created", "kb.updated", "kb.deleted"]);

    const locked = svc.createKb(human, { name: "Locked", project_id: null, editable_by: ["ui"] });
    expect(() => svc.updateKb(agent, locked.id, { editable_by: ["mcp"] })).toThrow(ForbiddenError);
    expect(() => svc.deleteKb(agent, locked.id, { confirm: "Locked" })).toThrow(ForbiddenError);
  });
});

describe("partial document edits", () => {
  test("edits a revision by text and lines, refuses stale revisions, keeps history", () => {
    const kb = svc.createKb(human, { name: "KB", project_id: null });
    const doc = svc.createDocument(agent, kb.id, {
      title: "Guide",
      content: "# Guide\n\nalpha\nbeta\ngamma\n",
    });
    expect(svc.readLines(agent, doc.id, 3, 4)).toMatchObject({
      text: "3| alpha\n4| beta",
      total_lines: 5,
      revision: 1,
    });
    const res = svc.editDocument(agent, doc.id, {
      expected_revision: 1,
      note: "fix",
      edits: [
        { old: "alpha", new: "ALPHA" },
        { start_line: 5, end_line: 5, new: "gamma\ndelta" },
      ],
    });
    expect(res.document.revision).toBe(2);
    expect(res.changed).toEqual([
      { start_line: 3, end_line: 3 },
      { start_line: 5, end_line: 6 },
    ]);
    expect(svc.getDocument(agent, doc.id).content).toBe("# Guide\n\nALPHA\nbeta\ngamma\ndelta\n");
    expect(svc.revisions(doc.id)[0]?.note).toBe("fix");
    expect(() =>
      svc.editDocument(agent, doc.id, {
        expected_revision: 1,
        note: "late",
        edits: [{ old: "beta", new: "B" }],
      }),
    ).toThrow(ConflictError);

    const restored = svc.restoreRevision(human, doc.id, 1, 2);
    expect(restored.revision).toBe(3);
    expect(svc.getDocument(human, doc.id).content).toBe("# Guide\n\nalpha\nbeta\ngamma\n");
    expect(actions().filter((a) => a.startsWith("kb.document"))).toEqual([
      "kb.document.created",
      "kb.document.updated",
      "kb.document.updated",
    ]);
  });
});

describe("comments", () => {
  test("anyone comments; closing follows editable_by; Trash hides document comments until restoration", () => {
    const kb = svc.createKb(human, { name: "KB", project_id: null, editable_by: ["ui"] });
    const doc = svc.createDocument(human, kb.id, { title: "Page", content: "x" });
    const onDoc = svc.addComment(agent, kb.id, { document_id: doc.id, body: "Page is wrong" });
    const onKb = svc.addComment(human, kb.id, { body: "Digest https://example.com" });
    expect(onDoc).toMatchObject({ author: "codex", source: "mcp", document_title: "Page" });
    expect(svc.listComments(kb.id, { status: "open" }).map((c) => c.id)).toEqual([
      onKb.id,
      onDoc.id,
    ]);
    expect(() => svc.closeComment(agent, onKb.id, { status: "resolved", reply: "ok" })).toThrow(
      ForbiddenError,
    );
    const done = svc.closeComment(human, onKb.id, { status: "dismissed", reply: "Out of scope" });
    expect(done).toMatchObject({ status: "dismissed", reply: "Out of scope", resolved_by: "nir" });
    expect(svc.commentCounts(kb.id)).toEqual({ open: 1, resolved: 0, dismissed: 1 });
    expect(svc.commentCounts(kb.id, doc.id)).toEqual({ open: 1, resolved: 0, dismissed: 0 });
    expect(() => svc.closeComment(human, onKb.id, { status: "resolved", reply: "x" })).toThrow(
      ConflictError,
    );
    expect(svc.reopenComment(human, onKb.id).status).toBe("open");

    svc.deleteDocument(human, doc.id);
    expect(() => svc.comment(onDoc.id)).toThrow();
    expect(svc.commentCounts(kb.id).open).toBe(1);
    expect(svc.listComments(kb.id).map((c) => c.id)).toEqual([onKb.id]);
    expect(() => downgradeKbTrash(db)).toThrow("Restore");
    svc.undeleteDocument(human, doc.id);
    expect(svc.comment(onDoc.id)).toEqual(onDoc);
    downgradeKbTrash(db);
    installKnowledgeBases(db);
    installKnowledgeBases(db);
    expect(svc.listTrash(human, kb.id)).toEqual([]);
    expect(svc.getDocument(human, doc.id).id).toBe(doc.id);
  });
});

describe("digests", () => {
  test("set creates a job; changes update it; delete removes both", () => {
    const synced: string[] = [];
    svc.jobHooks = { sync: (id) => synced.push(id), run: async () => "run-1" };
    const kb = svc.createKb(human, { name: "Learnings", project_id: null });
    const digest = svc.setDigest(human, kb.id, {});
    expect(digest).toMatchObject({
      instructions: KB_DIGEST_TEMPLATE,
      backend: "claude",
      schedule: { type: "cron", cron: "0 3 * * *" },
      enabled: false,
      open_comments: 0,
      last_run: null,
    });
    const job = db.query("SELECT * FROM jobs WHERE id = ?").get(digest.job_id) as {
      command: string;
      trigger_type: string;
    };
    expect(job.command).toBe(kbDigestCommand(kb.id));

    expect(() =>
      svc.setDigest(human, kb.id, { schedule: { type: "cron", cron: "not cron" } }),
    ).toThrow(ValidationError);
    const manual = svc.setDigest(agent, kb.id, {
      schedule: { type: "manual" },
      backend: "claude",
    });
    expect(manual).toMatchObject({ schedule: { type: "manual" }, backend: "claude" });
    expect(manual.job_id).toBe(digest.job_id);

    expect(() => svc.deleteDigest(agent, kb.id)).toThrow(ValidationError);
    svc.deleteDigest(agent, kb.id, { confirm: "Learnings" });
    expect(svc.getDigest(kb.id)).toBeNull();
    expect(db.query("SELECT 1 FROM jobs WHERE id = ?").get(digest.job_id)).toBeNull();
    expect(synced).toEqual([digest.job_id, digest.job_id, digest.job_id]);
    expect(actions().filter((a) => a.startsWith("kb.digest"))).toEqual([
      "kb.digest.set",
      "kb.digest.set",
      "kb.digest.deleted",
    ]);
  });

  test("an incapable backend is allowed and reported as a warning", () => {
    const kb = svc.createKb(human, { name: "Warned", project_id: null });
    // Choosing a backend that cannot enforce the whitelist is valid; the digest runs without it.
    expect(svc.setDigest(human, kb.id, { backend: "opencode" })).toMatchObject({
      backend: "opencode",
      enabled: false,
    });
    expect(digestBackendWarning("opencode")).toContain("runs without the whitelist");
    expect(digestBackendWarning("claude")).toBeNull();
  });

  test("a digest needs mcp in editable_by; runs need the daemon hooks", async () => {
    const locked = svc.createKb(human, { name: "L", project_id: null, editable_by: ["ui"] });
    expect(() => svc.setDigest(human, locked.id, {})).toThrow("allow mcp");
    const kb = svc.createKb(human, { name: "K", project_id: null });
    svc.setDigest(human, kb.id, {});
    await expect(svc.runDigest(human, kb.id)).rejects.toThrow("ORC daemon");
    svc.jobHooks = { sync: () => {}, run: async () => "run-9" };
    expect(await svc.runDigest(human, kb.id)).toEqual({ run_id: "run-9" });

    const jobId = svc.getDigest(kb.id)?.job_id;
    db.run(
      "INSERT INTO job_runs (id, job_id, status, trigger_by, started_at, stdout, created_at) VALUES ('r1', ?, 'success', 'ui', 100, 'applied: 2 docs', 100)",
      [jobId as string],
    );
    db.run("INSERT INTO sessions (id, agent, job_run_id) VALUES ('sess-r1', 'codex', 'r1')");
    expect(svc.digestRuns(kb.id)).toEqual([
      {
        run_id: "r1",
        status: "success",
        trigger_by: "ui",
        started_at: 100_000,
        ended_at: null,
        summary: "applied: 2 docs",
        error: null,
        session_id: "sess-r1",
      },
    ]);
  });

  test("should batch pending summaries and memory changes without consuming deferred inputs", () => {
    const kb = svc.createKb(human, { name: "Batch", project_id: null });
    const store = new KbDigestStore(db);
    expect(svc.setDigest(human, kb.id, {})).toMatchObject({ min_items: 1, max_age_minutes: 1440 });
    db.run(
      "INSERT INTO sessions(id, agent, summary, created_at) VALUES ('recent','codex','new',unixepoch())",
    );
    expect(store.hasNewInput(kb.id)).toBe(true);
    for (const input of [
      { min_items: 0 },
      { min_items: 31 },
      { max_age_minutes: 0 },
      { max_age_minutes: 10081 },
    ])
      expect(() => svc.setDigest(human, kb.id, input)).toThrow();
    svc.setDigest(human, kb.id, { min_items: 2, max_age_minutes: 60 });
    expect(svc.setDigest(human, kb.id, { enabled: false })).toMatchObject({
      min_items: 2,
      max_age_minutes: 60,
    });
    expect(store.hasNewInput(kb.id)).toBe(false);
    expect(store.claim(kb.id, 60, true)).toBeNull();
    expect(
      db.query("SELECT attempts FROM kb_digest_inputs WHERE source='session:recent'").get(),
    ).toBeNull();
    db.run(
      "INSERT INTO audit_log(id,created_at,action,entity_type) VALUES ('a',unixepoch(),'update','memory')",
    );
    expect(store.hasNewInput(kb.id)).toBe(true);
    svc.setDigest(human, kb.id, { min_items: 3 });
    expect(store.claim(kb.id, 60, true)).toBeNull();
    db.run("UPDATE audit_log SET created_at=unixepoch()-3600 WHERE id='a'");
    const claim = new KbDigestStore(db).claim(kb.id, 60, true);
    if (!claim) throw new Error("Expected the oldest pending item to trigger the batch");
    expect(claim.sessions.map((s) => s.id)).toEqual(["recent"]);
    expect(claim.activity.map((a) => a.id)).toEqual(["a"]);
    store.complete(claim.token, "no_change", "processed", "codex");
    expect(store.hasNewInput(kb.id)).toBe(false);
  });

  test("should bypass batching for manual runs and pending comments", () => {
    const kb = svc.createKb(human, { name: "Manual", project_id: null });
    svc.setDigest(human, kb.id, { min_items: 30 });
    const store = new KbDigestStore(db);
    db.run(
      "INSERT INTO sessions(id,agent,summary,created_at) VALUES ('manual','codex','new',unixepoch())",
    );
    expect(store.claim(kb.id, 60, true)).toBeNull();
    const manual = store.claim(kb.id, 60);
    if (!manual) throw new Error("Expected a manual claim");
    expect(manual.sessions).toHaveLength(1);
    store.complete(manual.token, "no_change", "read", "codex");
    svc.addComment(human, kb.id, { body: "Please check this" });
    expect(store.hasNewInput(kb.id)).toBe(true);
    const comment = store.claim(kb.id, 60, true);
    if (!comment) throw new Error("Expected a pending comment");
    store.complete(comment.token, "no_change", "read", "codex");
    expect(store.hasNewInput(kb.id)).toBe(false);
  });

  test("scheduled input receipts survive restart, preserve deferred work and cap attempts", () => {
    const kb = svc.createKb(human, { name: "Queue", project_id: null });
    svc.setDigest(human, kb.id, {});
    const store = new KbDigestStore(db);
    expect(store.claim(kb.id, 600, true)).toBeNull();
    for (let i = 0; i < 31; i++) svc.addComment(human, kb.id, { body: `Question ${i}` });
    const first = store.claim(kb.id, 600, true);
    if (!first) throw new Error("Missing batch");
    expect(first.comments.length).toBe(30);
    store.complete(first.token, "no_change", "open questions", "codex");
    for (let i = 0; i < 3; i++) {
      const retry = new KbDigestStore(db).claim(kb.id, 600, true);
      if (!retry) throw new Error("Missing deferred comment");
      expect(retry.comments.map((c) => c.body)).toEqual(["Question 30"]);
      store.fail(retry.token, "timeout");
    }
    expect(store.openCommentCount(kb.id)).toBe(31);
    expect(store.claim(kb.id, 600, true)).toBeNull();
    svc.addComment(human, kb.id, { body: "New evidence" });
    expect(store.claim(kb.id, 600, true)?.comments.map((c) => c.body)).toEqual(["New evidence"]);
  });

  test("claim, complete and fail move the watermark only on completion", () => {
    const kb = svc.createKb(human, { name: "K", project_id: null });
    svc.setDigest(human, kb.id, {});
    const hidden = svc.createDocument(human, kb.id, { title: "Hidden", content: "Old" });
    svc.addComment(human, kb.id, { document_id: hidden.id, body: "Private comment" });
    svc.deleteDocument(human, hidden.id);
    svc.addComment(human, kb.id, { body: "Add the deploy steps" });
    const store = new KbDigestStore(db);
    expect(store.hasNewInput(kb.id)).toBe(true);

    const first = store.claim(kb.id, 600);
    expect(first?.comments.map((c) => c.body)).toEqual(["Add the deploy steps"]);
    expect(store.claim(kb.id, 600)).toBeNull();
    store.fail(first?.token as string, "timed out");
    expect(svc.getDigest(kb.id)?.last_success_at).toBeNull();
    expect(svc.getDigest(kb.id)?.last_run?.status).toBe("failed");

    const second = store.claim(kb.id, 600);
    store.complete(second?.token as string, "applied", "added deploy doc", "codex");
    const after = svc.getDigest(kb.id);
    expect(after?.last_success_at).toBeGreaterThan(0);
    expect(after?.last_run).toMatchObject({
      status: "completed",
      note: "applied: added deploy doc",
    });
    expect(store.completed(second?.token as string)).toBe(true);
    expect(() => store.complete(second?.token as string, "applied", "again", "codex")).toThrow(
      ConflictError,
    );
  });

  test("next_run_at is the next cron start while the schedule is on", () => {
    const kb = svc.createKb(human, { name: "K", project_id: null });
    const before = Date.now();
    const daily = svc.setDigest(human, kb.id, { enabled: true });
    const next = new Date(daily.next_run_at as number);
    expect(next.getTime()).toBeGreaterThan(before);
    expect(next.getTime() - before).toBeLessThanOrEqual(86_400_000);
    expect([next.getHours(), next.getMinutes()]).toEqual([3, 0]);
    expect(svc.setDigest(human, kb.id, { enabled: false }).next_run_at).toBeNull();
    expect(svc.setDigest(human, kb.id, { schedule: { type: "manual" } }).next_run_at).toBeNull();
  });

  test("deleting the KB removes its digest job", () => {
    const kb = svc.createKb(human, { name: "K", project_id: null });
    const { job_id } = svc.setDigest(human, kb.id, {});
    svc.deleteKb(human, kb.id);
    expect(db.query("SELECT 1 FROM jobs WHERE id = ?").get(job_id)).toBeNull();
  });
});

describe("starter Learnings KBs", () => {
  test("only explicit opt-in creates a project KB and scheduled job", () => {
    db.exec("INSERT INTO projects(id,name) VALUES ('p1','one'),('p2','two')");
    svc.maintain();
    expect(svc.listKbs(human, "all")).toEqual([]);
    expect(db.query("SELECT * FROM kb_digests").all()).toEqual([]);
    const kb = svc.enableLearnings(human, "p1");
    expect(kb.name).toBe("one learnings");
    expect(svc.enableLearnings(human, "p1").id).toBe(kb.id);
    expect(svc.getDigest(kb.id)).toMatchObject({
      enabled: true,
      schedule: { type: "cron", cron: "0 3 * * *" },
    });
    expect(db.query("SELECT name,description FROM jobs WHERE project_id='p1'").all()).toEqual([
      { name: expect.stringContaining("one"), description: expect.stringContaining("one") },
    ]);
    svc.maintain();
    expect(svc.listKbs(human, "all")).toHaveLength(1);
  });

  test("migration pauses only unedited starter schedules and leaves user KBs alone", () => {
    for (const project of ["untouched", "edited", "owned", "toggled"]) {
      db.query("INSERT INTO projects(id,name) VALUES (?,?)").run(project, project);
      const ctx: KbCallContext =
        project === "owned" ? human : { source: "api", actor: { name: "orc" } };
      const kb = svc.createKb(ctx, {
        name: "Learnings",
        description: LEARNINGS_DESCRIPTION,
        project_id: project,
      });
      db.query("INSERT INTO kb_starters(scope_key,kb_id,created_at) VALUES (?,?,?)").run(
        project,
        kb.id,
        Date.now(),
      );
      const digest = svc.setDigest(ctx, kb.id, {});
      db.query(
        `UPDATE jobs SET enabled=1, name=?,description='Digest for knowledge base "Learnings"',updated_at=created_at+10,last_run_at=created_at+10 WHERE id=?`,
      ).run(`kb-digest:${kb.id}`, digest.job_id);
      if (project === "edited") svc.setDigest(human, kb.id, { instructions: "Keep this schedule" });
      if (project === "toggled")
        db.query("UPDATE jobs SET updated_at=created_at+20 WHERE id=?").run(digest.job_id);
      migrateStarterDigests(db);
      expect(svc.getKb(kb.id).name).toBe(
        project === "owned" ? "Learnings" : `${project} learnings`,
      );
      expect(svc.getDigest(kb.id)?.enabled).toBe(project !== "untouched");
    }
  });

  test("a starter KB gets its digest on a default backend that cannot enforce the whitelist", async () => {
    db.exec("INSERT INTO projects(id, name) VALUES ('p7', 'codex-default')");
    const config: KnowledgeConfig = { ...OrcConfigSchema.parse({}).knowledge, root };
    const codexSvc = await KnowledgeService.open({
      db,
      config: () => config,
      root,
      embedder: null,
      defaultBackend: () => "codex",
    });
    try {
      const created = codexSvc.enableLearnings(human, "p7");
      // Warning semantics: the starter digest exists on the default backend even when that
      // backend cannot enforce the whitelist; the settings and run output show the warning.
      expect(codexSvc.getDigest(created.id)).toMatchObject({
        backend: "codex",
        enabled: true,
        schedule: { type: "cron", cron: "0 3 * * *" },
      });
      expect(
        db.query("SELECT 1 FROM jobs WHERE command = ?").get(kbDigestCommand(created.id)),
      ).not.toBeNull();
      expect(actions()).toContain("kb.digest.set");
      expect(codexSvc.enableLearnings(human, "p7").id).toBe(created.id);
    } finally {
      codexSvc.close();
    }
  });
});
