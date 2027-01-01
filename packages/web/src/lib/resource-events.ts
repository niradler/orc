import { CHANGE_RESOURCES, type ChangeResource, type ResourceChange } from "@orcai/core/changes";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

type ResourceConnection = "connecting" | "connected" | "disconnected";
let connection: ResourceConnection = "connecting";
const connectionListeners = new Set<() => void>();
export function getResourceConnection(): ResourceConnection {
  return connection;
}
export function subscribeResourceConnection(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}
export function setResourceConnection(next: ResourceConnection): void {
  if (connection === next) return;
  connection = next;
  for (const listener of connectionListeners) listener();
}

const QUERY_ROOTS: Record<ChangeResource, string[]> = {
  notifications: ["notifications"],
  tasks: [
    "sessions",
    "session",
    "palette-live-sessions",
    "tasks",
    "task",
    "task-comments",
    "project-comments",
    "task-links",
    "pad-links",
    "task-flow",
    "project-task-flow-runs",
    "task-goal",
    "goal",
    "goals",
    "project-summary",
    "github",
    "palette-search",
  ],
  sessions: [
    "sessions",
    "session",
    "palette-live-sessions",
    "project-summary",
    "chat-threads",
    "chat-resume-sessions",
    "chat-resume-archive",
    "agent-instances",
  ],
  "session-messages": ["sessions"],
  // Usage is indexed in the background; the page refreshes when the ledger changes
  // and on every event-stream reconnect instead of on a timer.
  usage: ["usage-report", "session-cache", "chat-analytics"],
  jobs: [
    "jobs",
    "job",
    "webhooks",
    "job-runs",
    "job-run-logs",
    "kb-digest",
    "kb-digest-runs",
    "project-summary",
    "palette-search",
  ],
  webhooks: ["webhooks", "webhook-deliveries", "jobs", "job"],
  projects: ["projects", "project", "project-summary", "palette-search"],
  memories: ["memories", "memory", "memory-history", "project-summary", "palette-search"],
  scratchpads: ["scratchpads", "scratchpad", "task-links", "pad-links"],
  knowledge: ["kb", "kb-digest", "palette-documents"],
  skills: [
    "skills",
    "skill",
    "skill-history",
    "skill-origin",
    "skill-visibility",
    "package-skill-picker",
    "setup-components",
  ],
  "skill-usage": ["skills", "package-skill-picker"],
  // Only lists rank by reads; refreshing an open memory would count another read.
  "memory-usage": ["memories"],
  agents: ["agents", "agent", "agent-packages", "setup-components"],
  flows: [
    "flows",
    "flow",
    "project-task-flow-runs",
    "factory-run",
    "factory-flows",
    "library-runs",
    "task-factory-runs",
  ],
  rules: ["rules"],
  "human-requests": [
    "human-requests",
    "notifications",
    "chat-waiting",
    "chat-threads",
    "chat-resume-sessions",
  ],
  settings: [
    "settings",
    "speech-status",
    "provider-settings",
    "agent-capabilities",
    "workspace-preferences",
    "setup-status",
  ],
  ssh: ["ssh", "backends", "terminals", "worktrees", "sessions", "session", "git", "github"],
  terminals: ["terminals", "worktrees"],
  git: ["git", "worktrees", "github"],
  files: ["checkout-files"],
  backends: ["backends"],
  packages: [
    "packages",
    "package",
    "package-tools",
    "package-file",
    "package-catalog",
    "setup-components",
    "agent-packages",
  ],
  health: ["health"],
  github: ["github", "git"],
  audit: ["knowledge-audit", "skill-history"],
  workspaces: ["workspaces", "terminals", "project-summary"],
  channels: [
    "channel-retries",
    "channels",
    "channel-pairing",
    "channel-notification-deliveries",
    "channel-notification-policy",
  ],
  "desktop-preview": [],
  "session-activity": ["sessions", "session", "chat-threads", "palette-live-sessions"],
  "project-secrets": ["project-secrets"],
  moves: ["peer-moves"],
};

const changeListeners = new Set<(resources: ChangeResource[]) => void>();
export function subscribeResourceChanges(
  listener: (resources: ChangeResource[]) => void,
): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

// Busy sessions publish changes in bursts; one trailing refresh per window keeps a burst
// from re-reading the same mounted queries for each write.
const COALESCE_MS = 350;

