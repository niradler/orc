import { type ChatThread, readChatActivity } from "@orcai/core/chat";
import { normalizedProjectPath, projectForFolder } from "@orcai/core/project-path";
import type { ArchiveSession } from "@orcai/core/session-archive";
import type { LiveSession, Terminal } from "@/api/client";
import type { ChatTab } from "@/hooks/useChat";
import { type AgentState, liveSessionState, moreUrgent, rollupState } from "./agent-state";
import { hasUnsentMessage } from "./chat-queue";
import { modelDisplayName, PERMISSION_LABELS } from "./composer-chips";
import { lastSeen, type SeenRecord, unseenState } from "./session-seen";
import { liveSubagentTree, subagentState } from "./subagent-links";

type SavedChat = Pick<ChatThread, "id" | "title" | "updatedAt"> & {
  running: boolean;
  outcome?: "failed" | "interrupted";
  assistantId?: string | null;
  workingChildren?: number;
  waitingChildren?: number;
  agent?: string | null;
  runtimeId?: string | null;
  runtimeModel?: string | null;
  model?: string | null;
  sourceId?: string | null;
  host?: string | null;
  cwd?: string | null;
  projectId?: string | null;
  spawnedFrom?: string | null;
};
type HistorySource =
  | { kind: "local"; tab: ChatTab }
  | { kind: "saved"; thread: SavedChat }
  | { kind: "native"; session: LiveSession }
  | { kind: "archive"; session: ArchiveSession }
  | { kind: "terminal"; terminal: Terminal };
/** A failure the row reports, with the keys that mark it seen. */
type SessionFailure = { at: number; seenKeys: string[] };
export type ChatHistoryEntry = HistorySource & {
  id: string;
  title: string;
  updatedAt: number;
  observedState?: AgentState;
  provider?: string;
  projectId?: string | null;
  terminalId?: string;
  seenKeys: string[];
  snippets?: string[];
  matched?: string[];
  searchHit?: boolean;
  children?: ChatHistoryEntry[];
  durableActivityAt?: number;
  failure?: SessionFailure;
  /** Failures of started sessions and subagents that this session has not moved past. */
  childFailures?: SessionFailure[];
  automatic?: boolean;
  spawned?: boolean;
  subagents?: number;
  /** Set for a run whose starting shell belonged to a session in another project. */
  startedBy?: SessionStarter;
};
export type SessionStarter = {
  id: string;
  title: string;
  projectId?: string | null;
  entry?: ChatHistoryEntry;
};
export type StartedGroup = { starter: SessionStarter; rows: ChatHistoryEntry[] };

/** Puts rows with the same starter from another project in one group, at the first row's position. */
export function groupByStarter(
  rows: readonly ChatHistoryEntry[],
): (ChatHistoryEntry | StartedGroup)[] {
  const groups = new Map<string, StartedGroup>();
  return rows.flatMap<ChatHistoryEntry | StartedGroup>((row) => {
    if (!row.startedBy) return [row];
    const group = groups.get(row.startedBy.id);
    if (group) {
      group.rows.push(row);
      return [];
    }
    const created = { starter: row.startedBy, rows: [row] };
    groups.set(row.startedBy.id, created);
    return [created];
  });
}

export function withDescendants(entry: ChatHistoryEntry): ChatHistoryEntry[] {
  return [entry, ...(entry.children ?? []).flatMap(withDescendants)];
}

const SESSION_MODE_LABELS: Record<string, string> = {
  ...PERMISSION_LABELS,
  default: "Ask first",
  plan: "Plan",
  build: "Build",
  auto: "Auto",
  "danger-full-access": "Full access",
  "workspace-write": "Workspace write",
  "read-only": "Read only",
};

export function sessionModeLabel(mode: string): string {
  return SESSION_MODE_LABELS[mode.split("/").pop() ?? mode] ?? mode;
}

export function sessionModelName(entry: ChatHistoryEntry): string {
  if (entry.kind === "native")
    return entry.session.model ? modelDisplayName(entry.session.model) : "";
  if (entry.kind === "local") {
    const model = entry.tab.thread?.runtimeModel || entry.tab.config.model;
    return model ? modelDisplayName(model) : "";
  }
  if (entry.kind === "saved") {
    const model = entry.thread.runtimeModel || entry.thread.model;
    return model ? modelDisplayName(model) : "";
  }
  return "";
}

