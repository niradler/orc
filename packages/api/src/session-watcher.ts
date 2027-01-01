import { mkdirSync, type Stats, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { changes } from "@orcai/core/changes";
import { type ExecHost, execHostFor, hostRuntime, resolveExecHost } from "@orcai/core/exec-host";
import { userHome } from "@orcai/core/home";
import { ulid } from "@orcai/core/ids";
import { LIVE_REGISTRY_DIR } from "@orcai/core/live-session";
import { createLogger } from "@orcai/core/logger";
import { agentHomes } from "@orcai/core/provider-service";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { NotificationStore } from "@orcai/db/notifications";
import { gateway_sessions } from "@orcai/db/schema";
import { and, eq, isNull, ne, notInArray } from "drizzle-orm";
import { recordObservedNotification } from "./notifications.js";
import { watchRemotePaths } from "./realtime/host-watch.js";
import { watchProcessExit } from "./realtime/process-watch.js";
import { watchResourcePath } from "./realtime/sources.js";
import { scheduleSessionIndexing } from "./sessions/archive-local.js";
import { recordNativeOutcome } from "./sessions/child-results.js";
import { claudeAdapter, claudeRegistryDir } from "./sessions/claude.js";
import { codexAdapter } from "./sessions/codex.js";
import {
  invalidateProjectFolderCache,
  isAlive,
  LIVE_CHAT_ID,
  oneLine,
  projectIdFor,
  RECENT_WRITE_MS,
} from "./sessions/common.js";
import { cursorAdapter, cursorStateDbPath } from "./sessions/cursor.js";
import { cursorAgentAdapter } from "./sessions/cursor-agent.js";
import { geminiAdapter } from "./sessions/gemini.js";
import { lifecycleRecords, withLifecycle } from "./sessions/lifecycle.js";
import { mergeNativeStarter, type NativeStarter } from "./sessions/native-starter.js";
import { opencodeAdapter, opencodeDbPath } from "./sessions/opencode.js";
import { piAdapter, piSessionRoots } from "./sessions/pi.js";
import type {
  KnownSession,
  SessionAdapter,
  SessionRecord,
  SessionStatus,
  SessionWaiting,
} from "./sessions/types.js";
import { maintainUsageRetention, writeSessionUsage } from "./sessions/usage-events.js";
import type { ParsedUsage } from "./sessions/usage-parsers.js";

export { LIVE_CHAT_ID };

const logger = createLogger("api:session-sync");

/** Unmapped folders shell out to git; this caps concurrent probes during a reconcile. */
const MAPPING_CONCURRENCY = 8;
const CHANGE_DEBOUNCE_MS = 300;
const RECONCILE_MS = 5 * 60_000;
const WAL_POLL_MS = 2000;

const selectedHostAlias = (): string | null => {
  const host = resolveExecHost();
  return host.kind === "ssh" ? host.alias : null;
};

export type SyncResult = {
  backend: string;
  seen: number;
  ms: number;
  error?: string;
};

const defaultAdapters = (host: ExecHost = resolveExecHost()): SessionAdapter[] => {
  const runtime = hostRuntime(host);
  const localHomes = host.kind === "local";
  const claudeHomes = localHomes ? agentHomes("claude") : [];
  const codexHomes = localHomes ? agentHomes("codex") : [];
  return [
    claudeAdapter(
      localHomes
        ? {
            registry: claudeHomes.map((home) => join(home, "sessions")),
            projects: claudeHomes.map((home) => join(home, "projects")),
          }
        : {},
      runtime,
    ),
    codexAdapter(undefined, {
      runtime,
      ...(localHomes ? { dbPaths: codexHomes.map((home) => join(home, "state_5.sqlite")) } : {}),
    }),
    cursorAdapter({ runtime }),
    cursorAgentAdapter(undefined, runtime),
    geminiAdapter(undefined, runtime),
    opencodeAdapter(undefined, runtime),
    piAdapter(undefined, runtime),
  ].map((adapter) => withLifecycle(adapter, undefined, runtime));
};

let currentAdapters: SessionAdapter[] = defaultAdapters();
let liveRegistryDir: string | null = null;
const written = new Map<string, { id: string; fingerprint: string }>();
let chain: Promise<unknown> = Promise.resolve();
let tokenChain: Promise<unknown> = Promise.resolve();
let usageChain: Promise<unknown> = Promise.resolve();
let nextUsageMaintenance = 0;
let synchronized: (() => Promise<void>) | undefined;
let refreshWatchers: (() => void) | undefined;
const activity = new Map<string, number>();
const touched = new Set<string>();
type RunState = { waiting: boolean; waitingFor: SessionWaiting | null; background: boolean };
const runStates = new Map<string, Map<string, RunState>>();

const pendingKey = (backend: string, host: string | null) => JSON.stringify([backend, host]);

function sessionRunState(
  backend: string,
  host: string | null,
  nativeId: string | null,
): RunState | undefined {
  return nativeId ? runStates.get(pendingKey(backend, host))?.get(nativeId) : undefined;
}

export function sessionWaitingForHuman(
  backend: string,
  host: string | null,
  nativeId: string | null,
): boolean {
  return sessionRunState(backend, host, nativeId)?.waiting === true;
}

export function liveRunFields(backend: string, host: string | null, nativeId: string | null) {
  const state = sessionRunState(backend, host, nativeId);
  return {
    waiting_for_human: state?.waiting === true,
    waiting_for: state?.waitingFor ?? null,
    background_work: state?.background === true,
  };
}

function recordRunState(r: SessionRecord, previous: RunState | undefined): RunState | undefined {
  if (r.status === "stopped") return undefined;
  const waiting = r.pendingHuman ?? previous?.waiting ?? false;
  const state = {
    waiting,
    waitingFor: waiting ? (r.waitingFor ?? previous?.waitingFor ?? null) : null,
    background: r.background === true,
  };
  return state.waiting || state.background ? state : undefined;
}

const serialized = <T>(job: () => Promise<T>): Promise<T> => {
  const next = chain.then(job, job);
  chain = next.catch(() => {});
  return next;
};

const runProbes = new Map<string, number>();
const RUN_PROBE_INTERVAL_MS = 10_000;
const RUN_PROBE_TTL_MS = 60_000;

/**
 * A cached "running" claim can outlive its turn: a missed watch event, an ORC
 * restart, or a host that went quiet. Before a chat trusts the claim and shows
 * the session as working, re-check one that no recent native activity supports
 * against the adapter the watcher syncs with, and settle the row when stale.
 * Fresh claims and repeat reads stay on the cached row, so an active chat never
 * pays for a native listing on every refresh.
 */
export async function settleStaleRun<S extends string>(row: {
  id: string;
  backend: string;
  execution_host: string | null;
  runtime_session_id: string | null;
  status: S;
  last_activity_at: Date | null;
}): Promise<S | SessionStatus> {
  const nativeId = row.runtime_session_id;
  if (row.status !== "running" || !nativeId) {
    runProbes.delete(row.id);
    return row.status;
  }
  if (Date.now() - (row.last_activity_at?.getTime() ?? 0) < RECENT_WRITE_MS) return row.status;
  const now = Date.now();
  // Entries only matter inside the rate-limit window; sweep them so a long-lived
  // daemon never accumulates one per session it has ever probed.
  for (const [id, at] of runProbes) if (now - at > RUN_PROBE_TTL_MS) runProbes.delete(id);
  if (now - (runProbes.get(row.id) ?? 0) < RUN_PROBE_INTERVAL_MS) return row.status;
  runProbes.set(row.id, now);
  return serialized(async () => {
    const adapter = defaultAdapters(execHostFor(row.execution_host)).find(
      (entry) => entry.backend === row.backend,
    );
    if (!adapter) return row.status;
    let record: SessionRecord | undefined;
    try {
      record = (await adapter.list(new Map())).find((entry) => entry.externalId === nativeId);
    } catch (error) {
      // An unreadable native store cannot disprove the claim; keep it.
      logger.warn("Cannot verify the session run state", { error });
      return row.status;
    }
    // A listing can truncate or skip an unreadable file, so an absent record is
    // not proof the session ended; only a positive fresh status settles the row.
    // The watcher's own sync settles sessions the store no longer lists.
    if (!record || record.status === row.status) return row.status;
    const status = record.status;
    await getDb()
      .update(gateway_sessions)
      .set({ status, updated_at: new Date() })
      .where(eq(gateway_sessions.id, row.id));
    const pending = runStates.get(pendingKey(row.backend, row.execution_host));
    if (pending) {
      const after = recordRunState(record, pending.get(nativeId));
      if (after) pending.set(nativeId, after);
      else pending.delete(nativeId);
    }
    if (status !== "running") runProbes.delete(row.id);
    changes.publish("sessions");
    return status;
  });
}

const hostCondition = (alias: string | null) =>
  alias ? eq(gateway_sessions.execution_host, alias) : isNull(gateway_sessions.execution_host);

async function upsertRecord(r: SessionRecord, executionHost: string | null): Promise<string> {
  const db = getDb();
  const existing = await db.query.gateway_sessions.findFirst({
    where: and(
      eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
      eq(gateway_sessions.backend, r.backend),
      eq(gateway_sessions.runtime_session_id, r.externalId),
      hostCondition(executionHost),
    ),
  });
  const declaredProject = r.project
    ? getSqlite()
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM projects WHERE lower(name) = lower(?) ORDER BY name = ? DESC, id LIMIT 1",
        )
        .get(r.project, r.project)?.id
    : undefined;
  const cwdProject = () =>
    r.cwd !== undefined ? projectIdFor(r.cwd, hostRuntime(execHostFor(executionHost))) : undefined;
  const mappedProject = !existing?.project_id
    ? (declaredProject ?? (await cwdProject()))
    : declaredProject &&
        declaredProject !== existing.project_id &&
        existing.project_id === (await cwdProject())
      ? declaredProject
      : undefined;
  // The column keeps whole seconds; storing the truncated value avoids a rewrite on
  // every sync for an activity timestamp that only differs below a second.
  const lastActivityAt = new Date(Math.floor(r.lastActivityAt.getTime() / 1000) * 1000);
  // A provider launch is display evidence, never ORC control authority. Repair
  // legacy subagent classification only when discovery reports the relationship.
  const launches: NativeStarter[] = [
    { kind: "app", id: r.spawnedFromId ?? "" },
    { kind: "shell", id: r.shellStarterId ?? "" },
  ];
  const reported = launches.find(({ id }) => id && id !== r.externalId) ?? null;
  const starter = mergeNativeStarter(
    r.parentId ? null : (existing?.native_starter_id ?? null),
    reported,
  );
  const fields = {
    title: oneLine(r.title, 120),
    status: r.status,
    last_activity_at: lastActivityAt,
    updated_at: new Date(),
    ...(r.cwd !== undefined && { cwd: r.cwd }),
    ...(r.spawnedFromId !== undefined || r.parentId !== undefined || reported
      ? { native_starter_id: starter, parent_session_id: starter ? null : (r.parentId ?? null) }
      : {}),
    ...(r.summary !== undefined && { summary: r.summary }),
    ...(r.pid !== undefined && { pid: r.pid }),
    ...(r.transcriptPath !== undefined && {
      transcript_path: r.transcriptPath,
    }),
    ...(r.model !== undefined && { model: r.model }),
    ...(r.tokensUsed !== undefined && { tokens_used: r.tokensUsed }),
    ...(existing && mappedProject != null && mappedProject !== existing.project_id
      ? { project_id: mappedProject }
      : {}),
  };
  if (existing) {
    const changed = Object.entries(fields).some(([key, value]) => {
      if (key === "updated_at") return false;
      const previous = existing[key as keyof typeof existing];
      return previous instanceof Date && value instanceof Date
        ? previous.getTime() !== value.getTime()
        : previous !== value;
    });
    const wasWaiting = sessionWaitingForHuman(r.backend, executionHost, r.externalId);
    const reportOutcome = () =>
      recordNativeOutcome(
        { ...existing, ...fields },
        {
          previous: existing.status,
          status: r.status,
          waiting: r.pendingHuman === true && r.status !== "stopped",
          wasWaiting,
          waitingReason: r.waitingFor?.reason ?? null,
        },
      );
    // One transaction, so a crash cannot keep the new status and lose the parent's notice.
    if (changed)
      getSqlite()
        .transaction(() => {
          db.update(gateway_sessions).set(fields).where(eq(gateway_sessions.id, existing.id)).run();
          reportOutcome();
        })
        .immediate();
    else reportOutcome();
    if (changed) {
      // Only reflect the mapping after the session row holds it, so notifications
      // never point at a project the session does not.
      if (fields.project_id)
        new NotificationStore(getSqlite()).assignProject(
          existing.id,
          fields.project_id,
          r.cwd ?? existing.cwd,
        );
    }
    if (!r.parentId)
      recordObservedNotification(
        {
          id: existing.id,
          backend: r.backend,
          host: executionHost,
          nativeId: r.externalId,
          title: r.title,
          projectId: fields.project_id ?? existing.project_id,
          cwd: r.cwd ?? existing.cwd,
          previous: existing.status,
          status: r.status,
          waiting: r.pendingHuman === true && r.status !== "stopped",
          wasWaiting,
          activity: r.lastActivityAt.getTime(),
        },
        () =>
          getSqlite()
            .query<{ status: string }, [string]>("SELECT status FROM gateway_sessions WHERE id=?")
            .get(existing.id)?.status === r.status &&
          sessionWaitingForHuman(r.backend, executionHost, r.externalId) ===
            (r.pendingHuman === true && r.status !== "stopped"),
      );
    return existing.id;
  }
  const id = ulid();
  const projectId = mappedProject ?? null;
  const inserted = await db
    .insert(gateway_sessions)
    .values({
      id,
      chat_id: LIVE_CHAT_ID,
      backend: r.backend,
      mode: "direct",
      runtime_session_id: r.externalId,
      execution_host: executionHost,
      project_id: projectId,
      created_at: r.createdAt,
      ...fields,
    })
    .onConflictDoNothing()
    .returning({ id: gateway_sessions.id });
  if (!inserted.length) return upsertRecord(r, executionHost);
  // A new session with no requests yet still changes the report's coverage counts.
  changes.publish("usage");
  if (!r.parentId)
    recordObservedNotification(
      {
        id,
        backend: r.backend,
        host: executionHost,
        nativeId: r.externalId,
        title: r.title,
        projectId,
        cwd: r.cwd ?? null,
        previous: null,
        status: r.status,
        waiting: r.pendingHuman === true && r.status !== "stopped",
        wasWaiting: false,
        activity: r.lastActivityAt.getTime(),
      },
      () => sessionWaitingForHuman(r.backend, executionHost, r.externalId) === true,
    );
  recordNativeOutcome(
    {
      id,
      backend: r.backend,
      runtime_session_id: r.externalId,
      execution_host: executionHost,
      title: fields.title,
      summary: r.summary ?? null,
      spawned_from_session_id: null,
      notify: null,
    },
    {
      previous: null,
      status: r.status,
      waiting: r.pendingHuman === true && r.status !== "stopped",
      wasWaiting: false,
      waitingReason: r.waitingFor?.reason ?? null,
    },
  );
  return id;
}