interface PendingRefresh {
  changes: { resource: ChangeResource; sessions?: string[] }[];
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const pendingRefreshes = new WeakMap<QueryClient, PendingRefresh>();

const AGGREGATE_REFRESH_MS = 15_000;

interface AggregateRefresh {
  hashes: Set<string>;
  timer: ReturnType<typeof setTimeout>;
}

const aggregateRefreshes = new WeakMap<QueryClient, AggregateRefresh>();

type LiveRow = { id: string; last_activity_at: string | null };
export type LivePatch = {
  limit: number;
  fetch: (ids: string[]) => Promise<{ sessions: LiveRow[] }>;
};

function livePatchOf(query: Query | undefined): LivePatch | undefined {
  return query?.meta?.livePatch as LivePatch | undefined;
}

export function mergeLiveRows<T extends LiveRow>(
  current: { sessions: T[] },
  requested: string[],
  fresh: T[],
  limit: number,
): { sessions: T[] } {
  const asked = new Set(requested);
  const byId = new Map(fresh.map((row) => [row.id, row]));
  const kept = current.sessions
    .filter((row) => !asked.has(row.id) || byId.has(row.id))
    .map((row) => byId.get(row.id) ?? row);
  const known = new Set(kept.map((row) => row.id));
  const rows = [...kept, ...fresh.filter((row) => !known.has(row.id))];
  rows.sort((a, b) => (b.last_activity_at ?? "").localeCompare(a.last_activity_at ?? ""));
  return { ...current, sessions: rows.slice(0, limit) };
}

const livePatchCounts = new WeakMap<Query, number>();
const fullReads = (query: Query) => query.state.dataUpdateCount - (livePatchCounts.get(query) ?? 0);

async function patchLiveQueries(
  client: QueryClient,
  ids: string[],
  reloading: Set<Query>,
): Promise<void> {
  const queries = client
    .getQueryCache()
    .findAll({ predicate: (query) => !reloading.has(query) && Boolean(livePatchOf(query)) });
  await Promise.all(
    queries.map(async (query) => {
      const patch = livePatchOf(query);
      if (!patch) return;
      if (query.state.fetchStatus === "fetching") await query.promise?.catch(() => {});
      if (client.getQueryCache().get(query.queryHash) !== query) return;
      if (!query.isActive()) {
        query.invalidate();
        return;
      }
      if (query.state.data === undefined) return;
      const before = fullReads(query);
      try {
        const chunks = [];
        for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
        const fresh = (await Promise.all(chunks.map(patch.fetch))).flatMap((page) => page.sessions);
        if (client.getQueryCache().get(query.queryHash) !== query) return;
        if (fullReads(query) !== before) return;
        client.setQueryData<{ sessions: LiveRow[] }>(query.queryKey, (current) =>
          current ? mergeLiveRows(current, ids, fresh, patch.limit) : current,
        );
        livePatchCounts.set(query, (livePatchCounts.get(query) ?? 0) + 1);
      } catch {
        await client.invalidateQueries(
          { queryKey: query.queryKey, exact: true },
          { cancelRefetch: false },
        );
      }
    }),
  );
}

function flushAggregates(client: QueryClient): Promise<void> {
  const pending = aggregateRefreshes.get(client);
  if (!pending) return Promise.resolve();
  clearTimeout(pending.timer);
  aggregateRefreshes.delete(client);
  return refreshQueries(client, (_key, query) => pending.hashes.has(query.queryHash));
}

function deferAggregate(client: QueryClient, query: Query): void {
  let pending = aggregateRefreshes.get(client);
  if (!pending) {
    pending = {
      hashes: new Set(),
      timer: setTimeout(() => void flushAggregates(client), AGGREGATE_REFRESH_MS),
    };
    aggregateRefreshes.set(client, pending);
  }
  pending.hashes.add(query.queryHash);
}

function flushPending(client: QueryClient, pending: PendingRefresh): void {
  clearTimeout(pending.timer);
  pendingRefreshes.delete(client);
  const patchIds = [
    ...new Set(
      pending.changes.flatMap(({ resource, sessions }) =>
        resource === "session-activity" ? (sessions ?? []) : [],
      ),
    ),
  ];
  const reloading = new Set<Query>();
  const refreshed = refreshQueries(client, (key, query) => {
    const root = String(key[0]);
    const own =
      root === "session" ||
      root === "session-cache" ||
      root === "chat-analytics" ||
      (root === "chat-threads" && key[1] === "session") ||
      (root === "sessions" &&
        ["live-one", "children", "transcript", "messages", "lineage", "subagents"].includes(
          String(key[1]),
        ));
    const refreshes = ({ resource, sessions }: PendingRefresh["changes"][number]) => {
      if (
        (resource === "flows" || resource === "scratchpads") &&
        root === "sessions" &&
        key[1] === "artifacts"
      )
        return true;
      if (!QUERY_ROOTS[resource].includes(root)) return false;
      if (
        resource === "session-activity" &&
        root === "sessions" &&
        ["children", "lineage", "messages"].includes(String(key[1]))
      )
        return false;
      if (sessions && own)
        return key.some((part) => typeof part === "string" && sessions.includes(part));
      if (resource === "session-activity")
        return (
          !own &&
          !sessions &&
          root !== "chat-threads" &&
          !(root === "sessions" && key[1] === "live" && (key[2] === true || key[2] === "summary"))
        );
      if (resource === "session-messages") return key[1] === "messages";
      return !(root === "sessions" && ["transcript", "messages"].includes(String(key[1])));
    };
    const aggregate =
      root === "usage-report" || (root === "sessions" && Boolean(livePatchOf(query)));
    if (!aggregate) return pending.changes.some(refreshes);
    if (
      pending.changes.some(
        (change) =>
          change.resource !== "session-activity" &&
          change.resource !== "usage" &&
          refreshes(change),
      )
    ) {
      // A full list read for this burst already covers its scoped activity updates.
      reloading.add(query);
      return true;
    }
    if (
      pending.changes.some(
        (change) =>
          (change.resource === "usage" && root === "usage-report") ||
          (change.resource === "session-activity" && refreshes(change)),
      )
    )
      deferAggregate(client, query);
    return false;
  });
  Promise.all([
    refreshed,
    patchIds.length ? patchLiveQueries(client, patchIds, reloading) : undefined,
  ]).then(() => pending.resolve(), pending.reject);
}

export function invalidateResources(
  client: QueryClient,
  resources: ChangeResource[],
  sessions?: string[],
): Promise<void> {
  for (const listener of changeListeners) listener(resources);
  const relevant = resources.filter((resource) => QUERY_ROOTS[resource].length);
  if (relevant.length === 0) return Promise.resolve();
  let pending = pendingRefreshes.get(client);
  if (!pending) {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const created: PendingRefresh = { changes: [], promise, resolve, reject };
    created.timer = setTimeout(() => flushPending(client, created), COALESCE_MS);
    pendingRefreshes.set(client, created);
    pending = created;
  }
  for (const resource of relevant) pending.changes.push({ resource, sessions });
  return pending.promise;
}

/** Runs queued invalidations now instead of waiting for the coalescing window. */
export async function flushResourceChanges(client: QueryClient): Promise<void> {
  const pending = pendingRefreshes.get(client);
  if (pending) {
    flushPending(client, pending);
    await pending.promise;
  }
  await flushAggregates(client);
}

// A snapshot already in flight can predate the event. Wait only for its own read.
async function refreshAfterRead(client: QueryClient, query: Query): Promise<void> {
  await query.promise?.catch(() => {});
  if (client.getQueryCache().get(query.queryHash) !== query) return;
  await client.invalidateQueries({ predicate: (item) => item === query }, { cancelRefetch: false });
}

export async function refreshQueries(
  client: QueryClient,
  matches: (key: QueryKey, query: Query) => boolean = () => true,
): Promise<void> {
  const queries = client
    .getQueryCache()
    .findAll({ predicate: (query) => matches(query.queryKey, query) });
  // invalidateQueries scans the cache even with an exact key. Batch idle snapshots
  // so reconnecting after a long session does not scan the entire cache per entry.
  const ready = new Set<Query>();
  const pending: Promise<void>[] = [];
  for (const query of queries) {
    if (query.state.fetchStatus === "fetching") pending.push(refreshAfterRead(client, query));
    else ready.add(query);
  }
  if (ready.size)
    pending.push(
      client.invalidateQueries(
        { predicate: (query) => ready.has(query) },
        { cancelRefetch: false },
      ),
    );
  await Promise.all(pending);
}

export class EventFrames {
  private buffer = "";
  constructor(private readonly receive: (event: string, data: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 65_536) throw new Error("Resource event exceeds maximum size");
    let match = /\r?\n\r?\n/.exec(this.buffer);
    while (match?.index !== undefined) {
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trimStart();
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length) this.receive(event, data.join("\n"));
      match = /\r?\n\r?\n/.exec(this.buffer);
    }
  }
}

export function parseResources(data: string): ResourceChange {
  const value: unknown = JSON.parse(data);
  if (
    !value ||
    typeof value !== "object" ||
    !("resources" in value) ||
    !Array.isArray(value.resources)
  )
    throw new Error("Invalid resource event");
  const resources = value.resources.filter(
    (resource): resource is ChangeResource =>
      typeof resource === "string" && (CHANGE_RESOURCES as readonly string[]).includes(resource),
  );
  if (!("sessions" in value) || !Array.isArray(value.sessions)) return { resources };
  return {
    resources,
    sessions: value.sessions.filter((id): id is string => typeof id === "string"),
  };
}

export async function consumeResourceEvents(
  response: Response,
  signal: AbortSignal,
  receive: (event: string, data: string) => void,
  onActivity?: () => void,
): Promise<void> {
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("text/event-stream") ||
    !response.body
  )
    throw new Error("Resource stream unavailable");
  const reader = response.body.getReader();
  const abort = (): void => {
    void reader.cancel();
  };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  const frames = new EventFrames(receive);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity?.();
      frames.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
