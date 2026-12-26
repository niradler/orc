import type { Database } from "bun:sqlite";
import { NotFoundError } from "@orcai/core/errors";
import type {
  AttachmentLink,
  AttachmentTarget,
  SessionDeliveryLink,
} from "@orcai/core/session-messages";
import { eq, or } from "drizzle-orm";
import { getSqlite, type OrcDb } from "./client.js";
import { task_links, tasks } from "./schema.js";
import type { AgentProjectAccess } from "./session-messages.js";

export function taskReferences(db: OrcDb, id: string, access?: AgentProjectAccess) {
  const task = db.select({ project: tasks.project_id }).from(tasks).where(eq(tasks.id, id)).get();
  if (!task) throw new NotFoundError("Task", id);
  access?.require(task.project);
  const rows = db
    .select()
    .from(task_links)
    .where(or(eq(task_links.from_task_id, id), eq(task_links.to_task_id, id)))
    .all();
  const links = access?.excludedProjectIds.length
    ? rows.filter((link) => {
        const other = link.from_task_id === id ? link.to_task_id : link.from_task_id;
        const target = db
          .select({ project: tasks.project_id })
          .from(tasks)
          .where(eq(tasks.id, other))
          .get();
        return target && access.allows(target.project);
      })
    : rows;
  const sqlite = getSqlite(db);
  const watched = watchedTask(sqlite, id);
  return {
    links,
    attachments: attachments(sqlite, { kind: "task", id }),
    ...(watched ? { watched_task: watched } : {}),
  };
}

export function taskEvidence(db: Database, project: string, id: string) {
  return db
    .query<{ id: string; status: string; progress: number }, [string, string]>(
      "SELECT id,status,progress FROM tasks WHERE id=? AND project_id=?",
    )
    .get(id, project);
}

export function goalLinks(
  project_id: string,
  id: string,
  source: { id: string } | null,
): SessionDeliveryLink[] {
  const links: SessionDeliveryLink[] = [{ kind: "task", project_id, id, label: "Goal" }];
  if (source && source.id !== id)
    links.push({ kind: "task", project_id, id: source.id, label: "Watched task" });
  return links;
}

function watchedTask(db: Database, id: string) {
  const goal = db
    .query<{ project_id: string; watch: string | null }, [string]>(
      `SELECT g.project_id,json_extract(g.spec,'$.watch_task') watch FROM standing_goals g
     JOIN tasks t ON t.id=g.task_id AND t.project_id=g.project_id WHERE g.task_id=?`,
    )
    .get(id);
  if (!goal?.watch) return;
  return goalLinks(goal.project_id, id, taskEvidence(db, goal.project_id, goal.watch))[1];
}

const availablePad =
  "p.archived_at IS NULL AND (p.expires_at IS NULL OR p.expires_at>unixepoch() OR p.pinned=1)";
const endpoints = `tasks t JOIN scratchpads p ON p.project_id=t.project_id
  JOIN projects project ON project.id=t.project_id AND project.status!='archived'`;

export function attachments(
  db: Database,
  from: { kind: "task" | "pad"; id: string },
): AttachmentLink[] {
  const fromTask = from.kind === "task";
  return db
    .query<AttachmentLink, [string]>(
      `SELECT ${fromTask ? "'pad' kind,p.id,p.title label" : "'task' kind,t.id,t.title label,t.project_id"}
    FROM ${endpoints} JOIN task_attachments a ON a.task_id=t.id AND a.target_kind='pad' AND a.target_id=p.id
    WHERE ${fromTask ? "a.task_id" : "a.target_id"}=? AND ${availablePad} ORDER BY label COLLATE NOCASE,2`,
    )
    .all(from.id);
}

export function changeAttachment(
  db: Database,
  taskId: string,
  target: AttachmentTarget,
  action: "add" | "remove",
  access?: AgentProjectAccess,
) {
  db.transaction(() => {
    const pair = db
      .query<{ project_id: string }, [string, string]>(
        `SELECT t.project_id FROM ${endpoints} WHERE t.id=? AND p.id=? AND ${availablePad}`,
      )
      .get(taskId, target.id);
    if (!pair || (access && !access.allows(pair.project_id)))
      throw new NotFoundError("Attachment", target.id);
    return db
      .query(
        action === "add"
          ? "INSERT INTO task_attachments(task_id,target_kind,target_id) VALUES(?,?,?) ON CONFLICT DO NOTHING"
          : "DELETE FROM task_attachments WHERE task_id=? AND target_kind=? AND target_id=?",
      )
      .run(taskId, target.kind, target.id);
  }).immediate();
}