function recordNativeStop(row: typeof gateway_sessions.$inferSelect): void {
  recordNativeOutcome(row, {
    previous: row.status,
    status: "stopped",
    waiting: false,
    wasWaiting: false,
  });
}

async function loadKnown(
  backend: string,
  executionHost: string | null,
): Promise<Map<string, KnownSession>> {
  const rows = await getDb().query.gateway_sessions.findMany({
    where: and(
      eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
      eq(gateway_sessions.backend, backend),
      hostCondition(executionHost),
    ),
  });
  return new Map(
    rows
      .filter((r) => r.runtime_session_id)
      .map((r) => [
        r.runtime_session_id as string,
        {
          lastActivityMs: r.last_activity_at?.getTime() ?? 0,
          tokensUsed: r.tokens_used ?? null,
          tokensVersion: r.tokens_version,
          usageVersion: r.usage_version,
          session: {
            backend: r.backend,
            externalId: r.runtime_session_id as string,
            title: r.title ?? (r.runtime_session_id as string),
            cwd: r.cwd,
            summary: r.summary,
            transcriptPath: r.transcript_path,
            status: "stopped" as const,
            createdAt: r.created_at,
            lastActivityAt: r.last_activity_at ?? r.updated_at,
          },
        },
      ]),
  );
}