export function nestedLabel(children: readonly ChatHistoryEntry[]): string {
  const sessions = children.filter((child) => child.spawned).length;
  const subagents = children.length - sessions;
  return [
    subagents ? `${subagents} ${subagents === 1 ? "subagent" : "subagents"}` : "",
    sessions ? `${sessions} ${sessions === 1 ? "session" : "sessions"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function observe(entry: ChatHistoryEntry, state: AgentState) {
  entry.observedState = entry.observedState ? moreUrgent(entry.observedState, state) : state;
}

function savedState(thread: SavedChat): AgentState {
  if (thread.running) return "working";
  return thread.outcome ? "failed" : "idle";
}

/** A discovered process with no title and no transcript has nothing to open yet. */
function emptySession(session: LiveSession, terminals: readonly Terminal[]): boolean {
  return (
    !!session.transcript_pending &&
    (!session.name?.trim() || session.name === "New session") &&
    session.status !== "running" &&
    !session.waiting_for_human &&
    !terminals.some(
      (terminal) => terminal.status === "running" && terminal.live_session_id === session.id,
    )
  );
}

function timestamp(value: number | string | null | undefined): number {
  const result = typeof value === "number" ? value : value ? Date.parse(value) : 0;
  return Number.isFinite(result) ? result : 0;
}
const nativeAgent = (agent: string) => (agent === "cursor" ? "cursor-agent" : agent);
const nativeKey = (agent: string, id: string, host?: string | null) =>
  JSON.stringify([host || null, nativeAgent(agent), id]);
const runtimeKey = (agent: string, id: string) => JSON.stringify([agent, id]);

export function nativeHistoryEntry(session: LiveSession): ChatHistoryEntry {
  const id = `native:${session.id}`;
  return {
    kind: "native",
    session,
    id,
    seenKeys: [id],
    title: session.name || session.session_id || "Session",
    updatedAt: timestamp(session.last_activity_at || session.created_at),
    automatic: session.automatic || undefined,
  };
}

// An agent can still write to its session file just after ORC saves the failed turn.
const OWN_TURN_TAIL_MS = 5_000;

/** A conversation's date, not its selected/open state, determines its position. */
export function chatHistoryList(
  tabs: readonly ChatTab[],
  saved: readonly SavedChat[],
  native: readonly LiveSession[],
  archived: readonly ArchiveSession[],
  query = "",
  projectScope = "all",
  terminals: readonly Terminal[] = [],
  projectFolders: readonly { id: string; scope?: string | null }[] = [],
  conversations?: readonly { id: string; title: string }[],
  grouped = false,
): ChatHistoryEntry[] {
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const entries: ChatHistoryEntry[] = [];
  const keywords = new Map<string, string>();
  const identities = new Map<string, ChatHistoryEntry>();
  const sources = new Map<string, ChatHistoryEntry>();
  const contentMatches = new Set<string>();
  const liveEntries = new Map<string, ChatHistoryEntry>();
  const chatEntries = new Map<string, ChatHistoryEntry>();
  const savedFailures = new Map<ChatHistoryEntry, number>();
  const observeSaved = (entry: ChatHistoryEntry, thread: SavedChat) => {
    const state = savedState(thread);
    if (state === "failed") savedFailures.set(entry, timestamp(thread.updatedAt));
    else observe(entry, state);
  };
  const savedById = new Map(saved.map((thread) => [thread.id, thread]));
  for (const tab of tabs) {
    if (
      !tab.thread &&
      !tab.messages.length &&
      !tab.draft.trim() &&
      !tab.files.length &&
      !tab.checkingFiles &&
      !tab.queued.length &&
      !tab.streaming &&
      !tab.error &&
      !tab.permissions.length &&
      !tab.questions.length
    )
      continue;
    const title = tab.thread?.title || "New session";
    const stored = tab.thread && savedById.get(tab.thread.id);
    const id = tab.thread ? `chat:${tab.thread.id}` : `draft:${tab.key}`;
    const entry: ChatHistoryEntry = {
      kind: "local",
      tab,
      projectId: tab.projectId,
      id,
      seenKeys: [id],
      title,
      updatedAt: Math.max(
        timestamp(tab.thread?.updatedAt),
        timestamp(stored?.updatedAt),
        tab.messages.reduce((latest, message) => Math.max(latest, timestamp(message.timestamp)), 0),
        tab.thread ? 0 : timestamp(tab.createdAt),
      ),
    };
    const last = tab.messages[tab.messages.length - 1];
    const turnActivity = tab.streaming
      ? tab.activity
      : last?.role === "assistant"
        ? readChatActivity(last.activity).activity
        : [];
    if (
      liveSubagentTree(turnActivity).some((node) =>
        ["needs-you", "failed"].includes(subagentState(node)),
      )
    )
      observe(entry, "needs-you");
    entries.push(entry);
    keywords.set(entry.id, `${title} ${tab.config.agent} ${tab.thread?.cwd ?? ""}`);
    const thread = tab.thread;
    if (!thread) continue;
    chatEntries.set(thread.id, entry);
    // A newer alias may sort ahead of the saved copy of a partially loaded tab.
    const compatible =
      stored &&
      (!stored.agent || nativeAgent(stored.agent) === nativeAgent(tab.config.agent)) &&
      (thread.host === undefined || stored.host === undefined || thread.host === stored.host) &&
      (!thread.sourceId || !stored.sourceId || thread.sourceId === stored.sourceId) &&
      (!thread.runtimeId || !stored.runtimeId || thread.runtimeId === stored.runtimeId);
    const source = thread.sourceId || (compatible && stored.sourceId);
    const runtime = thread.runtimeId || (compatible && stored.runtimeId);
    const host = thread.host === undefined && compatible ? stored.host : thread.host;
    if (runtime) identities.set(nativeKey(tab.config.agent, runtime, host), entry);
    if (source) sources.set(source, entry);
  }
  for (const thread of [...saved].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  )) {
    const key =
      thread.agent && thread.runtimeId
        ? nativeKey(thread.agent, thread.runtimeId, thread.host)
        : null;
    const tab = chatEntries.get(thread.id);
    if (tab) {
      const streaming = tab.kind === "local" && tab.tab.streaming;
      // A newer local message means the saved outcome belongs to an earlier turn.
      const settled = !streaming && timestamp(thread.updatedAt) >= tab.updatedAt;
      if (thread.running || settled) observeSaved(tab, thread);
      if (thread.title) tab.title = thread.title;
      keywords.set(tab.id, `${keywords.get(tab.id) ?? ""} ${thread.title}`);
      continue;
    }
    const existing =
      (thread.sourceId ? sources.get(thread.sourceId) : undefined) ||
      (key ? identities.get(key) : undefined);
    if (existing) {
      chatEntries.set(thread.id, existing);
      if (thread.running || timestamp(thread.updatedAt) >= existing.updatedAt)
        observeSaved(existing, thread);
      existing.updatedAt = Math.max(existing.updatedAt, timestamp(thread.updatedAt));
      keywords.set(
        existing.id,
        `${keywords.get(existing.id) ?? existing.title} ${thread.title} ${thread.agent ?? ""}`,
      );
      if (thread.sourceId) sources.set(thread.sourceId, existing);
      if (key) identities.set(key, existing);
      continue;
    }
    const entry: ChatHistoryEntry = {
      kind: "saved",
      thread,
      id: `chat:${thread.id}`,
      seenKeys: [`chat:${thread.id}`],
      title: thread.title,
      updatedAt: timestamp(thread.updatedAt),
      projectId: thread.projectId,
    };
    observeSaved(entry, thread);
    entries.push(entry);
    chatEntries.set(thread.id, entry);
    keywords.set(entry.id, `${thread.title} ${thread.agent ?? ""}`);
    if (
      thread.agent &&
      thread.runtimeId &&
      !identities.has(nativeKey(thread.agent, thread.runtimeId, thread.host))
    )
      identities.set(nativeKey(thread.agent, thread.runtimeId, thread.host), entry);
    if (thread.sourceId && !sources.has(thread.sourceId)) sources.set(thread.sourceId, entry);
  }
  for (const session of native) {
    const key = session.session_id
      ? nativeKey(session.agent, session.session_id, session.host)
      : null;
    const existing = sources.get(session.id) || (key ? identities.get(key) : undefined);
    if (!existing && emptySession(session, terminals)) continue;
    const entry = existing ?? nativeHistoryEntry(session);
    if (existing) {
      existing.seenKeys.push(`native:${session.id}`);
      if (session.automatic) existing.automatic = true;
      existing.updatedAt = Math.max(
        existing.updatedAt,
        timestamp(session.last_activity_at || session.created_at),
      );
    } else entries.push(entry);
    entry.provider ??= session.agent;
    entry.projectId =
      entry.projectId ??
      session.project_id ??
      projectForFolder(session.cwd, projectFolders)?.id ??
      session.project_id;
    const hit = session as LiveSession & { snippets?: string[]; matched?: string[] };
    if (hit.snippets?.length) entry.snippets = hit.snippets;
    if (hit.matched?.length) entry.matched = hit.matched;
    if (hit.matched?.length) contentMatches.add(entry.id);
    const state = liveSessionState(session);
    // Work in the agent's own CLI replaces the saved chat's last outcome.
    const failedAt = savedFailures.get(entry);
    if (
      failedAt !== undefined &&
      (state === "working" || timestamp(session.last_activity_at) > failedAt + OWN_TURN_TAIL_MS)
    )
      savedFailures.delete(entry);
    observe(entry, state);
    keywords.set(
      entry.id,
      `${keywords.get(entry.id) ?? entry.title} ${session.name ?? ""} ${session.agent} ${session.cwd ?? ""}`,
    );
    if (key) identities.set(key, entry);
    liveEntries.set(session.id, entry);
  }
  const nested = new Set<ChatHistoryEntry>();
  const parentOf = new Map<ChatHistoryEntry, ChatHistoryEntry>();
  const nest = (child: ChatHistoryEntry | undefined, parent: ChatHistoryEntry | undefined) => {
    if (!child || !parent || nested.has(child)) return false;
    for (let at: ChatHistoryEntry | undefined = parent; at; at = parentOf.get(at))
      if (at === child) return false;
    parent.children = [...(parent.children ?? []), child];
    parentOf.set(child, parent);
    nested.add(child);
    return true;
  };
  for (const session of native) {
    const parent = session.parent_id ? liveEntries.get(session.parent_id) : undefined;
    nest(liveEntries.get(session.id), parent);
  }
  // Aliases can agree on a parent under different IDs. Conflicting links stay independent.
  const launches = new Map<ChatHistoryEntry, ChatHistoryEntry | string | null>();
  const recordLaunch = (child: ChatHistoryEntry | undefined, from: string | null | undefined) => {
    if (!child || !from?.trim() || nested.has(child)) return;
    const live = liveEntries.get(from);
    const chat = chatEntries.get(from);
    // Keep the recorded ID when the starter is outside the visible list.
    const parent = live && chat && live !== chat ? null : (live ?? chat ?? from);
    const previous = launches.get(child);
    launches.set(child, previous === undefined || previous === parent ? parent : null);
  };
  for (const session of native) recordLaunch(liveEntries.get(session.id), session.spawned_from_id);
  const orcStarted = new Set<ChatHistoryEntry>();
  const recordSpawn = (id: string, from: string | null | undefined) => {
    const child = chatEntries.get(id);
    recordLaunch(child, from);
    if (child && from?.trim()) orcStarted.add(child);
  };
  for (const tab of tabs)
    if (tab.thread) recordSpawn(tab.thread.id, tab.thread.spawnedBy?.sessionId);
  for (const thread of saved) recordSpawn(thread.id, thread.spawnedFrom);
  for (const [child, parent] of launches)
    if (typeof parent === "string" || (parent && nest(child, parent))) child.spawned = true;
  const shellRuns = new Set<ChatHistoryEntry>();
  for (const { id, starter, spawned_from_id, project_id } of native) {
    const child = liveEntries.get(id);
    if (!child?.spawned || !starter || starter.id !== spawned_from_id || orcStarted.has(child))
      continue;
    shellRuns.add(child);
    if (launches.get(child) === starter.id && starter.project_id !== project_id)
      child.startedBy = {
        id: `native:${starter.id}`,
        title: starter.title || "another session",
        projectId: starter.project_id,
      };
  }
  const rollup = (entry: ChatHistoryEntry) => {
    entry.durableActivityAt =
      entry.kind === "native" && entry.session.transcript_pending
        ? (entry.durableActivityAt ?? 0)
        : entry.updatedAt;
    const ownActivityAt = entry.updatedAt;
    const savedFailureAt = savedFailures.get(entry);
    if (savedFailureAt !== undefined) observe(entry, "failed");
    if (savedFailureAt !== undefined || entry.observedState === "failed")
      entry.failure = { at: savedFailureAt ?? ownActivityAt, seenKeys: [...entry.seenKeys] };
    if (!entry.children) return;
    for (const child of entry.children) rollup(child);
    entry.children.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const busy = rollupState(
      entry.children.map((child) =>
        child.observedState === "failed" ? null : child.observedState,
      ),
    );
    if (busy) observe(entry, busy);
    entry.childFailures = entry.children
      .flatMap((child) => [child.failure ?? [], child.childFailures ?? []].flat())
      .filter((failure) => failure.at >= ownActivityAt);
    entry.updatedAt = Math.max(entry.updatedAt, ...entry.children.map((child) => child.updatedAt));
    entry.durableActivityAt = Math.max(
      entry.durableActivityAt,
      ...entry.children.map((child) => child.durableActivityAt ?? 0),
    );
    entry.seenKeys.push(
      ...entry.children.flatMap((child) => (child.durableActivityAt ? child.seenKeys : [])),
    );
  };
  for (const terminal of terminals) {
    // A plain shell terminal is a workspace pane, not a conversation; only
    // coding-agent terminals belong in session history.
    if (terminal.status !== "running" || terminal.kind === "shell") continue;
    const linked = terminal.live_session_id ? liveEntries.get(terminal.live_session_id) : undefined;
    if (linked) {
      if (linked.kind === "native") linked.terminalId ??= terminal.id;
      continue;
    }
    const entry: ChatHistoryEntry = {
      kind: "terminal",
      terminal,
      terminalId: terminal.id,
      id: `terminal:${terminal.id}`,
      seenKeys: [`terminal:${terminal.id}`],
      title: terminal.name,
      provider: terminal.kind,
      updatedAt: timestamp(terminal.created_at),
    };
    entries.push(entry);
    keywords.set(entry.id, `${terminal.name} ${terminal.kind} ${terminal.cwd ?? ""}`);
  }
  const candidates = new Map<string, Set<ChatHistoryEntry>>();
  for (const [identity, entry] of identities) {
    const [, agent, id] = JSON.parse(identity) as [string | null, string, string];
    const key = runtimeKey(agent, id);
    const matches = candidates.get(key) ?? new Set<ChatHistoryEntry>();
    matches.add(entry);
    candidates.set(key, matches);
  }
  const archiveSources = new Map<string, Set<string>>();
  for (const session of archived) {
    const key = runtimeKey(session.agent, session.native_id);
    const sources = archiveSources.get(key) ?? new Set<string>();
    sources.add(session.source_id);
    archiveSources.set(key, sources);
  }
  for (const session of archived) {
    const key = runtimeKey(session.agent, session.native_id);
    const matches = candidates.get(key);
    // Archives lack execution-host identity. Merge only an unambiguous alias.
    const existing =
      matches?.size === 1 && archiveSources.get(key)?.size === 1 ? [...matches][0] : undefined;
    const date = timestamp(session.updated_at);
    const entry: ChatHistoryEntry = existing ?? {
      kind: "archive",
      session,
      id: `archive:${session.id}`,
      seenKeys: [`archive:${session.id}`],
      title: session.title || session.native_id,
      updatedAt: date,
    };
    if (!existing) entries.push(entry);
    else entry.seenKeys.push(`archive:${session.id}`);
    entry.provider ??= session.agent;
    if (session.automatic) entry.automatic = true;
    if (entry.projectId === undefined) entry.projectId = session.project_id;
    entry.updatedAt = Math.max(entry.updatedAt, date);
    if (entry.kind === "native" && entry.session.transcript_pending)
      entry.durableActivityAt = Math.max(entry.durableActivityAt ?? 0, date);
    const hit = session as ArchiveSession & { passages?: { snippet: string }[] };
    if (hit.passages?.length) entry.snippets = hit.passages.map((passage) => passage.snippet);
    // A full-text archive hit must still reveal its canonical conversation, even if the title differs.
    contentMatches.add(entry.id);
    keywords.set(
      entry.id,
      `${keywords.get(entry.id) ?? entry.title} ${session.title} ${session.agent}`,
    );
  }
  for (const entry of entries) {
    if (entry.projectId) continue;
    entry.projectId = projectForFolder(entryCwd(entry), projectFolders)?.id ?? entry.projectId;
  }
  for (const [child, parent] of parentOf) {
    if (!shellRuns.has(child) || (child.projectId ?? null) === (parent.projectId ?? null)) continue;
    child.startedBy = {
      id: parent.id,
      title: parent.title,
      projectId: parent.projectId,
      entry: parent,
    };
    if (!grouped) continue;
    parent.children = parent.children?.filter((item) => item !== child);
    if (!parent.children?.length) delete parent.children;
    nested.delete(child);
  }
  for (const entry of entries) if (!nested.has(entry)) rollup(entry);
  const keepSpawned = (entry: ChatHistoryEntry) => {
    if (!entry.children) return;
    const subagents = entry.children.filter((child) => !child.spawned);
    if (subagents.length) {
      entry.subagents = subagents.length;
      if (query.trim())
        keywords.set(
          entry.id,
          [entry, ...subagents.flatMap(withDescendants)]
            .map((item) => keywords.get(item.id) ?? item.title)
            .join(" "),
        );
    }
    entry.children = entry.children.filter((child) => child.spawned);
    for (const child of entry.children) keepSpawned(child);
    if (!entry.children.length) delete entry.children;
  };
  for (const entry of entries) if (!nested.has(entry)) keepSpawned(entry);
  // Scope after merging native aliases so they cannot reappear as regular chats.
  const heads = conversations && new Map(conversations.map((row) => [`chat:${row.id}`, row.title]));
  if (heads) {
    for (const entry of entries) {
      const title = heads.get(entry.id);
      if (!title) continue;
      entry.title = title;
      keywords.set(entry.id, `${title} ${keywords.get(entry.id) ?? ""}`);
      entry.children = entry.children?.filter((child) => heads.has(child.id));
    }
  }
  const inScope = (entry: ChatHistoryEntry) =>
    projectScope === "all" ||
    (projectScope === "unassigned" ? entry.projectId === null : entry.projectId === projectScope);
  if (query.trim()) {
    for (const entry of entries)
      entry.searchHit =
        contentMatches.has(entry.id) ||
        matches(keywords.get(entry.id) ?? entry.title) ||
        (grouped && matches(entryCwd(entry) ?? ""));
  }
  return entries
    .filter((entry) =>
      heads
        ? heads.has(entry.id)
        : !(entry.kind === "local" && entry.tab.thread?.assistant) &&
          !(entry.kind === "saved" && entry.thread.assistantId),
    )
    .filter((entry) => {
      if (!nested.has(entry)) return inScope(entry);
      if (projectScope === "all" || !inScope(entry)) return false;
      // A spawned session whose starter is in another project is a top-level row of its own scope.
      for (let at = entry; nested.has(at); ) {
        const parent = parentOf.get(at);
        if (!at.spawned || !parent || inScope(parent)) return false;
        at = parent;
      }
      return true;
    })
    .filter(
      (entry) => grouped || !query.trim() || withDescendants(entry).some((item) => item.searchHit),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** The row's provider: the live agent for discovered sessions, the tab or thread agent otherwise. */
export function entryAgent(entry: ChatHistoryEntry): string {
  if (entry.kind === "local") return entry.tab.config.agent;
  if (entry.kind === "saved") return entry.thread.agent || entry.provider || "";
  if (entry.kind === "terminal") return entry.terminal.kind;
  return entry.session.agent;
}

/** The row's state; finished activity this client has not seen reads Done until opened. */
export function historyEntryState(
  entry: ChatHistoryEntry,
  seen: SeenRecord,
  selected = false,
): AgentState {
  const tab = entry.kind === "local" ? entry.tab : null;
  const workingChildren =
    entry.kind === "local"
      ? (entry.tab.workingChildren ?? 0)
      : entry.kind === "saved"
        ? (entry.thread.workingChildren ?? 0)
        : 0;
  const waitingChildren =
    entry.kind === "local"
      ? (entry.tab.waitingChildren ?? 0)
      : entry.kind === "saved"
        ? (entry.thread.waitingChildren ?? 0)
        : 0;
  const own: AgentState = tab
    ? tab.permissions.length || tab.questions.length || waitingChildren > 0
      ? "needs-you"
      : hasUnsentMessage(tab)
        ? "not-sent"
        : tab.error
          ? "failed"
          : tab.streaming || workingChildren > 0
            ? "working"
            : tab.attention
              ? "done"
              : "idle"
    : entry.kind === "saved"
      ? waitingChildren > 0
        ? "needs-you"
        : entry.thread.running || workingChildren > 0
          ? "working"
          : "idle"
      : entry.kind === "native"
        ? liveSessionState(entry.session)
        : entry.kind === "terminal"
          ? "unknown"
          : "ended";
  let state = entry.observedState ? moreUrgent(own, entry.observedState) : own;
  if (entry.childFailures?.some((failure) => isUnseen(failure, seen)))
    state = moreUrgent(state, "needs-you");
  if (selected || entry.kind === "terminal" || entry.id.startsWith("draft:")) return state;
  return unseenState(
    state,
    entry.durableActivityAt ?? entry.updatedAt,
    lastSeen(seen, entry.seenKeys),
  );
}

const isUnseen = (failure: SessionFailure, seen: SeenRecord): boolean =>
  failure.at > lastSeen(seen, failure.seenKeys);

/** The state used by filters, counts and group order: a failure the user has seen no longer counts. */
export function countedState(
  entry: ChatHistoryEntry,
  state: AgentState,
  seen: SeenRecord,
  selected = false,
): AgentState {
  if (state !== "failed") return state;
  const unseen =
    (entry.kind === "local" && !!entry.tab.error && entry.tab.attention) ||
    [entry.failure ?? [], entry.childFailures ?? []]
      .flat()
      .some((failure) => isUnseen(failure, seen));
  return unseen && !selected ? state : "idle";
}

export function entryCwd(entry: ChatHistoryEntry): string | null {
  const cwd =
    entry.kind === "local"
      ? (entry.tab.thread?.cwd ?? entry.tab.workspace?.cwd)
      : entry.kind === "native"
        ? entry.session.cwd
        : entry.kind === "terminal"
          ? entry.terminal.cwd
          : entry.kind === "saved"
            ? entry.thread.cwd
            : entry.session.metadata.cwd;
  return cwd?.trim() || null;
}

export function folderProjectName(cwd: string, taken: string[]): string {
  const used = new Set(taken.map((name) => name.toLowerCase()));
  const slug = (value: string) =>
    value
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 90) || "project";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  const base = slug(parts[parts.length - 1] ?? "");
  const candidates = [base, slug(parts.slice(-2).join("-"))];
  for (let n = 2; n < 100; n++) candidates.push(`${base}-${n}`);
  return candidates.find((name) => !used.has(name.toLowerCase())) ?? `${base}-${Date.now()}`;
}

/** Count path suffixes once, including folders outside the visible batch. */
export function folderLabels(
  folders: readonly (string | null)[],
  projects: readonly string[] = [],
) {
  const suffixes = new Map<string, string[]>();
  const counts = new Map<string, number>();
  for (const path of new Set(folders)) {
    if (!path) continue;
    const parts = path.split(/[\\/]/).filter(Boolean);
    const tails = parts.map((_, index) => parts.slice(-index - 1).join("/"));
    suffixes.set(path, tails);
    for (const tail of tails) counts.set(tail, (counts.get(tail) ?? 0) + 1);
  }
  const taken = new Set(projects.map((name) => name.toLowerCase()));
  const labels = new Map<string | null, string>([[null, "Unassigned"]]);
  for (const [path, tails] of suffixes) {
    labels.set(
      path,
      tails.find((tail) => counts.get(tail) === 1 && !taken.has(tail.toLowerCase())) ?? path,
    );
  }
  return labels;
}

export function folderLocation(entry: ChatHistoryEntry) {
  const cwd = entryCwd(entry);
  const host =
    entry.kind === "native"
      ? entry.session.host
      : entry.kind === "local"
        ? (entry.tab.thread?.host ?? entry.tab.workspace?.host)
        : entry.kind === "saved"
          ? entry.thread.host
          : null;
  return {
    cwd,
    host: cwd ? host || null : null,
    key: cwd ? JSON.stringify([host || null, normalizedProjectPath(cwd)]) : "",
  };
}
