import { nativeChatAgent } from "@orcai/core/chat";
import { projectForFolder } from "@orcai/core/project-path";
import type { ArchiveSession } from "@orcai/core/session-archive";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ApiError, api } from "@/api/client";
import { AssistantSessionContext } from "@/components/AssistantSessions";
import { useLeaveAssistantView } from "@/hooks/useAssistantView";
import { useChat } from "@/hooks/useChat";
import { useHumanRequests } from "@/hooks/useHumanRequests";
import { useProjects } from "@/hooks/useProjects";
import { type SessionHomeNav, useSessionHome } from "@/hooks/useSessionHome";
import { useSessionSeen } from "@/hooks/useSessionSeen";
import { useSessionSearch, useUpdateLiveSession } from "@/hooks/useSessions";
import { useSsh } from "@/hooks/useSsh";
import { useStableOrder } from "@/hooks/useStableOrder";
import { type AgentState, moreUrgent } from "@/lib/agent-state";
import {
  type ChatHistoryEntry,
  chatHistoryList,
  countedState,
  entryAgent,
  folderLabels,
  folderLocation,
  folderProjectName,
  historyEntryState,
  type SessionStarter,
  withDescendants,
} from "@/lib/chat-history-list";
import { resolveAgentId } from "@/lib/composer-chips";
import {
  filterCounts,
  matchesFilter,
  needsUser,
  onSessionFilterChange,
  parseFilter,
  SESSION_FILTER_KEY,
  type SessionFilter,
} from "@/lib/session-filter";
import { sessionHomeSearch } from "@/lib/session-home";
import { markSeen } from "@/lib/session-seen";
import { pendingRequestsForSession } from "@/lib/snooze";
import { terminalPath } from "@/lib/terminal-links";
import { useTerminals } from "@/lib/terminals";

const FILTER_KEY = SESSION_FILTER_KEY;
const SORT_KEY = "orc_chat_history_sort";
const DEEP_KEY = "orc_chat_history_deep";
const AGENT_KEY = "orc_chat_history_agent";
const HIDDEN_KEY = "orc_chat_history_hidden";
// v2: per-project grouping became the default; the old key only records the
// previous default, so it must not override the new one.
const SECTION_KEY = "orc_chat_history_section_v2";
export const UNASSIGNED_SECTION = "__unassigned__";

const GROUP_BATCH = 6;
function useGroupWindow(context: string) {
  const initial = {
    context,
    limit: GROUP_BATCH,
    rows: {} as Record<string, number>,
    toggles: {} as Record<string, boolean>,
  };
  const [state, setState] = useState(initial);
  if (state.context !== context) setState(initial);
  return {
    limit: state.limit,
    showMoreGroups: () => setState({ ...state, limit: state.limit + GROUP_BATCH }),
    compactGroups:
      state.limit > GROUP_BATCH ? () => setState({ ...state, limit: GROUP_BATCH }) : undefined,
    rowLimit: (key: string) => state.rows[key] ?? 50,
    moreRows: (key: string) =>
      setState({ ...state, rows: { ...state.rows, [key]: (state.rows[key] ?? 50) + 50 } }),
    toggles: state.toggles,
    toggle: (key: string, expanded: boolean) =>
      setState({
        ...state,
        toggles: { ...state.toggles, [key]: !(state.toggles[key] ?? expanded) },
      }),
  };
}

type SessionGroup = {
  key: string;
  project?: { id: string; name: string; scope?: string | null };
  cwd: string | null;
  host?: string | null;
  label: string;
  rows: ChatHistoryEntry[];
  latest: number;
  rank: number;
  attention: number;
};

export type SessionSection = "projects" | "recents";
export type SessionSort = "active-desc" | "active-asc" | "agent";
export const SESSION_SORTS: readonly SessionSort[] = ["active-desc", "active-asc", "agent"];
export const SESSION_SORT_LABELS: Record<SessionSort, string> = {
  "active-desc": "Last active: newest",
  "active-asc": "Last active: oldest",
  agent: "Agent",
};

