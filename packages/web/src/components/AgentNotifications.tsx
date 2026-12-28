import type { HumanRequest, HumanRequestSnoozeInput } from "@orcai/core/human-requests";
import {
  isAssistantResult,
  isJobRun,
  notificationGroup,
  type OrcNotification,
} from "@orcai/core/notifications";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  BellRing,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  MoreHorizontal,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import { RequestCard, type RequestDraft } from "@/components/RequestCard";
import { SnoozeMenu } from "@/components/SnoozeMenu";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useActiveLiveSessionsSummary } from "@/hooks/useActiveLiveSessions";
import { CHAT_THREAD_PARAM, SIDE_CHAT_THREAD_PARAM, useChatSurfaces } from "@/hooks/useChat";
import { useHumanRequests } from "@/hooks/useHumanRequests";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { useProjects } from "@/hooks/useProjects";
import { useResourceFallback } from "@/hooks/useResourceFallback";
import { desktopBridge } from "@/lib/desktop-bridge";
import { NotificationFeed, notificationInView } from "@/lib/notification-feed";
import {
  getNotificationPrefs,
  playNeedsYouSound,
  setNotificationPrefs,
  unlockNotificationSound,
  useNotificationPrefs,
} from "@/lib/notification-sound";
import { formatRelative } from "@/lib/relative-time";
import { sessionPath } from "@/lib/session-links";
import { formatSnoozeUntil } from "@/lib/snooze";
import { cn } from "@/lib/utils";

export const FOCUS_NOTIFICATIONS_EVENT = "orc-focus-notifications";
export const NOTIFICATIONS_SHORTCUT = "Alt+N";
const PAGE_SIZE = 50;
const GROUP_MODE_KEY = "orc_notifications_group_mode";
const labels: Record<string, string> = {
  "human.request": "Human request",
  "agent.question": "Question",
  "agent.approval": "Approval",
  "agent.finished": "Agent finished",
  "agent.failed": "Agent failed",
  "monitor.finished": "Monitor update",
  "monitor.failed": "Monitor needs attention",
  "job.finished": "Job finished",
  "job.failed": "Job failed",
};

/** Job successes and failures keep separate popups, so a success never replaces a failure. */
function popupGroup(item: OrcNotification): string {
  return isJobRun(item) ? `${notificationGroup(item)}#${item.type}` : notificationGroup(item);
}

