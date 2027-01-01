import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { isProcessAlive } from "@orcai/core/daemon-runtime";
import { LEASES_TABLE_SQL } from "@orcai/db/channels";

const RESOURCE_PREFIX = "job-run:";
const CLEANUP_ALLOWANCE_MS = 10 * 60_000;
const PROCESS_STARTED_AT = Math.round(performance.timeOrigin);

type RunOwner = { host: string; pid: number; started_at: number; command_pid?: number };

/** Records which process is executing a run, so a later start can tell that it died. */
export function recordRunOwner(
  sqlite: Database,
  runId: string,
  timeoutMs: number,
  commandPid?: number,
): void {
  const owner: RunOwner = {
    host: hostname(),
    pid: process.pid,
    started_at: PROCESS_STARTED_AT,
    ...(commandPid ? { command_pid: commandPid } : {}),
  };
  sqlite.exec(LEASES_TABLE_SQL);
  sqlite
    .query(
      "INSERT INTO channel_leases(resource,owner,expires_at) VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at",
    )
    .run(
      `${RESOURCE_PREFIX}${runId}`,
      JSON.stringify(owner),
      Date.now() + timeoutMs + CLEANUP_ALLOWANCE_MS,
    );
}

export function clearRunOwner(sqlite: Database, runId: string): void {
  sqlite.exec(LEASES_TABLE_SQL);
  sqlite.query("DELETE FROM channel_leases WHERE resource=?").run(`${RESOURCE_PREFIX}${runId}`);
}

function isStillExecuting(owner: RunOwner, expiresAt: number): boolean {
  if (owner.host !== hostname()) return false;
  if (owner.pid === process.pid && owner.started_at === PROCESS_STARTED_AT) return true;
  if (Date.now() > expiresAt) return false;
  if (owner.pid !== process.pid && isProcessAlive(owner.pid)) return true;
  return owner.command_pid !== undefined && isProcessAlive(owner.command_pid);
}

/** Runs whose process died, leaving nothing that could still finish them. */
export function abandonedRunIds(sqlite: Database): string[] {
  sqlite.exec(LEASES_TABLE_SQL);
  return sqlite
    .query<{ resource: string; owner: string; expires_at: number }, [string, string]>(
      "SELECT resource,owner,expires_at FROM channel_leases WHERE resource>=? AND resource<?",
    )
    .all(RESOURCE_PREFIX, `${RESOURCE_PREFIX}~`)
    .filter((lease) => !isStillExecuting(JSON.parse(lease.owner), lease.expires_at))
    .map((lease) => lease.resource.slice(RESOURCE_PREFIX.length));
}
