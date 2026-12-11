import { createHash } from "node:crypto";
import { changes } from "@orc/core/changes";
import { configuredApiSecret, loadConfig } from "@orc/core/config";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orc/core/errors";
import { ulid } from "@orc/core/ids";
import {
  type BrainAnswer,
  type BrainCaptureResult,
  type BrainItem,
  type BrainLinkResult,
  type BrainSettings,
  type BrainStatus,
  type KbCallContext,
  type KbTaskLesson,
  KbTaskLessonSchema,
} from "@orc/core/kb";
import { redactRegisteredSecrets } from "@orc/core/secret-redactor";
import { AuditLog } from "@orc/db/audit";
import { reviewedSourceHash } from "@orc/db/task-audit";
import { citationOf, parseCitation } from "./search.js";
import type { KnowledgeService } from "./service.js";

type Entry = Omit<BrainItem, "title" | "kb_id"> & {
  project_id: string;
  kb_id: string;
  source_hash: string;
};
type Task = { title: string; body: string | null; status: string; required_review: number };
type Settings = BrainSettings & { last_run: number | null };
const batch = 20;
const discovery = `FROM audit_log a WHERE a.project_id=? AND a.action='task.status_changed'
 AND json_extract(a.snapshot,'$.lesson_hash') IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM brain_evidence e WHERE e.project_id=a.project_id AND e.review_id=a.id)`;

// FTS also indexes the Markdown provenance footer and falls back to OR. A
// query has to match content the reader can see, not just "Source task".
function terms(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}
const commonWords = new Set(
  terms(
    "a an the is are do does how can i we you it what why when who which where should in on to and or of that for with",
  ),
);

function hashFinding(lesson: string) {
  return createHash("sha256").update(lesson.trim().replace(/\s+/g, " ")).digest("hex");
}
function sensitive(value: string) {
  const config = loadConfig();
  const secrets = [
    configuredApiSecret(config.api.secret),
    config.knowledge.embedding.api_key,
  ].filter((s): s is string => !!s);
  return (
    redactRegisteredSecrets(value, secrets) !== value ||
    /-----BEGIN (?:\w+ )?PRIVATE KEY-----|\b(?:Bearer\s+\S+|(?:(?:[\w-]*[_-])?(?:password|api[_-]?key|(?:access[_-]?)?token|secret))\s*[:=]\s*\S+|https?:\/\/[^\s/:]+:[^\s@]+@|github_pat_\w{20,}|gh[pousr]_\w{20,}|sk-[\w-]{20,})/i.test(
      value,
    )
  );
}

