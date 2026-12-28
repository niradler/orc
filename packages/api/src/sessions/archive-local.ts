import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  agentForSessionBackend,
  CodingAgentIdSchema,
  codingAgent,
} from "@orcai/core/coding-agents";
import { ConflictError, ValidationError } from "@orcai/core/errors";
import { execHostFor, hostRuntime } from "@orcai/core/exec-host";
import { storedProviderProfiles } from "@orcai/core/provider-service";
import { ArchiveIdentitySchema } from "@orcai/core/session-archive";
import { getSqlite } from "@orcai/db/client";
import { ZodError } from "zod";
import { getSessionArchive } from "./archive.js";
import { LIVE_CHAT_ID } from "./common.js";
import { hasTranscriptReader } from "./transcript.js";
import {
  isDatabaseTranscript,
  loadTranscriptBytes,
  readTranscriptFile,
} from "./transcript-source.js";

type ScanResult = {
  indexed: number;
  failed: number;
  skipped: number;
  settling: number;
  deferred: number;
};
type ScanLimits = { maxBytes?: number; settleMs?: number };
let running = Promise.resolve();
const pending = new Map<string, Promise<ScanResult>>();
let stamps: { root: string; map: Map<string, string> } | undefined;
let nextPass: ReturnType<typeof setTimeout> | undefined;
let nextPassAt = 0;
let nextSettleMs = 0;

const archiveAgent = (backend: string) =>
  CodingAgentIdSchema.safeParse(agentForSessionBackend(backend)?.id ?? backend).data;