function queueTokens(id: string, compute: () => Promise<number | null>, version = 0): void {
  tokenChain = tokenChain
    .then(async () => {
      const tokens = await compute();
      if (tokens != null) {
        await getDb()
          .update(gateway_sessions)
          .set({ tokens_used: tokens, tokens_version: version })
          .where(eq(gateway_sessions.id, id));
        changes.publishSessions(
          "session-activity",
          new ChatStore(getSqlite()).relatedSessionIds([id], []),
        );
      }
    })
    .catch((err) => logger.error("token count failed", err));
}

const USAGE_QUEUE_LIMIT = 40;
/** A failing session yields the queue to older ones instead of retrying every sync. */
const USAGE_RETRY_COOLDOWN_MS = 10 * 60_000;
const usageFailures = new Map<string, number>();
let requestUsageFollowUp: ((backend: string) => void) | undefined;

function usageCoolingDown(id: string, now = Date.now()): boolean {
  const failedAt = usageFailures.get(id);
  return failedAt !== undefined && now - failedAt < USAGE_RETRY_COOLDOWN_MS;
}

function queueUsage(
  id: string,
  agent: string,
  compute: () => Promise<ParsedUsage>,
  version = USAGE_EVENT_VERSION,
): void {
  usageChain = usageChain
    .then(async () => {
      try {
        const usage = await compute();
        writeSessionUsage(id, agent, usage, version);
        usageFailures.delete(id);
      } catch (err) {
        usageFailures.set(id, Date.now());
        throw err;
      }
    })
    .catch((err) => logger.error("usage index failed", err));
}