export class Brain {
  constructor(private readonly service: KnowledgeService) {}
  private get db() {
    return this.service.db;
  }
  private settings(project: string): Settings {
    const row = this.db
      .query<Settings, [string]>(
        "SELECT mode,kb_id,last_run FROM brain_settings WHERE project_id=?",
      )
      .get(project);
    return row ?? { mode: "none", kb_id: null, last_run: null };
  }
  private task(project: string, id: string) {
    return this.db
      .query<Task, [string, string]>(
        "SELECT title,body,status,required_review FROM tasks WHERE project_id=? AND id=?",
      )
      .get(project, id);
  }
  private destination(ctx: KbCallContext, project: string, id: string | null) {
    if (!id) {
      // Never adopt a similarly named base: it may have a scheduled digest or agent editors.
      const names = new Set(this.service.listKbs(ctx, "project").map((k) => k.name.toLowerCase()));
      let name = "Brain";
      for (let n = 2; names.has(name.toLowerCase()); n++) name = `Brain (${n})`;
      id = this.service.createKb(ctx, {
        project_id: project,
        name,
        description: "Reviewed lessons for this project.",
        editable_by: ["ui", "api"],
      }).id;
    }
    const base = this.service.getKb(id);
    if (base.project_id !== project || !base.editable_by.includes(ctx.source))
      throw new ForbiddenError("Choose an editable destination in this project.");
    return base;
  }
  private stage(project: string, kbId: string) {
    this.db
      .query(`INSERT INTO brain_evidence(project_id,review_id,task_id,kb_id,source_hash,status,created_at)
 SELECT a.project_id,a.id,json_extract(a.subject_ids,'$[0]'),?,json_extract(a.snapshot,'$.lesson_hash'),'pending',a.created_at*1000
 ${discovery} ORDER BY a.created_at,a.rowid LIMIT 100`)
      .run(kbId, project);
  }
  configure(ctx: KbCallContext, project: string, input: BrainSettings) {
    this.db
      .transaction(() => {
        let destination = input.kb_id ?? this.settings(project).kb_id;
        if (input.mode === "autonomous") {
          const base = this.destination(ctx, project, destination);
          if (!base.editable_by.includes("api"))
            throw new ForbiddenError("Automatic learning requires API write access.");
          destination = base.id;
          this.stage(project, base.id);
        } else destination = this.settings(project).kb_id;
        this.db
          .query(`INSERT INTO brain_settings(project_id,mode,kb_id) VALUES (?,?,?)
 ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode,kb_id=excluded.kb_id`)
          .run(project, input.mode, destination);
        new AuditLog(this.db).record({
          action: "brain.configured",
          subject_ids: [project],
          project_id: project,
          snapshot: { mode: input.mode, kb_id: destination },
        });
      })
      .immediate();
    changes.publish("knowledge");
    return this.status(project);
  }

  capture(ctx: KbCallContext, project: string, input: KbTaskLesson): BrainCaptureResult {
    return this.db
      .transaction(() => {
        const kb = this.destination(ctx, project, this.settings(project).kb_id);
        const result = this.service.captureTaskLesson(ctx, kb.id, input);
        this.db
          .query(`INSERT INTO brain_settings(project_id,mode,kb_id) VALUES (?,'none',?)
          ON CONFLICT(project_id) DO UPDATE SET kb_id=excluded.kb_id`)
          .run(project, kb.id);
        return { kb_id: kb.id, ...result };
      })
      .immediate();
  }

  validate(input: KbTaskLesson) {
    if (sensitive(input.title) || sensitive(input.lesson))
      throw new ValidationError("Remove secrets before saving a task lesson");
  }

  record(project: string, kb: string, input: KbTaskLesson, review: string, document: string) {
    const task = this.task(project, input.task_id);
    if (!task) throw new NotFoundError("Task", input.task_id);
    this.db
      .query(`UPDATE brain_evidence SET status='duplicate',reason='This review has already been saved.'
      WHERE project_id=? AND review_id=? AND kb_id<>? AND status IN ('pending','failed')`)
      .run(project, review, kb);
    this.db
      .query(`INSERT INTO brain_evidence(project_id,review_id,task_id,kb_id,source_hash,finding_hash,document_id,revision,status,reason,created_at)
 VALUES(?,?,?,?,?,?,?,1,'published','Reviewed task lesson',?)
 ON CONFLICT(project_id,review_id,kb_id) DO UPDATE SET status='published',reason=excluded.reason,
 finding_hash=excluded.finding_hash,document_id=excluded.document_id,revision=1,source_hash=excluded.source_hash`)
      .run(
        project,
        review,
        input.task_id,
        kb,
        reviewedSourceHash(task),
        hashFinding(input.lesson),
        document,
        Date.now(),
      );
  }

