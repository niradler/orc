import type { Database } from "bun:sqlite";
import type { SessionDeliveryLink } from "@orcai/core/session-messages";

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

export function watchedTask(db: Database, id: string) {
  const goal = db
    .query<{ project_id: string; watch: string | null }, [string]>(
      `SELECT g.project_id,json_extract(g.spec,'$.watch_task') watch FROM standing_goals g
     JOIN tasks t ON t.id=g.task_id AND t.project_id=g.project_id WHERE g.task_id=?`,
    )
    .get(id);
  if (!goal?.watch) return;
  return goalLinks(goal.project_id, id, taskEvidence(db, goal.project_id, goal.watch))[1];
}
