import { loadConfig } from "@orcai/core/config";
import { getSqlite } from "@orcai/db/client";
import { KB_DIGEST_COMMAND_PREFIX } from "@orcai/db/kb-digest";
import { publishJobNotification } from "@orcai/db/notification-producers";

const waiters: { id: symbol; since: number }[] = [];

export function runningWorkerCount(projectId?: string | null): number {
  const sqlite = getSqlite();
  const catalog =
    sqlite
      .query<{ n: number }, [string | null]>(
        "SELECT count(*) AS n FROM factory_steps s JOIN factory_runs r ON s.run_id=r.id WHERE s.status='running' AND s.kind='agent' AND r.project_id=coalesce(?,r.project_id)",
      )
      .get(projectId ?? null)?.n ?? 0;
  if (projectId) {
    const row = sqlite
      .query(
        "SELECT COUNT(*) as count FROM gateway_sessions WHERE role IN ('worker','reviewer') AND status = 'running' AND project_id = ?",
      )
      .get(projectId) as { count: number } | null;
    return catalog + (row?.count ?? 0);
  }
  const row = sqlite
    .query(
      "SELECT COUNT(*) as count FROM gateway_sessions WHERE role IN ('worker','reviewer') AND status = 'running'",
    )
    .get() as { count: number } | null;
  return catalog + (row?.count ?? 0);
}

export function slotWaiterQueuedBefore(unixSecs: number): boolean {
  const oldest = waiters[0];
  return !!oldest && Math.floor(oldest.since / 1000) <= unixSecs;
}

function slotHolders(): string {
  const titles = getSqlite()
    .query<{ title: string | null; mode: string }, []>(
      "SELECT title,mode FROM gateway_sessions WHERE role IN ('worker','reviewer') AND status='running' ORDER BY created_at",
    )
    .all()
    .map((row) => row.title ?? row.mode);
  return titles.length ? titles.join("; ") : "factory steps";
}

export async function acquireAgentSlot<T>(claim: () => T, waitMs = 15 * 60_000): Promise<T> {
  const waiter = { id: Symbol(), since: Date.now() };
  waiters.push(waiter);
  try {
    for (;;) {
      const max = loadConfig().agent_loop.max_workers;
      if (waiters[0] === waiter) {
        const sqlite = getSqlite();
        const got = sqlite
          .transaction(() => (runningWorkerCount() < max ? { value: claim() } : null))
          .immediate();
        if (got) return got.value;
      }
      if (Date.now() - waiter.since >= waitMs)
        throw new Error(
          `No agent slot freed within ${Math.round(waitMs / 1000)}s; all ${max} held by: ${slotHolders()}`,
        );
      await Bun.sleep(1000);
    }
  } finally {
    waiters.splice(waiters.indexOf(waiter), 1);
  }
}

export function failQueuedAgentRuns(): void {
  const sqlite = getSqlite();
  const runs = sqlite
    .query<{ id: string }, [number, string, string]>(
      "SELECT r.id FROM job_runs r JOIN jobs j ON j.id=r.job_id WHERE r.status='pending' AND r.session_id IS NULL AND r.retry_at IS NULL AND r.created_at<? AND ((json_valid(j.action) AND json_extract(j.action,'$.type')='agent') OR substr(j.command,1,length(?))=?)",
    )
    .all(
      Math.floor(performance.timeOrigin / 1000),
      KB_DIGEST_COMMAND_PREFIX,
      KB_DIGEST_COMMAND_PREFIX,
    );
  for (const { id } of runs) {
    sqlite
      .query(
        "UPDATE job_runs SET status='failed',ended_at=unixepoch(),error_msg='ORC restarted while this run was queued for an agent slot; trigger it again' WHERE id=? AND status='pending'",
      )
      .run(id);
    publishJobNotification(sqlite, id);
  }
}