  private current(entry: Entry, task: Task | null) {
    if (
      task?.status !== "done" ||
      !task.required_review ||
      reviewedSourceHash(task) !== entry.source_hash
    )
      return false;
    const review = new AuditLog(this.db).findLatest(entry.task_id, ["task.status_changed"]);
    if (review?.id !== entry.review_id || review.project_id !== entry.project_id) return false;
    if (entry.document_id) {
      const doc = this.db
        .query<
          { revision: number; title: string; content: string },
          [string, string, string]
        >(`SELECT d.revision,d.title,d.content FROM kb_documents d JOIN knowledge_bases k ON k.id=d.kb_id
 WHERE d.id=? AND d.kb_id=? AND k.project_id=? AND d.stale=0`)
        .get(entry.document_id, entry.kb_id, entry.project_id);
      if (
        !doc ||
        doc.revision !== entry.revision ||
        sensitive(doc.title) ||
        sensitive((doc.content ?? "").replace(/\\(.)/g, "$1"))
      )
        return false;
    }
    return true;
  }
  // Ordinary document search may show later edits under their new revision, but
  // should not promote conflicts or superseded task reviews as evidence.
  retrievable(documentId: string) {
    const entry = this.db
      .query<Entry, [string]>("SELECT * FROM brain_evidence WHERE document_id=?")
      .get(documentId);
    if (!entry) return true;
    return (
      entry.status === "published" &&
      this.current({ ...entry, document_id: null }, this.task(entry.project_id, entry.task_id))
    );
  }

  private source(id: string) {
    return this.db
      .query<Entry, [string]>(
        "SELECT * FROM brain_evidence WHERE document_id=? AND status='published'",
      )
      .get(id);
  }

  status(project: string): BrainStatus {
    const settings = this.settings(project);
    const queued =
      this.db
        .query<{ n: number }, [string]>(
          "SELECT count(*) n FROM brain_evidence WHERE project_id=? AND status IN ('pending','failed')",
        )
        .get(project)?.n ?? 0;
    const newInputs =
      settings.mode === "autonomous"
        ? (this.db.query<{ n: number }, [string]>(`SELECT count(*) n ${discovery}`).get(project)
            ?.n ?? 0)
        : 0;
    const rows = this.db
      .query<Entry, [string]>(
        "SELECT * FROM brain_evidence WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100",
      )
      .all(project);
    return {
      ...settings,
      pending: queued + newInputs,
      items: rows.map((row) => {
        const task = this.task(project, row.task_id);
        const title = task && !sensitive(task.title) ? task.title : "Task unavailable";
        const stale = row.status === "published" && !this.current(row, task);
        const { task_id, review_id, kb_id, document_id, revision } = row;
        return {
          title,
          task_id,
          review_id,
          kb_id,
          document_id,
          revision,
          status: stale ? "stale" : row.status,
          reason: stale ? "The source or saved revision changed. Review it again." : row.reason,
        };
      }),
    };
  }

  private disposition(entry: Entry, status: BrainItem["status"], reason: string) {
    this.db
      .query(
        "UPDATE brain_evidence SET status=?,reason=? WHERE project_id=? AND review_id=? AND kb_id=?",
      )
      .run(status, reason, entry.project_id, entry.review_id, entry.kb_id);
  }
  private duplicate(project: string, lesson: string) {
    return this.db
      .query<Entry, [string, string]>(
        "SELECT * FROM brain_evidence WHERE project_id=? AND finding_hash=? AND status='published'",
      )
      .all(project, hashFinding(lesson))
      .find((old) => this.current(old, this.task(project, old.task_id)));
  }

  private topicConflict(project: string, title: string) {
    return this.db
      .query<
        Entry,
        [string, string]
      >(`SELECT e.* FROM brain_evidence e JOIN kb_documents d ON d.id=e.document_id
      WHERE e.project_id=? AND e.status='published' AND d.title=? COLLATE NOCASE`)
      .all(project, title)
      .find((row) => this.current(row, this.task(project, row.task_id)));
  }

  // Called after checking for a retry of the same review, in the same transaction.
  checkNew(project: string, input: KbTaskLesson) {
    if (this.duplicate(project, input.lesson))
      throw new ConflictError("This lesson has already been published in this project.");
    if (this.topicConflict(project, input.title))
      throw new ConflictError(
        "A different lesson has this title. Compare the evidence before saving.",
      );
  }