export function indexDiscoveredSessions(projectId?: string, limits: ScanLimits = {}) {
  const key = `${projectId ?? ""}:${limits.maxBytes ?? ""}:${limits.settleMs ?? ""}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const result = running
    .then(() => scan(projectId, limits))
    .finally(() => {
      pending.delete(key);
    });
  pending.set(key, result);
  running = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function scan(
  projectId: string | undefined,
  { maxBytes = Number.POSITIVE_INFINITY, settleMs = 0 }: ScanLimits,
) {
  const db = getSqlite();
  const svc = await getSessionArchive();
  const result: ScanResult = { indexed: 0, failed: 0, skipped: 0, settling: 0, deferred: 0 };
  const backends = [
    ...new Set(
      storedProviderProfiles()
        .filter((profile) => profile.enabled)
        .flatMap((profile) => [
          profile.agent,
          ...(codingAgent(profile.agent)?.sessionBackends ?? []),
        ]),
    ),
  ].filter((backend) => {
    const agent = archiveAgent(backend);
    return !!agent && hasTranscriptReader(agent);
  });
  if (!backends.length) return result;
  if (stamps?.root !== svc.root) {
    let saved: Record<string, string> = {};
    try {
      saved = JSON.parse(readFileSync(join(svc.root, "scan-stamps.json"), "utf8"));
    } catch {}
    stamps = { root: svc.root, map: new Map(Object.entries(saved)) };
  }
  const seen = stamps.map;
  let changed = false;
  let read = 0;
  const rows = db
    .query<
      {
        name: string;
        backend: string;
        runtime_session_id: string;
        transcript_path: string;
        title: string | null;
        cwd: string | null;
        execution_host: string | null;
        last_activity_at: number | null;
      },
      string[]
    >(
      `SELECT g.backend, g.runtime_session_id, g.transcript_path, g.title, g.cwd, g.execution_host, g.last_activity_at, p.name FROM gateway_sessions g JOIN projects p ON p.id = g.project_id WHERE g.chat_id = ? AND g.backend IN (${backends.map(() => "?").join(",")}) AND g.transcript_path IS NOT NULL AND g.runtime_session_id IS NOT NULL ${projectId ? "AND g.project_id = ?" : ""} ORDER BY g.updated_at DESC, g.id`,
    )
    .all(LIVE_CHAT_ID, ...backends, ...(projectId ? [projectId] : []));
  const present = new Set<string>();
  for (const row of rows) {
    const agent = archiveAgent(row.backend);
    const database = isDatabaseTranscript(row.backend);
    if (
      !agent ||
      !ArchiveIdentitySchema.shape.session_id.safeParse(row.runtime_session_id).success ||
      (!database && !basename(row.transcript_path).includes(row.runtime_session_id))
    ) {
      result.skipped++;
      continue;
    }
    const key = `${row.execution_host ?? "local"}:${row.transcript_path}#${row.runtime_session_id}`;
    let stamp: string | undefined;
    let ingesting = false;
    try {
      const runtime = hostRuntime(execHostFor(row.execution_host));
      const before = database ? null : await runtime.stat(row.transcript_path);
      if (!database && !before) {
        result.skipped++;
        if (seen.delete(key)) changed = true;
        continue;
      }
      present.add(key);
      const activity = Math.min(
        Date.now(),
        before ? before.mtimeMs : (row.last_activity_at ?? 0) * 1000,
      );
      stamp = before
        ? `${before.size}:${before.mtimeMs}:${before.birthtimeMs}`
        : `activity:${row.last_activity_at}`;
      if (seen.get(key) === stamp) {
        result.skipped++;
        continue;
      }
      if (Date.now() - activity < settleMs) {
        result.settling++;
        continue;
      }
      if (read >= maxBytes) {
        result.deferred++;
        continue;
      }
      if (before && before.size > 60 * 1024 * 1024) {
        result.skipped++;
        seen.set(key, stamp);
        changed = true;
        continue;
      }
      let bytes = before
        ? await readTranscriptFile(runtime, row.transcript_path, 60 * 1024 * 1024)
        : await loadTranscriptBytes(
            runtime,
            row.backend,
            row.transcript_path,
            row.runtime_session_id,
          );
      read += bytes.length;
      if (before) {
        const after = await runtime.stat(row.transcript_path);
        if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          result.skipped++;
          continue;
        }
        const cut = bytes.lastIndexOf(10) + 1;
        if (agent !== "gemini" && cut < bytes.length)
          try {
            JSON.parse(new TextDecoder().decode(bytes.subarray(cut)));
          } catch {
            bytes = bytes.subarray(0, cut);
          }
      }
      if (!bytes.length) {
        result.skipped++;
        if (database) {
          seen.set(key, stamp);
          changed = true;
        }
        continue;
      }
      ingesting = true;
      const status = await svc.ingest({
        project: row.name,
        source_id: `orc-host:${row.execution_host ?? "local"}`,
        agent,
        session_id: row.runtime_session_id,
        title: (row.title || row.runtime_session_id).trim().slice(0, 200) || row.runtime_session_id,
        metadata: { ...(row.cwd ? { cwd: row.cwd } : {}), subdirectory: "" },
        bundle: {
          version: 1,
          files: [
            {
              path: "session.jsonl",
              content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            },
          ],
        },
      });
      if (status.outcome === "conflict") result.failed++;
      else result.indexed++;
      seen.set(key, stamp);
      changed = true;
    } catch (error) {
      result.failed++;
      if (
        stamp &&
        ingesting &&
        (error instanceof ValidationError ||
          error instanceof ZodError ||
          error instanceof ConflictError ||
          error instanceof TypeError)
      ) {
        seen.set(key, stamp);
        changed = true;
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!projectId)
    for (const key of seen.keys())
      if (!present.has(key)) {
        seen.delete(key);
        changed = true;
      }
  if (changed) {
    const file = join(svc.root, "scan-stamps.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(seen)), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
  return result;
}

export function scheduleSessionIndexing(delayMs = 2_000, settleMs = 120_000) {
  nextSettleMs = nextPass ? Math.min(nextSettleMs, settleMs) : settleMs;
  if (nextPass && nextPassAt <= Date.now() + delayMs) return;
  clearTimeout(nextPass);
  nextPassAt = Date.now() + delayMs;
  nextPass = setTimeout(() => {
    nextPass = undefined;
    const settleMs = nextSettleMs;
    void indexDiscoveredSessions(undefined, { maxBytes: 16 * 1024 * 1024, settleMs })
      .then((result) => {
        if (result.deferred) scheduleSessionIndexing(delayMs, settleMs);
        else if (result.settling) scheduleSessionIndexing(settleMs, settleMs);
      })
      .catch(() => {});
  }, delayMs);
  nextPass.unref();
}