type Center = {
  unread: number;
  /** Increments once per delivered notification burst; the bell jumps on each. */
  pulse: number;
  expanded: boolean;
  anchor: HTMLElement | null;
  show: (anchor: HTMLElement) => void;
  close: () => void;
  phone: boolean;
  items: OrcNotification[];
  snoozed: OrcNotification[];
  requests: HumanRequest[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
  showRead: boolean;
  toggleShowRead: () => void;
  needsYou: boolean;
  toggleNeedsYou: () => void;
  selected: string | null;
  setSelected: (id: string | null) => void;
  drafts: Record<string, RequestDraft>;
  onDraft: (id: string, update: Partial<RequestDraft>) => void;
  busy: boolean;
  mutationError: string | null;
  setRead: (ids: string[], read: boolean) => void;
  dismiss: (ids: string[]) => void;
  snoozeRequest: (
    id: string,
    version: number,
    choice: Omit<HumanRequestSnoozeInput, "version">,
  ) => void;
  unsnoozeRequest: (id: string, version?: number) => void;
  markAllRead: () => void;
  markAllBusy: boolean;
  hasNextPage: boolean;
  fetchingNextPage: boolean;
  fetchNextPage: () => void;
  openItem: (item: OrcNotification) => void;
};
const CenterContext = createContext<Center | null>(null);

export function useNotificationCenter(): Center {
  const center = useContext(CenterContext);
  if (!center) throw new Error("useNotificationCenter must be used inside AgentNotifications");
  return center;
}

function menuPlace({ pathname, search }: { pathname: string; search: string }): string {
  const params = new URLSearchParams(search);
  params.delete("project");
  params.delete(CHAT_THREAD_PARAM);
  params.delete(SIDE_CHAT_THREAD_PARAM);
  return `${pathname}?${params}`;
}

export function notificationsPath(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("chat");
  params.delete(CHAT_THREAD_PARAM);
  params.delete(SIDE_CHAT_THREAD_PARAM);
  params.delete("notifications");
  return `/notifications?${params}`;
}

export function AgentNotifications({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const phone = !useBreakpoint("md");
  const desktopViewport = useBreakpoint("xl");
  const { page: pageTab, side: sideTab, projectScope } = useChatSurfaces();
  const requests = useHumanRequests();
  const summary = useActiveLiveSessionsSummary();
  const viewParams = new URLSearchParams(location.search);
  const pageOpen = location.pathname === "/chat" || viewParams.get("chat") === "full";
  const sideOpen = desktopViewport && viewParams.get("chat") === "open";
  const viewedSessionId = pageOpen
    ? (viewParams.get("sessionLive") ??
      viewParams.get("sessionView") ??
      pageTab.thread?.sourceId ??
      null)
    : null;
  const viewedSideSessionId = sideOpen ? (sideTab.thread?.sourceId ?? null) : null;
  const viewedSession = useQuery({
    queryKey: ["sessions", "live-one", viewedSessionId],
    queryFn: () => api.sessions.liveOne(viewedSessionId as string),
    enabled: !!viewedSessionId,
    retry: false,
  }).data;
  const viewedSideSession = useQuery({
    queryKey: ["sessions", "live-one", viewedSideSessionId],
    queryFn: () => api.sessions.liveOne(viewedSideSessionId as string),
    enabled: !!viewedSideSessionId && viewedSideSessionId !== viewedSessionId,
    retry: false,
  }).data;
  const sessions = useMemo(() => {
    const extra = [viewedSession, viewedSideSession].filter(
      (session): session is NonNullable<typeof session> => Boolean(session),
    );
    return extra.length ? [...extra, ...(summary.data?.sessions ?? [])] : summary.data?.sessions;
  }, [viewedSession, viewedSideSession, summary.data]);
  const [expanded, setExpanded] = useState(false);
  const [showRead, setShowRead] = useState(false);
  const [needsYou, setNeedsYou] = useState(false);
  const menuLocation = useRef(location);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, RequestDraft>>({});
  const [pulse, setPulse] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const feed = useRef(new NotificationFeed());
  const soundedGroups = useRef(new Set<string>());
  const acknowledged = useRef(new Set<string>());
  const acknowledge = useRef<(items: readonly OrcNotification[]) => void>(() => {});
  const activeThreadId = pageOpen ? (pageTab.thread?.id ?? null) : null;
  const activeThreadSourceId = pageOpen ? (pageTab.thread?.sourceId ?? null) : null;
  const sideThreadId = sideOpen ? (sideTab.thread?.id ?? null) : null;
  const sideThreadSourceId = sideOpen ? (sideTab.thread?.sourceId ?? null) : null;
  const delivery = useRef({
    location,
    activeThreadId,
    activeThreadSourceId,
    sideThreadId,
    sideThreadSourceId,
    requests: requests.data,
    sessions,
  });
  delivery.current = {
    location,
    activeThreadId,
    activeThreadSourceId,
    sideThreadId,
    sideThreadSourceId,
    requests: requests.data,
    sessions,
  };
  const notificationProject = projectScope === "all" ? undefined : projectScope;
  const query = useInfiniteQuery({
    queryKey: ["notifications", { showRead, needsYou, project: notificationProject ?? "all" }],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.notifications.list({
        limit: PAGE_SIZE,
        offset: pageParam,
        unread: !showRead && !needsYou,
        ...(needsYou ? { action: true } : {}),
        ...(notificationProject ? { project_id: notificationProject } : {}),
      }),
    getNextPageParam: (last, _pages, offset) => (last.has_more ? offset + PAGE_SIZE : undefined),
    refetchInterval: useResourceFallback(),
  });
  const items = useMemo(
    () => [
      ...new Map(
        (query.data?.pages.flatMap((page) => page.notifications) ?? []).map((item) => [
          item.id,
          item,
        ]),
      ).values(),
    ],
    [query.data],
  );
  const snoozed = useMemo(() => query.data?.pages[0]?.snoozed ?? [], [query.data]);
  const unread = query.data?.pages[0]?.unread ?? 0;
  useEffect(() => {
    document.title = unread ? `(${unread}) Notifications · ORC` : "ORC";
  }, [unread]);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["notifications"] });
    void client.invalidateQueries({ queryKey: ["human-requests"] });
  };
  const update = useMutation({
    // One mutation per row, so its pending state and error cover every update in it.
    mutationFn: async ({
      ids,
      ...change
    }: {
      ids: string[];
      read?: boolean;
      dismissed?: boolean;
    }) => {
      const results = await Promise.allSettled(
        ids.map((id) => api.notifications.update(id, change)),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    },
    onSuccess: () => {
      void refresh();
    },
    onError: (_error, { ids }) => {
      // Part of a grouped row may have been saved.
      if (ids.length > 1) void refresh();
    },
  });
  const markAll = useMutation({
    mutationFn: api.notifications.markAllRead,
    onSuccess: () => {
      void refresh();
    },
  });
  const snoozeRequestMutation = useMutation({
    mutationFn: ({
      id,
      version,
      choice,
    }: {
      id: string;
      version: number;
      choice: Omit<HumanRequestSnoozeInput, "version">;
    }) => api.humanRequests.snooze(id, { version, ...choice }),
    onSuccess: (_data, variables) => {
      setSelected((current) => (current === variables.id ? null : current));
      void refresh();
    },
  });
  const unsnoozeRequestMutation = useMutation({
    mutationFn: ({ id, version }: { id: string; version?: number }) =>
      api.humanRequests.unsnooze(id, version),
    onSuccess: () => {
      void refresh();
    },
  });
  acknowledge.current = (settled) => {
    for (const item of settled)
      update.mutate(
        {
          ids: [item.id],
          read: true,
          ...(item.level === "done" && !item.requires_action && !isAssistantResult(item)
            ? { dismissed: true }
            : {}),
        },
        { onError: () => acknowledged.current.delete(item.id) },
      );
  };
  const show = (element: HTMLElement) => {
    setAnchor(element);
    setExpanded(true);
  };
  const onDraft = (id: string, updateDraft: Partial<RequestDraft>) =>
    setDrafts((current) => ({
      ...current,
      [id]: {
        ...(current[id] ?? { answer: "", selected: [], editingAnswer: true }),
        ...updateDraft,
      },
    }));

  useEffect(() => {
    const latest = query.data?.pages[0]?.notifications;
    if (!latest) return;
    const pending = new Set(
      latest.filter((item) => !item.read_at && item.requires_action).map(notificationGroup),
    );
    for (const key of soundedGroups.current)
      if (!pending.has(key)) soundedGroups.current.delete(key);
    feed.current.update(latest, Date.now());
  }, [query.data]);

  const [focused, setFocused] = useState(
    () => document.visibilityState !== "hidden" && document.hasFocus(),
  );
  useEffect(() => {
    const onFocus = () => setFocused(document.visibilityState !== "hidden" && document.hasFocus());
    window.addEventListener("blur", onFocus);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("blur", onFocus);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, []);
  const { mutate: readSession } = useMutation({
    mutationFn: api.notifications.markSessionRead,
    onSuccess: () => client.invalidateQueries({ queryKey: ["notifications"] }),
  });
  useEffect(() => {
    if (!focused) return;
    for (const id of new Set([activeThreadId, sideThreadId, viewedSessionId, viewedSideSessionId]))
      if (id) readSession(id);
  }, [activeThreadId, sideThreadId, viewedSessionId, viewedSideSessionId, focused, readSession]);
  useEffect(() => {
    if (!focused) return;
    const view = {
      active: true,
      pathname: location.pathname,
      search: location.search,
      chatThreadId: activeThreadId,
      threadSourceId: activeThreadSourceId,
      sideChatThreadId: sideThreadId,
      sideThreadSourceId: sideThreadSourceId,
      sessions,
      requests: requests.data,
    };
    const settled = items.filter(
      (item) =>
        !item.read_at &&
        !item.dismissed_at &&
        !acknowledged.current.has(item.id) &&
        notificationInView(item, view),
    );
    if (!settled.length) return;
    for (const item of settled) acknowledged.current.add(item.id);
    acknowledge.current(settled);
  }, [
    focused,
    items,
    location.pathname,
    location.search,
    activeThreadId,
    activeThreadSourceId,
    sideThreadId,
    sideThreadSourceId,
    sessions,
    requests.data,
  ]);

  useEffect(() => {
    let lastSound = 0;
    const sounded = soundedGroups.current;
    const timer = window.setInterval(() => {
      const state = delivery.current;
      const batch = feed.current.flush(Date.now(), (item) => {
        if (document.visibilityState === "hidden" || !document.hasFocus()) return false;
        return notificationInView(item, {
          active: true,
          pathname: state.location.pathname,
          search: state.location.search,
          chatThreadId: state.activeThreadId,
          threadSourceId: state.activeThreadSourceId,
          sideChatThreadId: state.sideThreadId,
          sideThreadSourceId: state.sideThreadSourceId,
          sessions: state.sessions,
          requests: state.requests ?? undefined,
        });
      });
      if (!batch.length) return;
      const groups = new Map<string, OrcNotification>();
      for (const item of batch) {
        const key = popupGroup(item);
        if (!groups.has(key) || item.requires_action) groups.set(key, item);
      }
      const incoming = [...groups.values()];
      setPulse((current) => current + 1);
      setAnnouncement(
        incoming.length > 1 ? `${incoming.length} new notifications` : (incoming[0]?.title ?? ""),
      );
      const settings = getNotificationPrefs();
      if (
        settings.sound &&
        Date.now() - lastSound >= 15000 &&
        batch.some(
          (item) =>
            item.level === "needs-you" &&
            (!item.project_id || !settings.mutedProjects.includes(item.project_id)) &&
            (item.type === "human.request" || !sounded.has(notificationGroup(item))),
        )
      ) {
        lastSound = Date.now();
        playNeedsYouSound(settings.volume);
      }
      for (const item of batch) if (item.requires_action) sounded.add(notificationGroup(item));
      for (const item of incoming)
        desktopBridge()?.notify?.({
          title: item.title,
          body: item.body || labels[item.type] || "Update",
          group: popupGroup(item),
          level: item.level,
          path: item.path,
          id: item.id,
        });
    }, 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const openFromKeyboard = () => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="notification-bell"]');
      button?.click();
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.code !== "KeyN"
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('[data-testid="terminal-viewport"]')
      )
        return;
      event.preventDefault();
      openFromKeyboard();
    };
    window.addEventListener("keydown", keydown);
    window.addEventListener(FOCUS_NOTIFICATIONS_EVENT, openFromKeyboard);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener(FOCUS_NOTIFICATIONS_EVENT, openFromKeyboard);
    };
  }, []);

  useEffect(() => {
    const unlock = () => unlockNotificationSound();
    document.addEventListener("pointerdown", unlock, { capture: true });
    document.addEventListener("keydown", unlock, { capture: true });
    return () => {
      document.removeEventListener("pointerdown", unlock, { capture: true });
      document.removeEventListener("keydown", unlock, { capture: true });
    };
  }, []);
  // A desktop OS notification click reports its ORC notification id; acknowledge it
  // (same as clicking in-app) so it stops counting as outstanding, then navigate.
  const acknowledgeRef = useRef<(id: string) => void>(() => {});
  acknowledgeRef.current = (id: string) => update.mutate({ ids: [id], read: true });
  useEffect(
    () =>
      desktopBridge()?.onOpen((path, id) => {
        if (id) acknowledgeRef.current(id);
        if (path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")) navigate(path);
      }),
    [navigate],
  );
  useEffect(() => {
    if (menuPlace(menuLocation.current) !== menuPlace(location)) setExpanded(false);
    menuLocation.current = location;
  }, [location]);
  const linkParams = new URLSearchParams(location.search);
  const notificationLink =
    location.pathname === "/activity" && linkParams.get("notifications") === "open";
  const linkedRequest = linkParams.get("request");
  useEffect(() => {
    if (!notificationLink) return;
    if (linkedRequest) setSelected(linkedRequest);
    // Phones review notifications on their own page, not in an anchored popover.
    if (phone) {
      navigate(notificationsPath(window.location.search), { replace: true });
      return;
    }
    const timer = window.setTimeout(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="notification-bell"]');
      if (button) {
        setAnchor(button);
        setExpanded(true);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [notificationLink, linkedRequest, phone, navigate]);

  const openItem = (item: OrcNotification) => {
    if (!item.read_at) update.mutate({ ids: [item.id], read: true });
    if (item.type === "human.request") {
      setSelected(item.source_id);
      if (phone) {
        if (location.pathname !== "/notifications") {
          // Parse the path as a URL: URLSearchParams alone would treat
          // "/notifications?project=…" as one query key and drop the scope.
          const target = new URL(notificationsPath(location.search), window.location.origin);
          target.searchParams.set("request", item.source_id);
          navigate(target.pathname + target.search);
        }
        return;
      }
      const button = document.querySelector<HTMLButtonElement>('[data-testid="notification-bell"]');
      if (button) show(button);
    } else {
      setExpanded(false);
      navigate(sessionPath(item.path));
    }
  };

  const center: Center = {
    unread,
    pulse,
    expanded,
    anchor,
    show,
    close: () => setExpanded(false),
    phone,
    items,
    snoozed,
    requests: requests.data ?? [],
    loading: query.isPending,
    error: query.error?.message ?? null,
    refresh,
    showRead,
    toggleShowRead: () => setShowRead((current) => !current),
    needsYou,
    toggleNeedsYou: () => setNeedsYou((current) => !current),
    selected,
    setSelected,
    drafts,
    onDraft,
    busy: update.isPending || snoozeRequestMutation.isPending || unsnoozeRequestMutation.isPending,
    mutationError:
      update.error?.message ??
      markAll.error?.message ??
      snoozeRequestMutation.error?.message ??
      unsnoozeRequestMutation.error?.message ??
      null,
    setRead: (ids, read) => update.mutate({ ids, read }),
    dismiss: (ids) => update.mutate({ ids, dismissed: true }),
    snoozeRequest: (id, version, choice) => snoozeRequestMutation.mutate({ id, version, choice }),
    unsnoozeRequest: (id, version) => unsnoozeRequestMutation.mutate({ id, version }),
    markAllRead: () => {
      setSelected(null);
      // Only what the scoped inbox shows, so another project's unread items survive.
      markAll.mutate(notificationProject);
    },
    markAllBusy: markAll.isPending,
    hasNextPage: query.hasNextPage,
    fetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () => void query.fetchNextPage(),
    openItem,
  };

  return (
    <CenterContext.Provider value={center}>
      <Popover open={expanded} onOpenChange={setExpanded} modal>
        {children}
        <PopoverAnchor virtualRef={{ current: anchor }} />
        <PopoverContent
          align="end"
          data-testid="notification-menu"
          aria-label="Notifications"
          className="z-[70] w-[min(30rem,calc(100vw-2rem))] max-h-[min(75dvh,var(--radix-popover-content-available-height))] p-0"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            anchor?.focus();
          }}
        >
          <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-surface-high px-3 py-2">
            <h2 className="min-w-0 flex-1 text-sm font-medium">Notifications</h2>
            <NotificationSoundToggle />
            <Button
              size="sm"
              variant="ghost"
              data-testid="notifications-mark-all-read"
              disabled={!unread || markAll.isPending}
              onClick={center.markAllRead}
            >
              <CheckCheck /> Mark all read
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Close notifications"
              onClick={() => setExpanded(false)}
            >
              <X />
            </Button>
          </div>
          <NotificationListBody />
        </PopoverContent>
      </Popover>
      <div data-testid="agent-notification-live" aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </CenterContext.Provider>
  );
}