function storedFilter(): SessionFilter {
  try {
    return parseFilter(localStorage.getItem(FILTER_KEY));
  } catch {
    return "all";
  }
}

function storedSort(): SessionSort {
  try {
    const value = localStorage.getItem(SORT_KEY);
    return value === "active-asc" || value === "agent" ? value : "active-desc";
  } catch {
    return "active-desc";
  }
}

function storedFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function storedAgent(): string {
  try {
    return localStorage.getItem(AGENT_KEY) ?? "";
  } catch {
    return "";
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function storedSection(): SessionSection {
  try {
    return localStorage.getItem(SECTION_KEY) === "projects" ? "projects" : "recents";
  } catch {
    return "recents";
  }
}

/** Shared session-history model: the desktop picker and the phone Sessions page
 *  render the same queries, filters, ordering and selection behavior. */
export function useSessionHistory({
  enabled = true,
  docked = false,
  rail = false,
  forceOpen = false,
  home,
}: {
  enabled?: boolean;
  docked?: boolean;
  rail?: boolean;
  /** Mounted surfaces (the phone page) fetch even before the URL settles. */
  forceOpen?: boolean;
  home?: SessionHomeNav;
}) {
  const chat = useChat();
  const updateSession = useUpdateLiveSession();
  const leaveAssistant = useLeaveAssistantView();
  const navigate = useNavigate();
  const location = useLocation();
  const { terminals } = useTerminals();
  const assistant = useContext(AssistantSessionContext);
  const projectScope = assistant ? (chat.thread?.projectId ?? "all") : chat.projectScope;
  const navigation = useSessionHome();
  const [localOpen, setLocalOpen] = useState(false);
  const setOpen = (next: boolean) => (home ? home.go({ listOpen: next }) : setLocalOpen(next));
  const open = enabled && (forceOpen || docked || rail || (home ? home.listOpen : localOpen));
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(50);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // All statuses: sessions can belong to archived/paused projects and must stay reachable.
  const projectsQuery = useProjects();
  const { data: projects, isLoading: projectsLoading, error: projectsError } = projectsQuery;
  const { data: ssh } = useSsh();
  const [section, setSection] = useState<SessionSection>(storedSection);
  const [expandedProjects, setExpandedProjects] = useState<string[]>(() => {
    try {
      const ids: unknown = JSON.parse(
        localStorage.getItem("orc_expanded_session_projects") ?? "[]",
      );
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(
    () =>
      store(
        "orc_expanded_session_projects",
        JSON.stringify(expandedProjects.filter((id) => !id.startsWith(UNASSIGNED_SECTION))),
      ),
    [expandedProjects],
  );
  const [adoptFolder, setAdoptFolder] = useState<{ cwd: string; name: string } | null>(null);
  const [deep, setDeepState] = useState(() => storedFlag(DEEP_KEY));
  const [agentFilter, setAgentFilterState] = useState(storedAgent);
  const [sort, setSortState] = useState<SessionSort>(storedSort);
  const [includeHidden, setIncludeHiddenState] = useState(() => storedFlag(HIDDEN_KEY));
  const chooseSection = (next: SessionSection) => {
    setSection(next);
    try {
      localStorage.setItem(SECTION_KEY, next);
    } catch {}
  };
  const setDeep = (next: boolean) => {
    setDeepState(next);
    setVisibleCount(50);
    store(DEEP_KEY, next ? "1" : "0");
  };
  const setAgentFilter = (next: string) => {
    setAgentFilterState(next);
    setVisibleCount(50);
    store(AGENT_KEY, next);
  };
  const setSort = (next: SessionSort) => {
    setSortState(next);
    setVisibleCount(50);
    store(SORT_KEY, next);
  };
  const setIncludeHidden = (next: boolean) => {
    setIncludeHiddenState(next);
    setVisibleCount(50);
    store(HIDDEN_KEY, next ? "1" : "0");
  };

  const [selectedArchive, setSelectedArchive] = useState<ArchiveSession | null>(null);
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [commit, setCommit] = useState("");
  const [subdirectory, setSubdirectory] = useState("");
  const conversations = useQuery({
    queryKey: ["sessions", "conversations", assistant?.instance],
    queryFn: () => (assistant ? api.agentInstances.conversations(assistant.instance) : []),
    enabled: open && !!assistant,
  });
  const threads = useQuery({
    queryKey: ["chat-threads", open, includeHidden],
    queryFn: () => api.chat.list(includeHidden),
    enabled: open,
    staleTime: 0,
  });
  const live = useQuery({
    queryKey: ["chat-resume-sessions", open, projectScope, includeHidden],
    queryFn: () =>
      api.sessions.live({
        active: false,
        include_children: true,
        limit: 5000,
        ...(includeHidden ? { include_hidden: true } : {}),
        ...(projectScope === "all" ? {} : { project_id: projectScope }),
      }),
    enabled: open,
    staleTime: 0,
  });
  // Transcript and archive search read the whole store on the server, so wait
  // for a pause in typing instead of searching on every keystroke.
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  const deepSearching = deep && search.trim().length >= 2;
  // Content search across transcripts (ripgrep) so a phrase inside a conversation finds its row.
  const contentSearch = useSessionSearch(
    deepSearching ? debouncedSearch : "",
    "",
    projectScope === "all" ? undefined : projectScope,
    includeHidden,
  );
  const archive = useQuery({
    queryKey: ["chat-resume-archive", debouncedSearch, projectScope, deep],
    queryFn: () =>
      api.sessions.archive({
        q: debouncedSearch,
        mode: deep ? "auto" : "lexical",
        limit: 30,
        ...(projectScope === "all" ? {} : { project_id: projectScope }),
      }),
    enabled: open,
    placeholderData: keepPreviousData,
  });
  const [refreshingSessions, setRefreshingSessions] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const refreshSessions = async () => {
    setRefreshingSessions(true);
    setRefreshError("");
    try {
      // Ask the server to re-import native sessions first; watching covers most
      // agents, but a forced sync also catches external stores immediately.
      try {
        await api.sessions.sync();
      } catch (cause) {
        // Keep refreshing the lists even when the forced sync fails; a silent
        // no-op would look like the click did nothing.
        setRefreshError(cause instanceof Error ? cause.message : "Sessions could not be synced.");
      }
      await Promise.all([
        assistant && conversations.refetch(),
        threads.refetch(),
        live.refetch(),
        archive.refetch(),
        contentSearch.refetch(),
        projectsQuery.refetch(),
      ]);
    } finally {
      groupOrder.apply();
      stable.apply();
      setRefreshingSessions(false);
    }
  };
  async function select(
    load: () => ReturnType<typeof api.chat.get>,
    projectId?: string | null,
    opened?: ChatHistoryEntry,
  ) {
    setPending(true);
    setError("");
    try {
      const thread = await load();
      leaveAssistant();
      chat.openThread(thread, { projectId });
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Session could not be opened.");
    } finally {
      if (opened) markSeen(opened.seenKeys, Math.max(Date.now(), opened.updatedAt));
      setPending(false);
    }
  }
  const seen = useSessionSeen();
  const [filter, setFilterState] = useState<SessionFilter>(storedFilter);
  const setFilter = (next: SessionFilter) => {
    setFilterState(next);
    setVisibleCount(50);
    try {
      localStorage.setItem(FILTER_KEY, next);
    } catch {}
  };
  // A palette command can set the filter while this list is already mounted.
  useEffect(
    () =>
      onSessionFilterChange((next) => {
        setFilterState(next);
        setVisibleCount(50);
      }),
    [],
  );
  // Folder matching stays limited to active projects; grouping resolves names for all statuses.
  const activeProjects = (projects ?? []).filter((project) => project.status === "active");
  const listedTabs = includeHidden ? chat.tabs : chat.tabs.filter((tab) => !tab.hidden);
  const entries = chatHistoryList(
    listedTabs,
    threads.data?.threads ?? [],
    deepSearching ? (contentSearch.data?.hits ?? []) : (live.data?.sessions ?? []),
    archive.data?.sessions.filter((session) => includeHidden || !session.hidden) ?? [],
    search,
    projectScope,
    terminals,
    activeProjects,
    assistant ? (conversations.data ?? []) : undefined,
    section === "projects",
  );
  /** Display and filter by the coding agent, so Cursor CLI and Cursor IDE are one choice. */
  const agentOf = (entry: ChatHistoryEntry): string => {
    const raw = entryAgent(entry);
    return resolveAgentId(raw) ?? raw;
  };
  const visibleEntries = entries.flatMap(withDescendants);
  const agentOptions = [
    ...new Set(visibleEntries.map(agentOf).concat(agentFilter).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  const matchingBranches = (rows: ChatHistoryEntry[], requireHit: boolean): ChatHistoryEntry[] =>
    rows.flatMap((row) => {
      const children = row.children && matchingBranches(row.children, requireHit);
      const match = agentOf(row) === agentFilter && (!requireHit || row.searchHit);
      if (!match && !children?.length) return [];
      return row.children ? [{ ...row, children }] : [row];
    });
  const scopedEntries = agentFilter
    ? matchingBranches(entries, section === "recents" && !!search.trim())
    : entries;
  const orderedEntries = [...scopedEntries].sort((a, b) => {
    if (sort === "agent" && !agentFilter)
      return (
        agentOf(a).localeCompare(agentOf(b)) ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id)
      );
    const compared = a.updatedAt - b.updatedAt || a.id.localeCompare(b.id);
    return sort === "active-asc" ? compared : -compared;
  });
  /** The draft or saved thread the conversation pane is showing. */
  const activeTab = chat.tabs.find((tab) => tab.key === chat.activeKey);
  const selectedChatId = activeTab?.thread
    ? `chat:${activeTab.thread.id}`
    : activeTab
      ? `draft:${activeTab.key}`
      : null;
  const isSelected = (entry: ChatHistoryEntry) => {
    // The URL names whatever the chat page renders: a terminal, the read-only
    // viewer, or the open conversation.
    if (home?.terminalId) return entry.terminalId === home.terminalId;
    if (home?.viewId) return entry.seenKeys.includes(`native:${home.viewId}`);
    return entry.id === selectedChatId;
  };
  const humanRequests = useHumanRequests();
  const hasPendingRequest = (entry: ChatHistoryEntry) => {
    if (!humanRequests.data?.length) return false;
    if (entry.kind === "local" && entry.tab.thread)
      return (
        pendingRequestsForSession(humanRequests.data, {
          threadId: entry.tab.thread.id,
          sourceId: entry.tab.thread.sourceId,
          runtimeId: entry.tab.thread.runtimeId,
          backend: entry.tab.thread.backend,
          host: entry.tab.thread.host,
        }).length > 0
      );
    if (entry.kind === "saved")
      return (
        pendingRequestsForSession(humanRequests.data, {
          threadId: entry.thread.id,
          sourceId: entry.thread.sourceId,
          backend: entry.thread.agent || entry.provider,
        }).length > 0
      );
    if (entry.kind === "native")
      return (
        pendingRequestsForSession(humanRequests.data, {
          sourceId: entry.session.id,
          runtimeId: entry.session.session_id,
          backend: entry.session.agent,
          host: entry.session.host,
        }).length > 0
      );
    return false;
  };
  const states = new Map(
    scopedEntries.flatMap(withDescendants).map((entry) => {
      const base = historyEntryState(entry, seen, isSelected(entry));
      return [entry.id, hasPendingRequest(entry) ? moreUrgent(base, "needs-you") : base] as const;
    }),
  );
  const countedStates = new Map(
    scopedEntries
      .flatMap(withDescendants)
      .map((entry) => [
        entry.id,
        countedState(entry, states.get(entry.id) ?? "idle", seen, isSelected(entry)),
      ]),
  );
  const countedStateOf = (entry: ChatHistoryEntry): AgentState =>
    countedStates.get(entry.id) ?? "idle";
  const query = section === "projects" ? search.trim().toLowerCase() : "";
  const matchesStatus = (entry: ChatHistoryEntry) =>
    matchesFilter(countedStateOf(entry), filter) || withDescendants(entry).some(isSelected);
  // Group name hits must contribute to status totals before applying the chosen filter.
  const listed = query ? orderedEntries : orderedEntries.filter(matchesStatus);
  const byId = new Map(
    listed.flatMap((entry) => {
      const source =
        entry.kind === "local"
          ? entry.tab.thread?.sourceId
          : entry.kind === "saved"
            ? entry.thread.sourceId
            : null;
      return [
        ...(source ? [[`native:${source}`, entry] as const] : []),
        [entry.id, entry] as const,
      ];
    }),
  );
  const loading =
    conversations.isLoading ||
    threads.isLoading ||
    live.isLoading ||
    archive.isLoading ||
    projectsLoading ||
    (deepSearching && contentSearch.isLoading);
  const stable = useStableOrder({
    items: listed,
    appendNew: section === "projects",
    id: (entry) => entry.id,
    version: (entry) => String(entry.updatedAt),
    lookup: (id) => byId.get(id),
    resetKey: `${section}\n${assistant?.instance ?? ""}\n${filter}\n${search}\n${projectScope}\n${sort}\n${agentFilter}\n${deep}\n${includeHidden}`,
    loading,
  });
  const shown = stable.items.slice(0, visibleCount);
  const agentGroups: { agent: string; rows: ChatHistoryEntry[] }[] = [];
  if (sort === "agent") {
    for (const entry of shown) {
      const agent = agentFilter || agentOf(entry);
      const group = agentGroups[agentGroups.length - 1];
      if (group?.agent === agent) group.rows.push(entry);
      else agentGroups.push({ agent, rows: [entry] });
    }
  }
  const projectById = new Map((projects ?? []).map((project) => [project.id, project]));
  const groups = new Map<string, SessionGroup>();
  const addProject = (project: NonNullable<SessionGroup["project"]>) => {
    const group: SessionGroup = {
      key: project.id,
      project,
      cwd: null,
      label: project.name,
      rows: [],
      latest: 0,
      rank: 4,
      attention: 0,
    };
    groups.set(group.key, group);
    return group;
  };
  if (section === "projects" && filter === "all" && !agentFilter) {
    for (const project of activeProjects) {
      if (projectScope === "all" || project.id === projectScope) addProject(project);
    }
  }
  const folders: SessionGroup[] = [];
  if (section === "projects") {
    for (const entry of stable.items) {
      const project = entry.projectId ? projectById.get(entry.projectId) : undefined;
      if (project) {
        (groups.get(project.id) ?? addProject(project)).rows.push(entry);
        continue;
      }
      const { cwd, host, key: location } = folderLocation(entry);
      const key = UNASSIGNED_SECTION + location;
      let group = groups.get(key);
      if (!group) {
        group = { key, cwd, host, label: "", rows: [], latest: 0, rank: 4, attention: 0 };
        groups.set(key, group);
        folders.push(group);
      }
      group.rows.push(entry);
    }
  }
  const labels = folderLabels(
    folders.map((folder) => folder.cwd),
    [...groups.values()].filter((group) => group.project).map((group) => group.label),
  );
  for (const folder of folders) {
    const label = labels.get(folder.cwd) ?? "Unassigned";
    folder.label = folder.host ? `${label} · ${folder.host}` : label;
  }
  const ranked: SessionGroup[] = [];
  const matchingStates: AgentState[] = [];
  let activeGroup = "";
  let activeRow = "";
  for (const group of groups.values()) {
    const nameHit =
      group.label.toLowerCase().includes(query) ||
      group.project?.scope?.toLowerCase().includes(query);
    if (query) {
      if (!nameHit && agentFilter) group.rows = matchingBranches(group.rows, true);
      group.rows = group.rows.filter((row) => {
        if (!nameHit && !agentFilter && !withDescendants(row).some((item) => item.searchHit))
          return false;
        const state = countedStateOf(row);
        matchingStates.push(state);
        return matchesFilter(state, filter);
      });
    }
    if (!group.rows.length && (!nameHit || filter !== "all")) {
      groups.delete(group.key);
      continue;
    }
    for (const row of group.rows) {
      const state = countedStateOf(row);
      const selected = withDescendants(row).some(isSelected);
      if (selected) {
        activeGroup = group.key;
        activeRow = row.id;
      }
      if (needsUser(state)) group.attention++;
      group.rank = Math.min(
        group.rank,
        selected ? 0 : needsUser(state) ? 1 : state === "working" ? 2 : 3,
      );
      group.latest = Math.max(group.latest, row.updatedAt);
    }
    ranked.push(group);
  }
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      b.latest - a.latest ||
      a.label.localeCompare(b.label) ||
      a.key.localeCompare(b.key),
  );
  const contextKey = JSON.stringify([
    assistant?.instance,
    projectScope,
    filter,
    agentFilter,
    includeHidden,
    deep,
    sort,
    section,
  ]);
  const groupOrder = useStableOrder({
    items: ranked,
    appendNew: true,
    id: (group) => group.key,
    version: (group) => String(group.rank),
    lookup: (key) => groups.get(key),
    resetKey: JSON.stringify([contextKey, open, query, activeGroup]),
    loading,
  });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef<{ context: string; top: number } | null>(null);
  const searching = !!query;
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (searching) scroller.scrollTop = 0;
    else if (savedScroll.current) {
      if (savedScroll.current.context === contextKey) scroller.scrollTop = savedScroll.current.top;
      savedScroll.current = null;
    }
  }, [searching, contextKey]);
  const normalWindow = useGroupWindow(contextKey);
  const searchWindow = useGroupWindow(JSON.stringify([contextKey, query]));
  const filteringGroups = !!query || !!agentFilter;
  const windowState = filteringGroups ? searchWindow : normalWindow;
  const expandMatch = (key: string) =>
    ranked.length === 1 ||
    (!!agentFilter && !!groups.get(key)?.rows.some((row) => row.children?.length));
  const visibleGroups = groupOrder.items.slice(0, windowState.limit);
  const hidden = groupOrder.items.slice(windowState.limit);
  const selectionKey = JSON.stringify([activeGroup, activeRow]);
  const autoExpanded = useRef("");
  useEffect(() => {
    if (!open || section !== "projects") autoExpanded.current = "";
    else if (!filteringGroups && activeGroup && autoExpanded.current !== selectionKey) {
      autoExpanded.current = selectionKey;
      setExpandedProjects((ids) => (ids.includes(activeGroup) ? ids : [...ids, activeGroup]));
    }
  }, [open, section, filteringGroups, activeGroup, selectionKey]);
  const active = visibleEntries.find(
    (entry) => entry.kind === "local" && entry.tab.key === chat.activeKey,
  );
  const activeKeys = active?.seenKeys.join("\n") ?? "";
  const activeUpdated = active?.updatedAt ?? 0;
  useEffect(() => {
    if (!activeKeys) return;
    const keys = activeKeys.split("\n");
    markSeen(keys, Math.max(Date.now(), activeUpdated));
    return () => markSeen(keys);
  }, [activeKeys, activeUpdated]);
  const selectEntry = (entry: ChatHistoryEntry) => {
    if (assistant) {
      const threadId =
        entry.kind === "local"
          ? entry.tab.thread?.id
          : entry.kind === "saved"
            ? entry.thread.id
            : undefined;
      if (threadId) assistant.choose({ action: "resume", threadId }, () => setOpen(false));
      return;
    }
    const terminalId = home || entry.kind === "terminal" ? entry.terminalId : undefined;
    if (
      terminalId ||
      !(entry.kind === "saved" || (entry.kind === "native" && nativeChatAgent(entry.session.agent)))
    )
      markSeen(entry.seenKeys, Math.max(Date.now(), entry.updatedAt));
    if (terminalId) {
      setOpen(false);
      if (home) home.go({ terminalId });
      else navigate(terminalPath(terminalId));
    } else if (entry.kind === "local") {
      leaveAssistant();
      chat.selectTab(entry.tab.key);
      home?.go({ terminalId: null }, { chatThread: entry.tab.thread?.id });
      setOpen(false);
    } else if (entry.kind === "saved") {
      if (home) {
        leaveAssistant();
        home.go({ terminalId: null }, { chatThread: entry.thread.id });
        setOpen(false);
      } else void select(() => api.chat.open(entry.thread.id), entry.projectId, entry);
    } else if (entry.kind === "native") {
      if (!nativeChatAgent(entry.session.agent)) {
        if (!home) {
          navigate(`/chat${sessionHomeSearch(location.search, { viewId: entry.session.id })}`);
          return;
        }
        leaveAssistant();
        navigation.go({
          viewId: entry.session.id,
          terminalId: null,
          liveId: null,
          listOpen: false,
        });
        return;
      }
      home?.go({ terminalId: null });
      void select(() => api.chat.resume(entry.session.id), entry.projectId, entry);
    } else if (entry.kind === "archive") {
      const session = entry.session;
      setSelectedArchive(session);
      setRepository(session.metadata.repository ?? "");
      setBranch(session.metadata.branch ?? "");
      setCommit(session.metadata.commit ?? "");
      setSubdirectory(session.metadata.subdirectory ?? "");
      setError("");
    }
  };
  const openStarter = (starter: SessionStarter) => {
    if (starter.entry) return selectEntry(starter.entry);
    home?.go({ terminalId: null });
    void select(() => api.chat.resume(starter.id.replace(/^native:/, "")), starter.projectId);
  };
  const removeEntry = async (entry: ChatHistoryEntry) => {
    if (entry.kind !== "local") return;
    const tab = entry.tab;
    setPending(true);
    setError("");
    try {
      if (tab.thread) {
        try {
          await updateSession.mutateAsync({ id: tab.thread.id, hidden: true });
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
        }
      }
      chat.closeTab(tab.key);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Session could not be removed.");
    } finally {
      setPending(false);
    }
  };
  const newProjectSession = (project: { id: string; scope?: string | null }) => {
    if (assistant) return newSession();
    leaveAssistant();
    chat.newTab({
      projectId: project.id,
      fresh: true,
      ...(project.scope?.trim()
        ? { workspace: { cwd: project.scope, host: ssh?.host ?? null, worktree: false } }
        : {}),
    });
    home?.go({ terminalId: null }, { chatThread: null });
    setOpen(false);
  };
  const projectFromFolder = (cwd: string) => {
    // Reuse a project that already owns this folder instead of creating a duplicate.
    const existing = projectForFolder(cwd, projects ?? []);
    if (existing) {
      setExpandedProjects((ids) => (ids.includes(existing.id) ? ids : [...ids, existing.id]));
      setError("");
      return;
    }
    // Otherwise open the new-project dialog prefilled with the folder, so creating
    // a project is an explicit, editable step rather than a silent duplicate.
    setAdoptFolder({
      cwd,
      name: folderProjectName(
        cwd,
        (projects ?? []).map((project) => project.name),
      ),
    });
  };
  const newSession = () => {
    if (assistant) return assistant.choose({ action: "new" }, () => setOpen(false));
    leaveAssistant();
    chat.newTab();
    home?.go({ terminalId: null }, { chatThread: null });
    setOpen(false);
  };
  const stateOf = (entry: ChatHistoryEntry): AgentState => states.get(entry.id) ?? "idle";
  const listError =
    error ||
    refreshError ||
    assistant?.error ||
    conversations.error?.message ||
    threads.error?.message ||
    live.error?.message ||
    archive.error?.message ||
    (deepSearching ? contentSearch.error?.message : undefined) ||
    projectsError?.message ||
    "";
  return {
    chat,
    home,
    open,
    setOpen,
    search,
    setSearch: (value: string) => {
      // Read before React shortens the list and the browser clamps scrollTop.
      if (section === "projects" && !query && value.trim()) {
        savedScroll.current = {
          context: contextKey,
          top: scrollerRef.current?.scrollTop ?? 0,
        };
      }
      setSearch(value);
      setVisibleCount(50);
    },
    visibleCount,
    loadMore: () => setVisibleCount((count) => count + 50),
    hasMore: section === "recents" && stable.items.length > visibleCount,
    attention: chat.tabs.filter(
      (tab) =>
        tab.key !== chat.activeKey &&
        tab.thread?.assistant?.id === assistant?.instance &&
        (tab.permissions.length || tab.questions.length || tab.attention || tab.error),
    ).length,
    compactTrigger: !!assistant,
    pending: pending || !!assistant?.disabled,
    error,
    setError,
    listError,
    deep,
    setDeep,
    deepSearching,
    searchMeta: deepSearching
      ? { rg: contentSearch.data?.rg ?? false, ms: contentSearch.data?.ms ?? 0 }
      : null,
    agentFilter,
    setAgentFilter,
    agentOptions,
    sort,
    setSort,
    includeHidden,
    setIncludeHidden,
    agentGroups,
    section,
    chooseSection,
    groupProps: groupOrder.listProps,
    scrollerRef,
    visibleGroups,
    hiddenCount: hidden.length,
    hiddenAttention: hidden.filter((group) => group.attention).length,
    showMoreGroups: windowState.showMoreGroups,
    compactGroups: windowState.compactGroups,
    moreRows: windowState.moreRows,
    rowLimit: windowState.rowLimit,
    groupExpanded: (key: string) =>
      filteringGroups
        ? (windowState.toggles[key] ?? expandMatch(key))
        : expandedProjects.includes(key),
    toggleProject: (id: string) => {
      if (filteringGroups) windowState.toggle(id, expandMatch(id));
      else
        setExpandedProjects((ids) =>
          ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id],
        );
    },
    projects,
    projectsLoading,
    threads,
    live,
    archive,
    refreshingSessions,
    refreshSessions,
    filter,
    setFilter,
    counts: filterCounts(query ? matchingStates : scopedEntries.map(countedStateOf)),
    entries,
    states,
    stateOf,
    countedStateOf,
    isSelected,
    stable: {
      ...stable,
      pending: Math.max(stable.pending, groupOrder.pending),
      apply: () => {
        stable.apply();
        groupOrder.apply();
      },
    },
    shown,
    projectById,
    projectFromFolder,
    adoptFolder,
    closeAdopt: () => setAdoptFolder(null),
    expandProject: (id: string) =>
      setExpandedProjects((ids) => (ids.includes(id) ? ids : [...ids, id])),
    loading,
    selectEntry,
    openStarter,
    removeEntry,
    select,
    newProjectSession,
    newSession,
    selectedArchive,
    setSelectedArchive,
    repository,
    setRepository,
    branch,
    setBranch,
    commit,
    setCommit,
    subdirectory,
    setSubdirectory,
  };
}

export type SessionHistory = ReturnType<typeof useSessionHistory>;
