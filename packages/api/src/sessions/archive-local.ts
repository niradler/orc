import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentForSessionBackend, CodingAgentIdSchema, codingAgent } from "@orc/core/coding-agents";
import { ValidationError } from "@orc/core/errors";
import { execHostFor, hostRuntime } from "@orc/core/exec-host";
import { storedProviderProfiles } from "@orc/core/provider-service";
import { ArchiveIdentitySchema } from "@orc/core/session-archive";
import { getSqlite } from "@orc/db/client";
import { ZodError } from "zod";
import { getSessionArchive } from "./archive.js";
import { LIVE_CHAT_ID } from "./common.js";
import { hasTranscriptReader } from "./transcript.js";
import {
  isDatabaseTranscript,
  loadTranscriptBytes,
  readTranscriptFile,
} from "./transcript-source.js";

type ScanResult = { indexed: number; failed: number; skipped: number; deferred: number };
let running = Promise.resolve();
const pending = new Map<string, Promise<ScanResult>>();
let stamps: { root: string; map: Map<string, string> } | undefined;

const archiveAgent = (backend: string) =>
  CodingAgentIdSchema.safeParse(agentForSessionBackend(backend)?.id ?? backend).data;

function enabledBackends() {
  return [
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
}

function loadStamps(root: string) {
  if (stamps?.root !== root) {
    let saved: Record<string, string> = {};
    try {
      saved = JSON.parse(readFileSync(join(root, "scan-stamps.json"), "utf8"));
    } catch {}
    stamps = { root, map: new Map(Object.entries(saved)) };
  }
  return stamps.map;
}

export function indexDiscoveredSessions(projectId?: string, maxBytes = Number.POSITIVE_INFINITY) {
  const key = `${projectId ?? ""}:${maxBytes}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const result = running
    .then(() => scan(projectId, maxBytes))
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

async function scan(projectId: string | undefined, maxBytes: number) {
  const db = getSqlite();
  const svc = await getSessionArchive();
  const result = { indexed: 0, failed: 0, skipped: 0, deferred: 0 };
  const backends = enabledBackends();
  const seen = loadStamps(svc.root);
  const stampCount = seen.size;
  let changed = false;
  let read = 0;
  for (let offset = 0; backends.length; offset += 100) {
    const rows = db
      .query<
        {
          id: string;
          name: string;
          backend: string;
          runtime_session_id: string;
          transcript_path: string;
          title: string | null;
          cwd: string | null;
          execution_host: string | null;
        },
        (string | number)[]
      >(
        `SELECT g.*, p.name FROM gateway_sessions g JOIN projects p ON p.id = g.project_id WHERE g.chat_id = ? AND g.backend IN (${backends.map(() => "?").join(",")}) AND g.transcript_path IS NOT NULL AND g.runtime_session_id IS NOT NULL ${projectId ? "AND g.project_id = ?" : ""} ORDER BY g.updated_at DESC, g.id LIMIT 100 OFFSET ?`,
      )
      .all(LIVE_CHAT_ID, ...backends, ...(projectId ? [projectId] : []), offset);
    if (!rows.length) break;
    for (const row of rows) {
      const agent = archiveAgent(row.backend);
      if (
        !agent ||
        !ArchiveIdentitySchema.shape.session_id.safeParse(row.runtime_session_id).success
      ) {
        result.skipped++;
        continue;
      }
      try {
        const runtime = hostRuntime(execHostFor(row.execution_host));
        const before = await runtime.stat(row.transcript_path);
        if (!before) {
          result.skipped++;
          continue;
        }
        const key = `${row.execution_host ?? "local"}:${row.transcript_path}#${row.runtime_session_id}`;
        const stamp = `${before.size}:${before.mtimeMs}`;
        if (seen.get(key) === stamp) {
          result.skipped++;
          continue;
        }
        const database = isDatabaseTranscript(row.backend);
        if (!database && before.size > 60 * 1024 * 1024) {
          result.skipped++;
          seen.set(key, stamp);
          changed = true;
          continue;
        }
        if (read >= maxBytes) {
          result.deferred++;
          continue;
        }
        const bytes = database
          ? await loadTranscriptBytes(
              runtime,
              row.backend,
              row.transcript_path,
              row.runtime_session_id,
            )
          : await readTranscriptFile(runtime, row.transcript_path, 60 * 1024 * 1024);
        read += bytes.length;
        const after = await runtime.stat(row.transcript_path);
        if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          result.skipped++;
          continue;
        }
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const status = await svc
          .ingest({
            project: row.name,
            source_id: `orc-host:${row.execution_host ?? "local"}`,
            agent,
            session_id: row.runtime_session_id,
            title:
              (row.title || row.runtime_session_id).trim().slice(0, 200) || row.runtime_session_id,
            metadata: { ...(row.cwd ? { cwd: row.cwd } : {}), subdirectory: "" },
            bundle: { version: 1, files: [{ path: "session.jsonl", content }] },
          })
          .catch((error) => {
            if (error instanceof ValidationError || error instanceof ZodError)
              return { outcome: "invalid" as const };
            throw error;
          });
        if (status.outcome === "conflict" || status.outcome === "invalid") result.failed++;
        else result.indexed++;
        seen.set(key, stamp);
        changed = true;
      } catch {
        result.failed++;
      }
    }
  }
  if (changed || seen.size !== stampCount)
    writeFileSync(join(svc.root, "scan-stamps.json"), JSON.stringify(Object.fromEntries(seen)), {
      mode: 0o600,
    });
  return result;
}

export function indexSessionsWhenEnabled() {
  void indexDiscoveredSessions(undefined, 256 * 1024 * 1024).catch(() => {});
}