/**
 * One notification inbox logic for every surface: the desktop popover and the
 * phone full page share filters, session grouping and project sections.
 * `onOpenRequest` expands a human request inline (page); without it the request
 * opens through the center's responsive `openItem` (popover on desktop).
 */
export function NotificationListBody({ onOpenRequest }: { onOpenRequest?: (id: string) => void }) {
  const center = useNotificationCenter();
  const projects = useProjects();
  const selectedDetails = useRef<HTMLDivElement>(null);
  const selectedGroup = useRef<{
    id: string;
    items: OrcNotification[];
    index: number;
  } | null>(null);
  const [mode, setMode] = useState<"latest" | "project">(() => {
    try {
      return localStorage.getItem(GROUP_MODE_KEY) === "project" ? "project" : "latest";
    } catch {
      return "latest";
    }
  });
  const changeMode = (next: "latest" | "project") => {
    setMode(next);
    try {
      localStorage.setItem(GROUP_MODE_KEY, next);
    } catch {
      // The mode still applies for this visit when storage is unavailable.
    }
  };
  const shown = center.needsYou
    ? center.items.filter((item) => item.requires_action)
    : center.items;
  const snoozedItems = center.needsYou ? [] : center.snoozed;
  // Updates from one session, request or job collapse into a quiet summary row.
  const groups = useMemo(() => {
    const map = new Map<string, OrcNotification[]>();
    for (const item of shown) {
      const key = notificationGroup(item);
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    const next = [...map.values()];
    const index = next.findIndex((group) =>
      group.some((item) => item.type === "human.request" && item.source_id === center.selected),
    );
    if (center.selected && index >= 0) {
      selectedGroup.current = { id: center.selected, items: next[index], index };
    } else if (
      center.selected &&
      selectedGroup.current?.id === center.selected &&
      !snoozedItems.some((item) => item.source_id === center.selected)
    ) {
      // Marking the open request read must not remount its card and discard menus or drafts.
      const retained = selectedGroup.current;
      next.splice(
        Math.min(retained.index, next.length),
        0,
        retained.items.map((item) => ({ ...item, read_at: item.read_at ?? Date.now() })),
      );
    } else {
      selectedGroup.current = null;
    }
    return next;
  }, [shown, center.selected, snoozedItems]);
  const sections = useMemo(() => {
    if (mode === "latest") return [{ id: "all", name: null as string | null, groups }];
    const map = new Map<string, { id: string; name: string; groups: OrcNotification[][] }>();
    for (const group of groups) {
      const pid = group[0].project_id ?? "none";
      const name =
        pid === "none"
          ? "No project"
          : (projects.data?.find((project) => project.id === pid)?.name ?? "Unknown project");
      const section = map.get(pid) ?? { id: pid, name, groups: [] };
      section.groups.push(group);
      map.set(pid, section);
    }
    return [...map.values()];
  }, [mode, groups, projects.data]);
  useEffect(() => {
    if (center.selected) selectedDetails.current?.scrollIntoView({ block: "nearest" });
  }, [center.selected]);
  // When a read filter removes the selected row, its card remounts in the stable
  // fallback slot; return focus to the answer so an in-progress draft keeps typing.
  useEffect(() => {
    if (!center.selected) return;
    if (
      shown.some((item) => item.type === "human.request" && item.source_id === center.selected) ||
      snoozedItems.some(
        (item) => item.type === "human.request" && item.source_id === center.selected,
      )
    )
      return;
    if (document.activeElement && document.activeElement !== document.body) return;
    document
      .querySelector<HTMLInputElement>(
        `[data-testid="attention-request-${center.selected}"] [data-testid="attention-answer"]`,
      )
      ?.focus();
  }, [center.selected, shown, snoozedItems]);
  const chip =
    "max-md:min-h-11 pointer-coarse:min-h-11 rounded-md aria-pressed:bg-surface-highest aria-pressed:text-on-surface";
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1.5">
        <Button
          size="sm"
          variant="ghost"
          data-testid="notifications-show-read"
          aria-pressed={center.showRead}
          className={chip}
          onClick={center.toggleShowRead}
        >
          {center.showRead && <Check />} Show read
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="notifications-needs-you"
          aria-pressed={center.needsYou}
          className={chip}
          onClick={center.toggleNeedsYou}
        >
          {center.needsYou && <Check />} Needs you
        </Button>
        {/* biome-ignore lint/a11y/useSemanticElements: a toggle-button group is not a form fieldset */}
        <div
          role="group"
          aria-label="Group notifications"
          className="ml-auto flex items-center gap-1"
        >
          <Button
            size="sm"
            variant="ghost"
            data-testid="notifications-mode-latest"
            aria-pressed={mode === "latest"}
            className={chip}
            onClick={() => changeMode("latest")}
          >
            Latest
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-testid="notifications-mode-project"
            aria-pressed={mode === "project"}
            className={chip}
            onClick={() => changeMode("project")}
          >
            By project
          </Button>
        </div>
      </div>
      <div className="@container/attention px-3">
        {center.loading && (
          <p role="status" className="py-4 text-sm text-outline">
            Loading notifications…
          </p>
        )}
        {center.error && (
          <p role="alert" className="py-3 text-sm text-error">
            {center.error}{" "}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                center.refresh();
              }}
            >
              Retry
            </Button>
          </p>
        )}
        {!center.loading &&
          !center.error &&
          shown.length === 0 &&
          snoozedItems.length === 0 &&
          !center.selected && (
            <p data-testid="notifications-empty" className="py-5 text-sm text-outline">
              {center.needsYou
                ? "Nothing needs you right now."
                : center.showRead
                  ? "No notifications."
                  : "No unread notifications."}
            </p>
          )}
        {sections.map((section) => (
          <section key={section.id} aria-label={section.name ?? "Latest notifications"}>
            {section.name && (
              <h2 className="sticky top-0 z-10 -mx-3 flex items-center gap-2 border-b border-border bg-background px-3 py-2 text-xs font-medium text-outline">
                <span className="truncate">{section.name}</span>
                <span>{section.groups.reduce((count, group) => count + group.length, 0)}</span>
              </h2>
            )}
            {section.groups.map((group) => (
              <NotificationGroup
                key={notificationGroup(group[0])}
                items={group}
                onOpenRequest={onOpenRequest}
              />
            ))}
          </section>
        ))}
        {snoozedItems.length > 0 && (
          <section
            data-testid="notifications-snoozed-section"
            aria-label="Snoozed notifications"
            className="mt-2 border-t border-border pt-2"
          >
            <h2 className="flex items-center gap-1.5 px-1 py-1 text-xs font-medium text-outline">
              <Clock aria-hidden="true" className="size-3.5 shrink-0" />
              <span>Snoozed</span>
              <span data-testid="notifications-snoozed-count">{snoozedItems.length}</span>
            </h2>
            {snoozedItems.map((item) => (
              <SnoozedNotificationRow key={item.id} item={item} onOpenRequest={onOpenRequest} />
            ))}
          </section>
        )}
        {center.selected &&
          !groups.some((group) =>
            group.some(
              (item) => item.type === "human.request" && item.source_id === center.selected,
            ),
          ) &&
          !snoozedItems.some(
            (item) => item.type === "human.request" && item.source_id === center.selected,
          ) && (
            <div ref={selectedDetails} className="py-2">
              <RequestDetails
                key={center.selected}
                id={center.selected}
                summary="Linked request"
                expanded
                onToggle={() => center.setSelected(null)}
                onNavigate={() => {
                  center.setSelected(null);
                  center.close();
                }}
                drafts={center.drafts}
                onDraft={center.onDraft}
              />
            </div>
          )}
        {center.hasNextPage && (
          <Button
            variant="ghost"
            size="sm"
            className="my-2 w-full max-md:min-h-11"
            disabled={center.fetchingNextPage}
            onClick={center.fetchNextPage}
          >
            <ChevronDown /> Load more
          </Button>
        )}
        {center.mutationError && (
          <p role="alert" className="py-2 text-sm text-error">
            {center.mutationError}
          </p>
        )}
      </div>
    </>
  );
}

