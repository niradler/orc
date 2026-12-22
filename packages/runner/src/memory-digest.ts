import { memoryDigestPrompt, RoutineSchema } from "@orcai/core/job-actions";
import { getSqlite } from "@orcai/db/client";
import { MemoryStore } from "@orcai/db/memories";
import type { Job } from "@orcai/db/schema";

// Match the exact preset, including jobs seeded before this check existed.
// Editing a job's instructions must leave it free to run on its own schedule.
export function skipMemoryDigest(job: Job, now: number): boolean {
  const { action, project_id: project } = job;
  if (
    job.system_routine !== RoutineSchema.enum["memory-digest"] ||
    !project ||
    action?.type !== "agent"
  )
    return false;
  const days = Number(/\nstale_days: (\d+)$/.exec(action.prompt)?.[1]);
  if (!Number.isSafeInteger(days)) return false;
  const db = getSqlite();
  const owner = db
    .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
    .get(project);
  if (!owner || action.prompt !== memoryDigestPrompt(owner.name, days)) return false;

  // Use the start, not the end: changes during a run still need review.
  const last = db
    .query<{ started_at: number | null }, [string]>(
      "SELECT max(started_at) AS started_at FROM job_runs WHERE job_id=? AND status='success'",
    )
    .get(job.id)?.started_at;
  return !new MemoryStore(db).list(project).some((memory) => {
    if (last == null || memory.updated_at >= last) return true;
    if (memory.name === "user-profile" || memory.name === "agent-notes") return false;
    const staleAt = memory.activity_at + days * 86400;
    return staleAt >= last && staleAt < now;
  });
}