  private publish(entry: Entry) {
    const project = entry.project_id;
    const settings = this.settings(project);
    if (settings.mode !== "autonomous" || !settings.kb_id) return;
    const task = this.task(project, entry.task_id);
    if (!task || !this.current(entry, task))
      return this.disposition(entry, "stale", "Review the changed or unavailable task again.");
    const lines = (task.body ?? "").split(/\r?\n/).filter((line) => /^Lesson:/i.test(line));
    const parsed = KbTaskLessonSchema.safeParse({
      task_id: entry.task_id,
      title: task.title,
      lesson: lines[0]?.slice(7),
    });
    if (!parsed.success || lines.length !== 1)
      return this.disposition(
        entry,
        "skipped",
        "Use one nonempty Lesson line, up to 2,000 characters, and a short task title.",
      );
    const input = parsed.data;
    if (sensitive(input.title) || sensitive(input.lesson))
      return this.disposition(
        entry,
        "skipped",
        "Possible credential. Remove it and review the task again.",
      );
    if (entry.kb_id !== settings.kb_id) {
      this.db
        .query("UPDATE brain_evidence SET kb_id=? WHERE project_id=? AND review_id=? AND kb_id=?")
        .run(settings.kb_id, project, entry.review_id, entry.kb_id);
      entry.kb_id = settings.kb_id;
    }
    const ctx: KbCallContext = { source: "api", project_id: project, actor: { name: "Brain" } };
    this.destination(ctx, project, settings.kb_id);
    if (this.duplicate(project, input.lesson))
      return this.disposition(entry, "duplicate", "This finding is already published.");
    const prior = this.topicConflict(project, input.title);
    // A fresh review of the same task supersedes the old source. Never silently
    // replace a human-authored document, or bypass an unresolved conflict.
    const reserved = this.db
      .query(`SELECT 1 FROM kb_documents d LEFT JOIN brain_evidence e ON e.document_id=d.id
        WHERE d.kb_id=? AND d.title=? COLLATE NOCASE AND
        (e.task_id IS NULL OR e.task_id<>? OR e.status='review') LIMIT 1`)
      .get(entry.kb_id, input.title, entry.task_id);
    if (prior || reserved) {
      if (prior)
        this.disposition(prior, "review", "Another task reports different evidence on this topic.");
      return this.disposition(
        entry,
        "review",
        "A document with this title already exists. Compare the evidence before editing.",
      );
    }
    this.service.captureTaskLesson(ctx, settings.kb_id, input);
  }

  run(project: string) {
    const settings = this.settings(project);
    if (settings.mode !== "autonomous" || !settings.kb_id)
      throw new ConflictError("Automatic learning is paused.");
    this.stage(project, settings.kb_id);
    const rows = this.db
      .query<
        Entry,
        [string, number]
      >(`SELECT * FROM brain_evidence WHERE project_id=? AND status IN ('pending','failed')
 ORDER BY status='failed',created_at,rowid LIMIT ?`)
      .all(project, batch);
    for (const row of rows) {
      // Each synchronous transaction rechecks the current policy and atomically
      // publishes the revision, index job and disposition. No model lease is needed.
      this.db
        .transaction(() => {
          const current = this.db
            .query<Entry, [string, string, string]>(
              "SELECT * FROM brain_evidence WHERE project_id=? AND review_id=? AND kb_id=? AND status IN ('pending','failed')",
            )
            .get(project, row.review_id, row.kb_id);
          if (!current) return;
          try {
            this.db.transaction(() => this.publish(current))();
          } catch {
            this.disposition(row, "failed", "Check destination access and retry.");
          }
        })
        .immediate();
    }
    this.db
      .query("UPDATE brain_settings SET last_run=? WHERE project_id=? AND mode='autonomous'")
      .run(Date.now(), project);
    if (rows.length) changes.publish("knowledge");
  }
  maintain() {
    const projects = this.db
      .query<
        { id: string },
        []
      >(`SELECT p.id FROM projects p JOIN brain_settings b ON b.project_id=p.id
 WHERE b.mode='autonomous' AND p.status='active' ORDER BY b.last_run,p.id LIMIT 10`)
      .all();
    for (const { id } of projects) this.run(id);
  }