/** A session, source or job with several updates collapses to one quiet summary row. */
function NotificationGroup({
  items,
  onOpenRequest,
}: {
  items: OrcNotification[];
  onOpenRequest?: (id: string) => void;
}) {
  const center = useNotificationCenter();
  const [open, setOpen] = useState(false);
  const latest = items[0];
  const selectedHere = items.some(
    (item) => item.type === "human.request" && item.source_id === center.selected,
  );
  if (center.needsYou)
    return (
      <>
        {items.map((item) => (
          <NotificationRow key={item.id} item={item} onOpenRequest={onOpenRequest} />
        ))}
      </>
    );
  if (items.length === 1) return <NotificationRow item={latest} onOpenRequest={onOpenRequest} />;
  const expanded = open || selectedHere;
  const unread = items.filter((item) => !item.read_at).length;
  const urgent = items.some((item) => item.requires_action);
  const job = isJobRun(latest);
  const failed = items.filter((item) => item.type === "job.failed").length;
  const summary = !job
    ? `${items.length} updates`
    : items.every((item) => item.type === latest.type)
      ? `${labels[latest.type]} · ${items.length} times`
      : `${items.length} job runs · ${failed} failed`;
  const toggle = (
    <button
      type="button"
      data-testid="notification-group-toggle"
      aria-expanded={expanded}
      onClick={() => setOpen((current) => !current)}
      className="flex min-h-11 w-full min-w-0 flex-1 items-start gap-1 rounded px-1 py-1 text-left focus-visible:outline-2 focus-visible:outline-focus"
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-xs text-outline">
          {unread > 0 && (
            <span
              role="img"
              aria-label={`${unread} unread`}
              className="size-1.5 shrink-0 rounded-full bg-primary"
            />
          )}
          <span className="truncate">{summary}</span>
          {urgent && <span className="shrink-0 text-warning">Needs you</span>}
          <time
            className="ml-auto shrink-0"
            dateTime={new Date(latest.created_at).toISOString()}
            title={new Date(latest.created_at).toLocaleString()}
          >
            {formatRelative(latest.created_at)}
          </time>
        </span>
        <span
          className={cn(
            "mt-0.5 block line-clamp-2 text-sm leading-5 wrap-break-word",
            unread > 0 && "font-medium",
          )}
        >
          {latest.title}
        </span>
        {job && latest.body && (
          <span className="mt-0.5 block line-clamp-1 text-xs text-outline">{latest.body}</span>
        )}
      </span>
      <ChevronRight
        aria-hidden="true"
        size={14}
        className={cn(
          "mt-1 shrink-0 text-outline motion-safe:transition-transform",
          expanded && "rotate-90",
        )}
      />
    </button>
  );
  return (
    <div
      data-testid="notification-group"
      data-source-id={latest.source_id}
      className="border-b border-border py-2 last:border-b-0"
    >
      {job ? (
        <div className="flex items-start gap-1">
          {toggle}
          <NotificationRowActions items={items} />
        </div>
      ) : (
        toggle
      )}
      {expanded && (
        <div className="ml-1.5 border-l border-border pl-2">
          {items.map((item) => (
            <NotificationRow key={item.id} item={item} onOpenRequest={onOpenRequest} />
          ))}
        </div>
      )}
    </div>
  );
}

