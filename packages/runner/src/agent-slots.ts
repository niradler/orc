import { loadConfig } from "@orcai/core/config";
import { getSqlite } from "@orcai/db/client";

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

export async function acquireAgentSlot<T>(timeoutMs: number, claim: () => T): Promise<T> {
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
      if (Date.now() - waiter.since >= timeoutMs)
        throw new Error(
          `No agent slot freed within ${Math.round(timeoutMs / 1000)}s; all ${max} held by: ${slotHolders()}`,
        );
      await Bun.sleep(1000);
    }
  } finally {
    waiters.splice(waiters.indexOf(waiter), 1);
  }
}