  async ask(ctx: KbCallContext, project: string, query: string): Promise<BrainAnswer> {
    if (sensitive(query)) throw new ValidationError("Remove secrets before searching.");
    const keywords = new Set(terms(query).filter((t) => !commonWords.has(t)));
    if (!keywords.size) return { items: [], insufficient: true };
    const evidence = await this.service.evidence(ctx, {
      query,
      scope: "project",
      labels: ["task-lesson"],
      mode: "lexical",
      max_per_document: 1,
    });
    const items = evidence.items
      .flatMap((hit) => {
        const source = this.source(hit.document_id);
        if (
          !source ||
          source.project_id !== project ||
          source.revision !== hit.revision ||
          !this.current(source, this.task(project, source.task_id))
        )
          return [];
        const item = this.answerItem(source, hit.document_id, hit.revision, hit.citation);
        return terms(`${item.title} ${item.text}`).some((t) => keywords.has(t)) ? [item] : [];
      })
      .slice(0, 8);
    return { items, insufficient: !items.length };
  }

  private answerItem(
    source: Entry,
    document_id: string,
    revision: number,
    citation: string,
  ): BrainAnswer["items"][number] {
    const doc = this.db
      .query<{ content: string; title: string }, [string, number]>(
        "SELECT content,title FROM kb_documents WHERE id=? AND revision=?",
      )
      .get(document_id, revision);
    // Only revision 1 of our own authored lesson template can be current.
    const text = doc?.content
      ?.match(/^# [^\n]+\n\n([\s\S]+)\n\n\[Source task\]\(/)?.[1]
      ?.replace(/\\(.)/g, "$1");
    if (!doc || !text) throw new ConflictError("This lesson needs review.");
    return {
      task_id: source.task_id,
      kb_id: source.kb_id,
      document_id,
      revision,
      title: doc.title,
      text,
      citation,
    };
  }

  citation(ctx: KbCallContext, project: string, handle: string) {
    const citation = parseCitation(handle);
    if (!citation || citationOf(citation) !== handle || !Number.isSafeInteger(citation.ordinal))
      throw new ValidationError("Choose an exact Brain citation.");
    const source = this.source(citation.document_id);
    if (!source || source.project_id !== project)
      throw new ForbiddenError("Choose a lesson from this project.");
    if (
      citation.revision !== source.revision ||
      !this.current(source, this.task(project, source.task_id))
    )
      throw new ConflictError("This lesson is stale. Review its source first.");
    this.service.readCitation(ctx, citation.document_id, citation.revision, citation.ordinal);
    return this.answerItem(source, citation.document_id, citation.revision, handle);
  }

  link(ctx: KbCallContext, project: string, taskId: string, handle: string): BrainLinkResult {
    return this.db
      .transaction(() => {
        if (!this.task(project, taskId)) throw new NotFoundError("Task", taskId);
        const source = this.citation(ctx, project, handle);
        const content = `Brain evidence: ${handle} · Source task ${source.task_id}`;
        const prior = this.db
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM comments WHERE resource_type='task' AND resource_id=? AND content=? AND author='Brain'",
          )
          .get(taskId, content);
        if (prior) return { comment_id: prior.id, created: false };
        const id = ulid();
        this.db
          .query(
            "INSERT INTO comments (id,resource_type,resource_id,author,content) VALUES(?,'task',?,'Brain',?)",
          )
          .run(id, taskId, content);
        new AuditLog(this.db).record({
          action: "brain.linked",
          subject_ids: [taskId, source.task_id],
          result_ids: [id],
          project_id: project,
          note: handle,
        });
        changes.publish("tasks");
        return { comment_id: id, created: true };
      })
      .immediate();
  }
}
