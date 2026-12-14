import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { type AuditActor, AuditLog } from "./audit.js";

type TaskState = { status: string; project_id: string | null };
type Sync<T> = T extends PromiseLike<unknown> ? never : T;

export function reviewedSourceHash(task: { title: string; body: string | null }): string {
  return createHash("sha256")
    .update(JSON.stringify([task.title, task.body]))
    .digest("hex");
}

// Bind a deliberate lesson to the reviewed snapshot without retaining task text in audit.
function reviewedLesson(sqlite: Database, id: string) {
  const task = sqlite
    .query<{ title: string; body: string | null; required_review: number }, [string]>(
      "SELECT title, body, required_review FROM tasks WHERE id=?",
    )
    .get(id);
  return task?.required_review && /^Lesson:/im.test(task.body ?? "")
    ? { lesson_hash: reviewedSourceHash(task) }
    : {};
}

export function reviewedTask(sqlite: Database, project: string, id: string, review: string) {
  const task = sqlite
    .query<{ title: string; body: string | null }, [string, string]>(
      "SELECT title,body FROM tasks WHERE id=? AND project_id=? AND status='done' AND required_review=1",
    )
    .get(id, project);
  if (!task) return null;
  const event = new AuditLog(sqlite).findLatest(id, ["task.status_changed"]);
  if (event?.id !== review || event.project_id !== project) return null;
  const hash = reviewedSourceHash(task);
  const snapshot = event.snapshot as { lesson_hash?: string } | null;
  return snapshot?.lesson_hash === hash ? { ...task, hash } : null;
}

export function sourceFingerprint(db: Database, project: string, source: string) {
  const [ref, version] = source.split("@");
  const [kind, id] = ref?.split(":") ?? [];
  if (!id || !version) return null;
  let value: unknown;
  if (kind === "comment")
    value = db
      .query(
        "SELECT c.document_id,c.body,c.kb_id,c.author,c.created_at FROM kb_comments c JOIN knowledge_bases k ON k.id=c.kb_id WHERE c.id=? AND k.project_id=? AND c.status!='dismissed'",
      )
      .get(id, project);
  else if (kind === "feedback")
    value = db
      .query(
        "SELECT c.content,c.author,c.created_at,t.id,t.title,t.body FROM comments c JOIN tasks t ON t.id=c.resource_id WHERE c.id=? AND t.project_id=? AND t.status='done' AND c.resource_type='task'",
      )
      .get(id, project);
  else if (kind === "task") {
    if (new AuditLog(db).findLatest(id, ["task.status_changed"])?.id !== version) return null;
    value = db
      .query("SELECT title,body FROM tasks WHERE id=? AND project_id=? AND status='done'")
      .get(id, project);
  }
  return value ? createHash("sha256").update(JSON.stringify(value)).digest("hex") : null;
}

export function currentLesson(
  sqlite: Database,
  target:
    | {
        document: string;
        revision: number;
        project: string | null | undefined;
        projects?: readonly string[] | undefined;
        agent: boolean;
      }
    | { memory: string; project: string },
) {
  const row = sqlite
    .query<
      {
        project_id: string;
        task_id: string;
        review_id: string;
        source_hash: string;
        proposal: string;
        policy: string;
        target_revision: string;
      },
      string[]
    >(
      "SELECT project_id,task_id,review_id,source_hash,target_revision,proposal,policy FROM learning_runs WHERE decision='published' AND " +
        ("document" in target
          ? "document_id=? ORDER BY rowid DESC LIMIT 1"
          : "project_id=? AND memory_name=? ORDER BY rowid DESC LIMIT 1"),
    )
    .get(...("document" in target ? [target.document] : [target.project, target.memory]));
  if (!row) return true;
  if ("document" in target) {
    if (
      target.agent &&
      !(target.projects?.includes(row.project_id) ?? row.project_id === target.project)
    )
      return false;
    if (String(target.revision) !== row.target_revision) return false;
    if (
      !sqlite
        .query(
          "SELECT 1 FROM kb_documents d JOIN knowledge_bases k ON d.kb_id=k.id WHERE d.id=? AND k.project_id=? AND d.stale=0",
        )
        .get(target.document, row.project_id)
    )
      return false;
  } else {
    const change = sqlite
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM memory_changes WHERE project_id=? AND memory_name=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(target.project, target.memory);
    if (change?.id !== row.target_revision) return true;
  }
  if (JSON.parse(row.policy).learning.mode === "approve")
    return (
      sourceFingerprint(sqlite, row.project_id, JSON.parse(row.proposal).source) === row.source_hash
    );
  return reviewedTask(sqlite, row.project_id, row.task_id, row.review_id)?.hash === row.source_hash;
}

/** Audit only durable lifecycle changes, atomically with the explicit writer. */
export function withTaskAudit<T>(
  sqlite: Database,
  taskIds: readonly string[],
  mutate: () => Sync<T>,
  attribution: AuditActor = {},
): T {
  return sqlite
    .transaction(() => {
      const ids = [...new Set(taskIds)];
      const read = sqlite.query<TaskState, [string]>(
        "SELECT status,project_id FROM tasks WHERE id=?",
      );
      const before = ids.map((id) => read.get(id));
      const result = mutate();
      const audit = new AuditLog(sqlite);
      for (const [index, id] of ids.entries()) {
        const previous = before[index];
        const current = read.get(id);
        if (!current || previous?.status === current.status) continue;
        audit.record({
          action: previous ? "task.status_changed" : "task.created",
          subject_ids: [id],
          project_id: current.project_id,
          ...attribution,
          snapshot: previous
            ? {
                from: previous.status,
                status: current.status,
                ...(previous.status === "review" && current.status === "done"
                  ? reviewedLesson(sqlite, id)
                  : {}),
              }
            : { status: current.status },
        });
      }
      return result;
    })
    .immediate() as T;
}