function NotificationRow({
  item,
  onOpenRequest,
}: {
  item: OrcNotification;
  onOpenRequest?: (id: string) => void;
}) {
  const center = useNotificationCenter();
  const isRequest = item.type === "human.request";
  const expandedHere = isRequest && center.selected === item.source_id;
  return (
    <div
      data-testid="notification-item"
      data-notification-id={item.id}
      data-type={item.type}
      data-source-id={item.source_id}
      className="border-b border-border py-2 last:border-b-0"
    >
      <div className="flex items-start gap-1">
        {isRequest && !expandedHere ? (
          // Requests keep the shared review card so answering works identically
          // in the popover and on the page.
          <div className="min-w-0 flex-1">
            <RequestDetails
              id={item.source_id}
              summary={item.title}
              expanded={false}
              onToggle={() =>
                onOpenRequest ? onOpenRequest(item.source_id) : center.openItem(item)
              }
              onNavigate={() => {
                center.setSelected(null);
                center.close();
              }}
              drafts={center.drafts}
              onDraft={center.onDraft}
            />
          </div>
        ) : (
          <button
            type="button"
            data-testid="notification-open"
            onClick={() => center.openItem(item)}
            className="min-h-11 min-w-0 flex-1 rounded px-1 py-1 text-left focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span className="flex items-center gap-2 text-xs text-outline">
              {!item.read_at && (
                <span
                  role="img"
                  aria-label="Unread"
                  className="size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
              <span className="truncate">{labels[item.type] ?? "Update"}</span>
              {item.requires_action && <span className="shrink-0 text-warning">Needs you</span>}
              <time
                className="ml-auto shrink-0"
                dateTime={new Date(item.created_at).toISOString()}
                title={`${new Date(item.created_at).toLocaleString()} · expires ${new Date(item.expires_at).toLocaleString()}`}
              >
                {formatRelative(item.created_at)}
              </time>
            </span>
            <span
              className={cn(
                "mt-0.5 block line-clamp-2 text-sm leading-5 wrap-break-word",
                !item.read_at && "font-medium",
              )}
            >
              {item.title}
            </span>
            {item.body && (
              <span className="mt-0.5 block line-clamp-1 text-xs text-outline">{item.body}</span>
            )}
          </button>
        )}
        <NotificationRowActions items={[item]} />
      </div>
      {expandedHere && (
        <div className="px-1 pt-1">
          <RequestDetails
            key={item.source_id}
            id={item.source_id}
            summary="Linked request"
            expanded
            onToggle={() => center.setSelected(null)}
            onNavigate={() => {
              center.setSelected(null);
              center.close();
            }}
            drafts={center.drafts}
            onDraft={center.onDraft}
          />
        </div>
      )}
    </div>
  );
}

function SnoozedNotificationRow({
  item,
  onOpenRequest,
}: {
  item: OrcNotification;
  onOpenRequest?: (id: string) => void;
}) {
  const center = useNotificationCenter();
  const expandedHere = center.selected === item.source_id;
  const request = center.requests.find((entry) => entry.id === item.source_id);
  const until = item.snooze_until ?? request?.snooze_until ?? null;
  const open = () => {
    if (onOpenRequest) onOpenRequest(item.source_id);
    else center.setSelected(expandedHere ? null : item.source_id);
  };
  return (
    <div
      data-testid="snoozed-notification-item"
      data-notification-id={item.id}
      data-source-id={item.source_id}
      className="border-b border-border py-1.5 last:border-b-0"
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          {!expandedHere ? (
            <RequestDetails
              id={item.source_id}
              summary={item.title}
              expanded={false}
              borderless
              onToggle={open}
              onNavigate={() => {
                center.setSelected(null);
                center.close();
              }}
              drafts={center.drafts}
              onDraft={center.onDraft}
            />
          ) : (
            <RequestDetails
              key={item.source_id}
              id={item.source_id}
              summary={item.title}
              expanded
              borderless
              onToggle={() => center.setSelected(null)}
              onNavigate={() => {
                center.setSelected(null);
                center.close();
              }}
              drafts={center.drafts}
              onDraft={center.onDraft}
            />
          )}
          {until !== null && !request && (
            <span
              data-testid="notification-snoozed-until"
              className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"
            >
              <Clock className="size-3 shrink-0" aria-hidden="true" />
              Snoozed until {formatSnoozeUntil(until)}
            </span>
          )}
        </div>
        {!expandedHere && (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            data-testid="notification-wake-now"
            disabled={center.busy}
            className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={() => center.unsnoozeRequest(item.source_id, request?.version)}
          >
            <BellRing className="size-3.5" aria-hidden="true" />
            Wake now
          </Button>
        )}
      </div>
    </div>
  );
}

/** Desktop keeps direct icon actions; phones get one named row menu (44px target). */
function NotificationRowActions({ items }: { items: OrcNotification[] }) {
  const center = useNotificationCenter();
  const item = items[0];
  const read = items.every((entry) => entry.read_at);
  const setRead = () =>
    center.setRead(
      items.filter((entry) => !!entry.read_at === read).map((entry) => entry.id),
      !read,
    );
  const dismiss = () => center.dismiss(items.map((entry) => entry.id));
  const scope = items.length > 1 ? ` (${items.length} runs)` : "";
  const [open, setOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const pendingRequest =
    item.type === "human.request"
      ? center.requests.find((entry) => entry.id === item.source_id && entry.status === "pending")
      : undefined;
  const act = (run: () => void) => {
    if (center.selected === item.source_id) center.setSelected(null);
    run();
  };
  if (!center.phone)
    return (
      <div className="flex shrink-0">
        {pendingRequest && (
          <SnoozeMenu
            align="end"
            disabled={center.busy}
            onSelect={(choice) =>
              center.snoozeRequest(pendingRequest.id, pendingRequest.version, choice)
            }
            trigger={
              <Button
                size="icon"
                variant="ghost"
                data-testid="notification-snooze"
                aria-label="Snooze request"
                title="Snooze"
                disabled={center.busy}
              >
                <Clock className="size-4" />
              </Button>
            }
          />
        )}
        <Button
          size="icon"
          variant="ghost"
          data-testid="notification-mark-read"
          aria-label={`${read ? "Mark unread" : "Mark read"}${scope}`}
          disabled={center.busy}
          onClick={() => act(setRead)}
        >
          <Check className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          data-testid="notification-dismiss"
          aria-label={`Dismiss ${scope ? scope.trim() : "notification"}`}
          disabled={center.busy}
          onClick={() => act(dismiss)}
        >
          <X className="size-4" />
        </Button>
      </div>
    );
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            data-testid="notification-actions"
            aria-label={`Actions for ${item.title}`}
            className="min-h-11 min-w-11 shrink-0"
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-44 p-1" aria-label={`Actions for ${item.title}`}>
          {pendingRequest && (
            <button
              type="button"
              data-testid="notification-snooze"
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-on-surface-variant hover:bg-surface hover:text-on-surface"
              onClick={() => {
                setOpen(false);
                setSnoozeOpen(true);
              }}
            >
              <Clock className="size-4" />
              Snooze
            </button>
          )}
          <button
            type="button"
            data-testid="notification-mark-read"
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-on-surface-variant hover:bg-surface hover:text-on-surface"
            onClick={() => {
              setOpen(false);
              act(setRead);
            }}
          >
            <Check className="size-4" />
            {read ? "Mark unread" : "Mark read"}
            {scope}
          </button>
          <button
            type="button"
            data-testid="notification-dismiss"
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-on-surface-variant hover:bg-surface hover:text-on-surface"
            onClick={() => {
              setOpen(false);
              act(dismiss);
            }}
          >
            <X className="size-4" />
            Dismiss
            {scope}
          </button>
        </PopoverContent>
      </Popover>
      {pendingRequest && (
        <SnoozeMenu
          open={snoozeOpen}
          onOpenChange={setSnoozeOpen}
          disabled={center.busy}
          onSelect={(choice) =>
            center.snoozeRequest(pendingRequest.id, pendingRequest.version, choice)
          }
        />
      )}
    </>
  );
}

function RequestDetails({
  id,
  summary,
  expanded,
  borderless = false,
  onToggle,
  drafts,
  onDraft,
  onNavigate,
}: {
  id: string;
  summary: string;
  expanded: boolean;
  borderless?: boolean;
  onToggle: () => void;
  drafts: Record<string, RequestDraft>;
  onDraft: (id: string, update: Partial<RequestDraft>) => void;
  onNavigate: () => void;
}) {
  const requests = useHumanRequests();
  const cached = requests.data?.find((request) => request.id === id);
  const request = useQuery({
    queryKey: ["human-requests", id],
    queryFn: () => api.humanRequests.view(id),
    refetchInterval: useResourceFallback(),
    enabled: expanded,
  });
  const value =
    request.data &&
    (request.data.version > (cached?.version ?? 0) ||
      (request.data.version === cached?.version && request.dataUpdatedAt > requests.dataUpdatedAt))
      ? request.data
      : cached;
  if (!expanded && !value)
    return (
      <Button variant="ghost" size="sm" onClick={onToggle}>
        {summary} · Review request
      </Button>
    );
  if (request.isPending && !value) return <p role="status">Loading request…</p>;
  if (request.error || !value)
    return <p role="alert">{request.error?.message ?? "Request is no longer available."}</p>;
  return (
    <RequestCard
      request={value}
      expanded={expanded}
      borderless={borderless}
      onToggle={onToggle}
      onNavigate={onNavigate}
      onSnoozed={expanded ? onToggle : undefined}
      draft={drafts[id]}
      onDraftChange={(update) =>
        onDraft(id, {
          ...(!drafts[id] ? { editingAnswer: value.input.choices.length === 0 } : {}),
          ...update,
        })
      }
    />
  );
}

export function AgentNotificationBell() {
  const center = useContext(CenterContext);
  const navigate = useNavigate();
  const id = useId();
  if (!center) return null;
  return (
    <Button
      id={id}
      data-testid="notification-bell"
      variant="ghost"
      size="icon"
      className="relative min-h-11 min-w-11 lg:min-h-8 lg:min-w-8"
      aria-label={`Notifications: ${center.unread} unread`}
      aria-haspopup={center.phone ? undefined : "dialog"}
      aria-expanded={center.phone ? undefined : center.expanded && center.anchor?.id === id}
      onClick={(event) => {
        // Phones get a full page; desktop keeps the anchored popover.
        if (center.phone) navigate(notificationsPath(window.location.search));
        else center.show(event.currentTarget);
      }}
    >
      {/* Remounting on each pulse restarts the jump animation for every burst. */}
      <span
        key={center.pulse}
        data-testid="notification-bell-icon"
        data-pulse={center.pulse}
        className={cn(
          "inline-flex origin-top",
          center.pulse > 0 && "motion-safe:animate-bell-jump",
        )}
      >
        <Bell className="size-4" />
      </span>
      {center.unread > 0 && (
        <span
          data-testid="notification-unread"
          className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
        >
          {center.unread > 99 ? "99+" : center.unread}
        </span>
      )}
    </Button>
  );
}

export function NotificationSoundToggle() {
  const prefs = useNotificationPrefs();
  return (
    <Button
      size="icon"
      variant="ghost"
      data-testid="notification-mute"
      aria-label={prefs.sound ? "Mute notifications" : "Enable notification sound"}
      title={prefs.sound ? "Mute notifications" : "Enable notification sound"}
      onClick={() => {
        if (!prefs.sound) unlockNotificationSound();
        setNotificationPrefs({ sound: !prefs.sound });
      }}
    >
      {prefs.sound ? <Volume2 /> : <VolumeX />}
    </Button>
  );
}