const fingerprint = (record: SessionRecord) =>
  JSON.stringify(record, (_key, value) => (typeof value === "function" ? undefined : value));

async function syncAdapter(
  adapter: SessionAdapter,
  changed?: ReadonlySet<string>,
): Promise<SyncResult> {
  const started = Date.now();
  const executionHost = selectedHostAlias();
  try {
    const records = await adapter.list(await loadKnown(adapter.backend, executionHost), changed);
    const writtenPrefix = `${JSON.stringify([adapter.backend, executionHost])}:`;
    if (!changed)
      for (const key of written.keys()) if (key.startsWith(writtenPrefix)) written.delete(key);
    const pending = new Map(runStates.get(pendingKey(adapter.backend, executionHost)));
    let pendingChanged = false;
    const usageJobs: {
      id: string;
      activity: number;
      usage: () => Promise<ParsedUsage>;
      version?: number | undefined;
    }[] = [];
    for (const r of records) {
      const key = writtenPrefix + r.externalId;
      const print = fingerprint(r);
      const previous = written.get(key);
      const id =
        previous?.fingerprint === print ? previous.id : await upsertRecord(r, executionHost);
      written.set(key, { id, fingerprint: print });
      const activeAt = r.lastActivityAt.getTime();
      if (activity.has(id) && activity.get(id) !== activeAt) touched.add(id);
      activity.set(id, activeAt);
      if (r.tokens) queueTokens(id, r.tokens, r.tokensVersion);
      if (r.usage)
        usageJobs.push({
          id,
          activity: r.lastActivityAt.getTime(),
          usage: r.usage,
          version: r.usageVersion,
        });
      const before = pending.get(r.externalId);
      const after = recordRunState(r, before);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        if (after) pending.set(r.externalId, after);
        else pending.delete(r.externalId);
        pendingChanged = true;
      }
    }
    const now = Date.now();
    // Recently failed sessions wait out their cooldown so one broken transcript cannot
    // occupy the batch and hide every older session.
    const readyUsage = usageJobs.filter((job) => !usageCoolingDown(job.id, now));
    readyUsage.sort((a, b) => b.activity - a.activity);
    for (const job of readyUsage.slice(0, USAGE_QUEUE_LIMIT))
      queueUsage(job.id, adapter.backend, job.usage, job.version);
    if (readyUsage.length) {
      // One event after the queued ledger writes drain, not one per request.
      const indexPending = usageChain;
      // A backlog larger than one batch continues on the normal sync path, after the
      // writes above land, so the next pass sees the updated usage versions.
      const backlog = readyUsage.length > USAGE_QUEUE_LIMIT;
      void indexPending.then(() => {
        changes.publishSessions(
          "usage",
          new ChatStore(getSqlite()).relatedSessionIds(
            readyUsage.map((job) => job.id),
            [],
          ),
        );
        if (backlog) requestUsageFollowUp?.(adapter.backend);
      });
    }
    const seen = records.map((r) => r.externalId);
    for (const id of pending.keys())
      if (!seen.includes(id)) {
        pending.delete(id);
        pendingChanged = true;
      }
    const unseenCondition = and(
      eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
      eq(gateway_sessions.backend, adapter.backend),
      hostCondition(executionHost),
      ne(gateway_sessions.status, "stopped"),
      seen.length > 0 ? notInArray(gateway_sessions.runtime_session_id, seen) : undefined,
    );
    const stopping = await getDb().select().from(gateway_sessions).where(unseenCondition);
    getSqlite()
      .transaction(() => {
        getDb()
          .update(gateway_sessions)
          .set({ status: "stopped", updated_at: new Date() })
          .where(unseenCondition)
          .run();
        for (const row of stopping) recordNativeStop(row);
      })
      .immediate();
    for (const row of stopping) written.delete(writtenPrefix + row.runtime_session_id);
    runStates.set(pendingKey(adapter.backend, executionHost), pending);
    if (pendingChanged) changes.publish("sessions");
    return { backend: adapter.backend, seen: records.length, ms: Date.now() - started };
  } catch (err) {
    logger.error(`sync failed for ${adapter.backend}`, err);
    return {
      backend: adapter.backend,
      seen: 0,
      ms: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function runSync(
  adapters: SessionAdapter[] = currentAdapters,
  opts: {
    force?: boolean;
    changedBackends?: ReadonlySet<string>;
    changedPaths?: ReadonlyMap<string, ReadonlySet<string>>;
  } = {},
): Promise<SyncResult[]> {
  return serialized(async () => {
    const results: SyncResult[] = [];
    const covered = new Set<string>();
    for (const adapter of adapters) {
      if (opts.force || !opts.changedBackends || opts.changedBackends.has(adapter.backend)) {
        const paths = opts.force ? undefined : opts.changedPaths?.get(adapter.backend);
        const result = await syncAdapter(adapter, paths);
        results.push(result);
        if (!result.error) covered.add(adapter.backend);
      } else if (opts.changedBackends) {
        // An unrelated file change must not replace native state with a raw
        // lifecycle registration while its adapter is intentionally skipped.
        covered.add(adapter.backend);
      }
    }
    if (liveRegistryDir) {
      for (const record of await lifecycleRecords(
        liveRegistryDir,
        hostRuntime(resolveExecHost()),
      )) {
        if (covered.has(record.backend)) continue;
        await upsertRecord(record, selectedHostAlias());
        written.delete(
          `${JSON.stringify([record.backend, selectedHostAlias()])}:${record.externalId}`,
        );
      }
    }
    await synchronized?.();
    scheduleSessionIndexing();
    // Housekeeping on the same event-driven sync path, not a separate timer.
    if (Date.now() >= nextUsageMaintenance) {
      nextUsageMaintenance = Date.now() + 6 * 60 * 60 * 1000;
      try {
        maintainUsageRetention();
      } catch (error) {
        logger.error("Usage retention failed", error);
      }
    }
    return results;
  });
}

export const syncNow = () => runSync(currentAdapters, { force: true });

export function reconcileSessionProjects(): Promise<number> {
  return serialized(async () => {
    invalidateProjectFolderCache();
    const db = getDb();
    const rows = await db.query.gateway_sessions.findMany({
      columns: { id: true, cwd: true, execution_host: true },
      where: and(
        eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
        isNull(gateway_sessions.project_id),
        ne(gateway_sessions.cwd, ""),
      ),
    });
    const mapped: (string | null)[] = [];
    // Each miss shells out to git; a handful at a time keeps a cold reconcile short
    // without spawning one process per session at once.
    for (let index = 0; index < rows.length; index += MAPPING_CONCURRENCY) {
      const batch = rows.slice(index, index + MAPPING_CONCURRENCY);
      // projectIdFor caches completed lookups. Share concurrent misses too.
      const pending = new Map<string, Promise<string | null>>();
      mapped.push(
        ...(await Promise.all(
          batch.map(({ cwd, execution_host }) => {
            const key = JSON.stringify([execution_host, cwd]);
            const existing = pending.get(key);
            if (existing) return existing;
            const lookup = projectIdFor(cwd, hostRuntime(execHostFor(execution_host)));
            pending.set(key, lookup);
            return lookup;
          }),
        )),
      );
    }
    const notifications = new NotificationStore(getSqlite());
    let changed = 0;
    let notificationsChanged = 0;
    for (const [index, row] of rows.entries()) {
      const projectId = mapped[index];
      if (!projectId) continue;
      const updated = await db
        .update(gateway_sessions)
        .set({ project_id: projectId, updated_at: new Date() })
        .where(and(eq(gateway_sessions.id, row.id), isNull(gateway_sessions.project_id)))
        .returning({ id: gateway_sessions.id });
      if (!updated.length) continue;
      changed++;
      notificationsChanged += notifications.assignProject(row.id, projectId, row.cwd);
    }
    if (changed) changes.publish("sessions");
    if (notificationsChanged) changes.publish("notifications");
    return changed;
  });
}

export function discoverJobSession(
  backend: string,
  nativeId: string,
  host: string | null,
): Promise<string | null> {
  return serialized(async () => {
    const nativeBackend =
      backend === "codex-cli" ? "codex" : backend === "claude-cli" ? "claude" : backend;
    const adapter = defaultAdapters(execHostFor(host)).find(
      (entry) => entry.backend === nativeBackend,
    );
    if (!adapter) return null;
    const record = (await adapter.list(new Map())).find((entry) => entry.externalId === nativeId);
    return record ? upsertRecord(record, host) : null;
  });
}

export function refreshConfiguredSessionAdapters(): void {
  currentAdapters = defaultAdapters();
  written.clear();
  refreshWatchers?.();
}

export function tokensSettled(): Promise<unknown> {
  return tokenChain;
}

export function startSessionWatcher(
  opts: {
    adapters?: SessionAdapter[];
    registryDir?: string | null;
    liveRegistryDir?: string | null;
  } = {},
): () => void {
  currentAdapters = opts.adapters ?? defaultAdapters();
  liveRegistryDir =
    opts.liveRegistryDir === undefined
      ? opts.adapters
        ? null
        : LIVE_REGISTRY_DIR
      : opts.liveRegistryDir;
  if (liveRegistryDir) mkdirSync(liveRegistryDir, { recursive: true });
  const registryDir =
    opts.registryDir === undefined
      ? opts.adapters || resolveExecHost().kind === "ssh"
        ? null
        : claudeRegistryDir()
      : opts.registryDir;
  let stopped = false;
  let forceAll = false;
  let dirty = new Map<string, Set<string> | null>();
  const changedPaths = new Set<string>();
  let syncing = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let expiration: ReturnType<typeof setTimeout> | undefined;
  let watchedHost = selectedHostAlias();
  const fileWatchers: (() => void)[] = [];
  let watcherGeneration = 0;
  const processes = new Map<string, () => void>();
  const schedule = (changed: string[] | null = null, backend?: string): void => {
    if (stopped) return;
    for (const path of changed ?? []) changedPaths.add(path);
    if (!changed && !backend) forceAll = true;
    for (const name of backend ? [backend] : changed ? currentAdapters.map((a) => a.backend) : []) {
      const paths = dirty.get(name);
      if (!changed) dirty.set(name, null);
      else if (paths !== null) dirty.set(name, new Set([...(paths ?? []), ...changed]));
    }
    arm();
  };
  // Events arriving during a scan belong to the next batch. Re-arming must
  // not broaden a provider-specific change into an unconditional refresh.
  function arm() {
    if (stopped || debounce || syncing) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      const force = forceAll;
      forceAll = false;
      const changedBackends = new Set(dirty.keys());
      const changedByBackend = new Map(
        [...dirty].flatMap(([name, paths]) => (paths ? [[name, paths] as const] : [])),
      );
      dirty = new Map();
      const paths = [...changedPaths];
      changedPaths.clear();
      syncing = true;
      void runSync(currentAdapters, { force, changedBackends, changedPaths: changedByBackend })
        .then(() => {
          const active = [...touched];
          touched.clear();
          changes.publishSessions(
            "session-activity",
            new ChatStore(getSqlite()).relatedSessionIds(active, paths),
          );
        })
        .catch((error) => logger.error("Session change sync failed", error))
        .finally(() => {
          syncing = false;
          if (forceAll || dirty.size) arm();
        });
    }, CHANGE_DEBOUNCE_MS);
    debounce.unref();
  }
  synchronized = async () => {
    if (stopped || opts.adapters) return;
    const rows = await getDb().query.gateway_sessions.findMany({
      where: and(
        eq(gateway_sessions.chat_id, LIVE_CHAT_ID),
        ne(gateway_sessions.status, "stopped"),
      ),
    });
    const keys = new Set<string>();
    let nextExpiration = Number.POSITIVE_INFINITY;
    const expiring = new Set<string>();
    let reapedDeadPids = false;
    for (const row of rows) {
      if (row.pid && !row.execution_host && row.pid !== process.pid && !isAlive(row.pid)) {
        getSqlite()
          .transaction(() => {
            getDb()
              .update(gateway_sessions)
              .set({ status: "stopped", updated_at: new Date() })
              .where(and(eq(gateway_sessions.id, row.id), eq(gateway_sessions.status, "running")))
              .run();
            if (row.status === "running") recordNativeStop(row);
          })
          .immediate();
        written.delete(
          `${JSON.stringify([row.backend, row.execution_host])}:${row.runtime_session_id}`,
        );
        reapedDeadPids = true;
        continue;
      }
      if (row.pid && (row.pid !== process.pid || row.execution_host !== null)) {
        const key = `${row.execution_host ?? "local"}:${row.pid}`;
        keys.add(key);
        if (!processes.has(key))
          processes.set(
            key,
            watchProcessExit(execHostFor(row.execution_host), row.pid, () => {
              processes.delete(key);
              schedule([], row.backend);
            }),
          );
      } else if (!row.pid && row.backend === "codex") {
        // Advisory locks can be released on process exit without changing any watched file.
        nextExpiration = Math.min(nextExpiration, Date.now() + 30_000);
        expiring.add(row.backend);
      } else if (!row.pid && row.status === "running" && row.last_activity_at) {
        const expires = row.last_activity_at.getTime() + 30_050;
        expiring.add(row.backend);
        nextExpiration = Math.min(
          nextExpiration,
          expires > Date.now() ? expires : Date.now() + 1_000,
        );
      }
    }
    if (reapedDeadPids) changes.publish("sessions");
    for (const [key, stop] of processes)
      if (!keys.has(key)) {
        stop();
        processes.delete(key);
      }
    clearTimeout(expiration);
    if (Number.isFinite(nextExpiration)) {
      expiration = setTimeout(
        () => {
          for (const backend of expiring) schedule([], backend);
        },
        Math.max(1, nextExpiration - Date.now()),
      );
      expiration.unref();
    }
  };
  const attach = (): void => {
    const generation = ++watcherGeneration;
    watchedHost = selectedHostAlias();
    for (const stop of fileWatchers.splice(0)) stop();
    const local = new Map<string, string | undefined>();
    const register = (path: string, backend: string) => {
      // Provider homes may overlap. A shared root cannot identify the writer.
      local.set(path, local.has(path) && local.get(path) !== backend ? undefined : backend);
    };
    const watchLocal = (path: string, backend?: string) => {
      fileWatchers.push(
        watchResourcePath(path, (changed) =>
          schedule(changed.length ? changed.map((name) => join(path, name)) : null, backend),
        ),
      );
    };
    if (registryDir) {
      const claude = currentAdapters.find((adapter) => adapter.backend === "claude");
      local.set(registryDir, claude?.backend);
    }
    if (!opts.adapters) {
      const host = resolveExecHost();
      const runtime = hostRuntime(host);
      void Promise.all([piSessionRoots(runtime), opencodeDbPath(runtime)])
        .then(([roots, db]) => {
          // Not -shm: reading the database touches it, so watching it makes every sync trigger the next.
          const paths = [...roots, db, `${db}-wal`];
          if (stopped || generation !== watcherGeneration) return;
          if (host.kind === "ssh")
            fileWatchers.push(watchRemotePaths(host, paths, () => schedule()));
          else {
            for (const path of paths) watchLocal(path, roots.includes(path) ? "pi" : "opencode");
            // Windows reports no event for a commit while the writer keeps the database open.
            const wal = `${db}-wal`;
            const onStat = (now: Stats, before: Stats) => {
              if (now.size !== before.size || now.mtimeMs !== before.mtimeMs)
                schedule([wal], "opencode");
            };
            watchFile(wal, { interval: WAL_POLL_MS, persistent: false }, onStat);
            fileWatchers.push(() => unwatchFile(wal, onStat));
          }
        })
        .catch((error) => logger.warn("Cannot watch Pi and OpenCode session files", { error }));
      const codexFiles = [
        "sessions",
        "state_5.sqlite",
        "state_5.sqlite-wal",
        "thread_history_1.sqlite",
        "thread_history_1.sqlite-wal",
        "thread-writer-locks",
      ];
      const sources: [string, string][] = [
        [".claude/sessions", "claude"],
        [".claude/projects", "claude"],
        ["Library/Application Support/Claude/claude-code-sessions", "claude"],
        [".cursor/projects", "cursor"],
        [".cursor/chats", "cursor-agent"],
        [".gemini/tmp", "gemini"],
      ];
      for (const entry of codexFiles) sources.push([`.codex/${entry}`, "codex"]);
      if (host.kind === "ssh")
        fileWatchers.push(
          watchRemotePaths(
            host,
            sources.map(([path]) => `~/${path}`),
            () => schedule(),
          ),
        );
      else {
        for (const [source, backend] of sources) register(join(userHome(), source), backend);
        for (const home of agentHomes("claude")) {
          register(join(home, "sessions"), "claude");
          register(join(home, "projects"), "claude");
        }
        for (const home of agentHomes("codex"))
          for (const entry of codexFiles) register(join(home, entry), "codex");
        register(cursorStateDbPath(), "cursor");
        register(`${cursorStateDbPath()}-wal`, "cursor");
      }
    }
    if (liveRegistryDir) local.set(liveRegistryDir, undefined);
    for (const [path, backend] of local) watchLocal(path, backend);
    schedule();
  };
  refreshWatchers = attach;
  requestUsageFollowUp = (backend) => schedule([], backend);
  const reconcile = setInterval(() => schedule(), RECONCILE_MS);
  reconcile.unref();
  const unsubscribe = changes.subscribe(({ resources }) => {
    if (
      (!opts.adapters && resources.includes("settings")) ||
      (resources.includes("ssh") && watchedHost !== selectedHostAlias())
    )
      refreshConfiguredSessionAdapters();
  });
  attach();
  return () => {
    stopped = true;
    runStates.clear();
    unsubscribe();
    clearTimeout(debounce);
    clearTimeout(expiration);
    clearInterval(reconcile);
    for (const stop of fileWatchers) stop();
    for (const stop of processes.values()) stop();
    synchronized = undefined;
    refreshWatchers = undefined;
    requestUsageFollowUp = undefined;
    liveRegistryDir = null;
  };
}
