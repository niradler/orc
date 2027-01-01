import {
  type AppendMessage,
  AssistantRuntimeProvider,
  type ThreadMessageLike,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import {
  appendChatActivity,
  type ChatActivity,
  type ChatEvent,
  type ChatMessage,
  type ChatQuestion,
  ChatSettingsSchema,
  type ChatThread,
  type ChatTurn,
  type ChatWorkspace,
  isSessionGoalCommand,
  ownsChatActivity,
  supportsSessionGoal,
} from "@orcai/core/chat";
import type { ChatAgentOptions } from "@orcai/core/chat-options";
import { projectForFolder } from "@orcai/core/project-path";
import type { ProviderProfile } from "@orcai/core/providers";
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES } from "@orcai/core/session-file-types";
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ApiError, api, getApiUrl } from "@/api/client";
import { chatTailKey, useChatTailPrefetch } from "@/hooks/useChatTailPrefetch";
import { type FolderPickerSession, useFolderPickerSession } from "@/hooks/useFolderPickerSession";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { useProjects } from "@/hooks/useProjects";
import { API_ACCESS_CHANGED } from "@/lib/api-credentials";
import { activeApiHeaders } from "@/lib/api-hosts";
import { type ChatCursor, pageCursor, threadCursor } from "@/lib/chat-cursor";
import {
  activityUpdateTarget,
  type InterjectionChange,
  withInterjection,
} from "@/lib/chat-interjection";
import { groupChatMessages } from "@/lib/chat-message-groups";
import {
  hasUnsentMessage,
  type PendingQueue,
  type QueuedMessage,
  queueScope,
  readQueue,
  saveQueue,
} from "@/lib/chat-queue";
import { permissionModes } from "@/lib/composer-chips";
import { desktopBridge, desktopClientId } from "@/lib/desktop-bridge";
import { folderHistory, rememberFolder } from "@/lib/folder-history";
import { reconnectDelay, waitToReconnect, watchStream } from "@/lib/reconnect";
import { getResourceConnection, subscribeResourceConnection } from "@/lib/resource-events";
import { SESSION_LIVE_PARAM } from "@/lib/session-home";
import {
  CHAT_PREFERENCES_KEY,
  CHAT_TABS_KEY,
  CHAT_THREAD_PARAM,
  type ChatConfig,
  type ChatSurface,
  chatSurfaceLinks,
  DEFAULT_CONFIG,
  initialChatSurfaceLinks,
  parseChatEvent,
  parseChatPreferences,
  parseChatTabs,
  SIDE_CHAT_THREAD_PARAM,
  withPreferences,
} from "./chat-contract";
import { type ProviderDrafts, providerSelection } from "./chat-provider-config";

export type { ChatMessage } from "@orcai/core/chat";
export { CHAT_THREAD_PARAM, type ChatSurface, SIDE_CHAT_THREAD_PARAM };

function wakeOnConnectivity(wake: () => void): () => void {
  const visible = () => {
    if (document.visibilityState === "visible") wake();
  };
  const unsubscribe = subscribeResourceConnection(() => {
    if (getResourceConnection() === "connected") wake();
  });
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", visible);
  return () => {
    unsubscribe();
    window.removeEventListener("online", wake);
    document.removeEventListener("visibilitychange", visible);
  };
}

async function serverAnswers(signal: AbortSignal): Promise<boolean> {
  try {
    await api.health.check(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    return true;
  } catch (cause) {
    return cause instanceof ApiError;
  }
}

// Clipboard pastes create fresh File objects, often all named image.png.
async function sameImage(file: File, candidates: File[]): Promise<boolean> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  for (const candidate of candidates) {
    const other = new Uint8Array(await candidate.arrayBuffer());
    let index = 0;
    while (index < bytes.length && bytes[index] === other[index]) index++;
    if (index === bytes.length) return true;
  }
  return false;
}

/** The dashboard page the user is chatting from, without the chat's own URL state. */
export function currentRoute(): string {
  const params = new URLSearchParams(window.location.search);
  params.delete("chat");
  params.delete(CHAT_THREAD_PARAM);
  params.delete(SIDE_CHAT_THREAD_PARAM);
  const query = params.toString();
  const route = `${window.location.pathname}${query ? `?${query}` : ""}`;
  // The server caps the route; a page path alone still says where the user is.
  return route.length <= 2000 ? route : window.location.pathname.slice(0, 2000);
}

interface PendingPermission {
  requestId: string;
  tool: string;
  command: string;
  input?: Record<string, unknown>;
  allowSession?: boolean;
}

interface SteerRetry {
  runId: string;
  attempts: number;
  waiting: boolean;
  held: boolean;
}

/** One open conversation. Each tab streams on its own, so turns keep running in the background. */
export interface ChatTab extends PendingQueue {
  workspace?: ChatWorkspace;
  createdAt?: number;
  projectId?: string | null;
  pendingModelSaves?: number;
  /** Closed from the open list; retained in history so drafts and background work survive. */
  hidden?: boolean;
  key: string;
  thread: ChatThread | null;
  config: ChatConfig;
  providerDrafts?: ProviderDrafts;
  messages: ChatMessage[];
  draft: string;
  files: File[];
  /** Pending image comparisons own this draft before any files are visible. */
  checkingFiles?: Promise<boolean>;
  editingQueuedId: string | null;
  queuedDraft: string;
  queuePaused: boolean;
  queueSaving?: boolean;
  queueHeld: boolean;
  /** Message being steered now. Steers go one at a time so a later one cannot overtake it. */
  steering?: string | undefined;
  /** The running turn refused a waiting steer; try again once it may accept. */
  steerRetry?: SteerRetry | undefined;
  /** Waiting steer whose delivery failed unclearly; check history before sending it again. */
  steerDoubt?: string | undefined;
  historyBefore: ChatCursor | null;
  loadingHistory: boolean;
  streaming: boolean;
  stopRequested?: boolean;
  reconnecting: boolean;
  refreshing: boolean;
  streamText: string;
  activity: ChatActivity[];
  turn?: ChatTurn | undefined;
  error: string | null;
  /** The tool activity this chat was opened without was refused, so nothing is loading. */
  activityFailed?: boolean;
  permissions: PendingPermission[];
  questions: ChatQuestion[];
  runId: string;
  assistantId: string;
  /** Segments sealed by interjections in the current run; only they own routed activity. */
  interjectionSegments: string[];
  respondingAgent: string;
  /** Child sessions and native subagents with a turn in flight, from the session poll. */
  workingChildren?: number;
  /** Child sessions parked on a human question or approval. */
  waitingChildren?: number;
  /** A background turn finished or is waiting for a reply since the tab was last viewed. */
  attention: boolean;
}

/**
 * A fresh read returns only the recent window. Keep older pages the user already
 * loaded, matching them through the oldest message the window and tab share.
 */
function mergeWindow(
  tab: Pick<ChatTab, "thread" | "messages" | "historyBefore">,
  fresh: ChatThread,
): Pick<ChatTab, "messages" | "historyBefore"> {
  const oldest = fresh.messages[0];
  if (!oldest) return { messages: tab.messages, historyBefore: tab.historyBefore };
  const first = tab.messages.findIndex((message) => message.id === oldest.id);
  // Text-only messages outside this read would never get their activity: page them again instead.
  return first > 0 && !tab.thread?.activityDeferred
    ? {
        messages: [...tab.messages.slice(0, first), ...fresh.messages],
        historyBefore: tab.historyBefore,
      }
    : { messages: fresh.messages, historyBefore: threadCursor(fresh) };
}

/** Puts the activity `source` has into `messages`, except where one changed since `before`. */
function fillActivity(
  messages: readonly ChatMessage[],
  source: readonly ChatMessage[],
  before: readonly ChatMessage[] = messages,
): ChatMessage[] {
  const known = new Map(source.map((message) => [message.id, message]));
  return messages.map((message) => {
    const { activity, providerActivity } = known.get(message.id) ?? {};
    if (!activity && !providerActivity) return message;
    if ((message.activity || message.providerActivity) && !before.includes(message)) return message;
    return {
      ...message,
      ...(activity ? { activity } : {}),
      ...(providerActivity ? { providerActivity } : {}),
    };
  });
}

function blankTab(config: ChatConfig, projectId?: string | null): ChatTab {
  return {
    key: crypto.randomUUID(),
    createdAt: Date.now(),
    projectId,
    thread: null,
    config,
    messages: [],
    draft: "",
    files: [],
    queuedFiles: {},
    queued: [],
    editingQueuedId: null,
    queuedDraft: "",
    queuePaused: false,
    queueHeld: false,
    historyBefore: null,
    loadingHistory: false,
    streaming: false,
    reconnecting: false,
    refreshing: false,
    streamText: "",
    activity: [],
    error: null,
    permissions: [],
    questions: [],
    runId: "",
    assistantId: "",
    interjectionSegments: [],
    respondingAgent: config.agent,
    attention: false,
  };
}
function lostSendError(tab: ChatTab): string {
  const queued = "It's back in the queue; send it again when ready.";
  if (!tab.error) return `Your message didn't reach the agent. ${queued}`;
  return tab.thread ? tab.error : `${tab.error} ${queued}`;
}
// Saved conversations reopen from history. Only keep closed tabs with local work.
function releasable(tab: ChatTab): boolean {
  return Boolean(
    tab.hidden &&
      !tab.pendingModelSaves &&
      !tab.checkingFiles &&
      (tab.thread || isBlank(tab)) &&
      !tab.draft &&
      !tab.files.length &&
      !tab.queued.length &&
      !tab.editingQueuedId &&
      !tab.queuedDraft &&
      !tab.queueHeld &&
      !tab.streaming &&
      !tab.reconnecting &&
      !tab.refreshing &&
      !tab.loadingHistory &&
      !tab.permissions.length &&
      !tab.questions.length &&
      !tab.error,
  );
}

const isBlank = (tab: ChatTab) =>
  !tab.thread &&
  !tab.messages.length &&
  !tab.queued.length &&
  !tab.files.length &&
  !tab.checkingFiles &&
  !tab.streaming &&
  !tab.draft.trim();

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage is a convenience; chats still work without it */
  }
}
function savePreferences(config: ChatConfig): void {
  writeStorage(
    CHAT_PREFERENCES_KEY,
    JSON.stringify({
      agent: config.agent,
      providerId: config.providerId,
      model: config.model,
      ...(config.permissionMode ? { permissionMode: config.permissionMode } : {}),
    }),
  );
}
const message = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : fallback;

const BUSY_CONFLICTS = new Set([
  "This session is already responding.",
  "All chat workers are busy. Try again when a response finishes.",
  "All upload workers are busy. Try again shortly.",
]);

function waitingConflict(cause: unknown): boolean {
  return (
    cause instanceof ApiError &&
    cause.status === 409 &&
    // By code, so a live turn owned by another daemon (or one that did not stop
    // in time) queues like a local one instead of surfacing as a hard error.
    (cause.code === "SESSION_BUSY" || BUSY_CONFLICTS.has(cause.message))
  );
}

/** The server marks a steer whose text may already be in the conversation. */
const STEER_UNCONFIRMED = "STEER_UNCONFIRMED";

/** The turn is live and the backend accepted steering, whatever the send preference. */
function canSteer(tab: ChatTab): boolean {
  return (
    tab.streaming &&
    !!tab.runId &&
    tab.thread?.capabilities?.steering === true &&
    !tab.permissions.length &&
    !tab.questions.length
  );
}

function isGoalSend(tab: ChatTab, input: string) {
  return (
    isSessionGoalCommand(input) && supportsSessionGoal(tab.config.agent, tab.thread, tab.workspace)
  );
}

function canSteerText(tab: ChatTab, input: string) {
  return !!input.trim() && input.trim() !== "/compact" && !isGoalSend(tab, input);
}

function wantsToSteer(tab: ChatTab, entry: QueuedMessage) {
  return !!entry.steer && canSteerText(tab, entry.content);
}

function hasOutput(tab: ChatTab) {
  return (
    !!tab.streamText ||
    tab.interjectionSegments.length > 0 ||
    tab.activity.some((entry) => entry.type !== "status")
  );
}

/** A waiting message that should reach the running turn rather than the next one. */
function steersSoon(tab: ChatTab, entry: QueuedMessage) {
  const capabilities = tab.thread?.capabilities;
  const known = !!capabilities && capabilities.source !== "unknown";
  return (
    tab.streaming &&
    !tab.stopRequested &&
    !tab.queuePaused &&
    !tab.error &&
    wantsToSteer(tab, entry) &&
    !(tab.steerRetry?.runId === tab.runId && tab.steerRetry.held) &&
    (known ? capabilities.steering : !hasOutput(tab))
  );
}

function nextSteer(tab: ChatTab): QueuedMessage | undefined {
  if (!canSteer(tab) || (tab.steerRetry?.runId === tab.runId && tab.steerRetry.waiting)) return;
  const entry = tab.queued.find((item) => wantsToSteer(tab, item));
  return entry && entry.id !== tab.editingQueuedId && steersSoon(tab, entry) ? entry : undefined;
}

/** Stored history settles whether an unclear steer arrived. */
function settleDoubt(tab: ChatTab, fresh: ChatThread): Partial<ChatTab> {
  const id = tab.steerDoubt;
  if (!id) return {};
  return {
    steerDoubt: undefined,
    ...(fresh.messages.some((entry) => entry.id === id)
      ? { queued: tab.queued.filter((entry) => entry.id !== id) }
      : {}),
  };
}

/**
 * One predicate for the composer label and the send path: the turn is live, the
 * conversation steers, nothing is attached, and the backend accepted steering.
 */
function steersLive(tab: ChatTab, input = tab.draft): boolean {
  return (
    tab.config.sendWhileRunning === "steer" &&
    tab.files.length === 0 &&
    canSteer(tab) &&
    !isGoalSend(tab, input)
  );
}

function useChatStore(desktopViewport: boolean) {
  const [params] = useSearchParams();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [launchFolder] = useState(() => {
    if (pathname !== "/chat" || search || !hash.startsWith("#cwd=")) return null;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname)) return null;
    const cwd = new URLSearchParams(hash.slice(1)).get("cwd");
    if (!cwd || cwd.length > 4096 || cwd.includes("\0") || !/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(cwd))
      return null;
    return cwd;
  });
  useEffect(() => {
    if (launchFolder && pathname === "/chat" && hash.startsWith("#cwd="))
      navigate({ pathname, search, hash: "" }, { replace: true });
  }, [launchFolder, pathname, hash, search, navigate]);
  const selectedProject = params.get("project") ?? readStorage("orc_selected_project");
  const projects = useProjects();
  const projectFolders = useMemo(
    () => (projects.data ?? []).filter((project) => project.status !== "archived" && project.scope),
    [projects.data],
  );
  const foldersRef = useRef(projectFolders);
  foldersRef.current = projectFolders;
  const projectForCwd = useCallback(
    (cwd: string | null | undefined) => projectForFolder(cwd, foldersRef.current)?.id ?? null,
    [],
  );
  const creationProject = useRef<string | null | undefined>(undefined);
  creationProject.current =
    selectedProject === "unassigned"
      ? null
      : selectedProject && selectedProject !== "all"
        ? selectedProject
        : undefined;
  const [initials] = useState(() => {
    const config = withPreferences(
      DEFAULT_CONFIG,
      parseChatPreferences(readStorage(CHAT_PREFERENCES_KEY)),
    );
    const page = blankTab(config, launchFolder ? null : creationProject.current);
    if (launchFolder) page.workspace = { cwd: launchFolder, host: null, worktree: false };
    return {
      page,
      side: blankTab(config, creationProject.current),
    };
  });
  const [scope] = useState(queueScope);
  const [tabs, setTabs] = useState<ChatTab[]>(() => [initials.page, initials.side]);
  useEffect(() => {
    if (
      !tabs.some(
        (tab) =>
          tab.files.length ||
          tab.checkingFiles ||
          tab.queueSaving ||
          ((tab.queued.length || tab.sendingQueued) && (!tab.thread || tab.queueWarning)),
      )
    )
      return;
    const protectUnsavedChat = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", protectUnsavedChat);
    return () => window.removeEventListener("beforeunload", protectUnsavedChat);
  }, [tabs]);
  const [activeKeys, setActiveKeys] = useState<Record<ChatSurface, string>>(() => ({
    page: initials.page.key,
    side: initials.side.key,
  }));
  const [ready, setReady] = useState(false);
  const [responding, setResponding] = useState(false);
  const queryClient = useQueryClient();
  const tabsRef = useRef(tabs);
  const textTimer = useRef<number | null>(null);
  const activeKeysRef = useRef<Record<ChatSurface, string>>(activeKeys);
  const urlState = chatSurfaceLinks(pathname, search, desktopViewport);
  const visibleSurfacesRef = useRef({ page: urlState.pageShown, side: urlState.sideShown });
  visibleSurfacesRef.current = { page: urlState.pageShown, side: urlState.sideShown };
  const isTabVisible = useCallback(
    (key: string) =>
      (visibleSurfacesRef.current.page && activeKeysRef.current.page === key) ||
      (visibleSurfacesRef.current.side && activeKeysRef.current.side === key),
    [],
  );
  useEffect(() => {
    if (!urlState.pageShown && !urlState.sideShown) return;
    const publish = () => {
      if (!document.hidden) setTabs(tabsRef.current);
    };
    publish();
    document.addEventListener("visibilitychange", publish);
    return () => document.removeEventListener("visibilitychange", publish);
  }, [urlState.pageShown, urlState.sideShown]);
  const isActiveElsewhere = useCallback(
    (surface: ChatSurface, key: string) =>
      activeKeysRef.current[surface === "page" ? "side" : "page"] === key,
    [],
  );
  const streams = useRef(new Map<string, { controller: AbortController; closed: boolean }>());
  // The link loader and saved tabs can request the same conversation at startup.
  // Share in-flight reads only, never a stale snapshot after a completed request.
  const restoring = useRef(
    new Map<string, { controller: AbortController; read: Promise<ChatThread> }>(),
  );
  const restoreThread = useCallback((id: string) => {
    const pending = restoring.current.get(id);
    if (pending) return pending.read;
    const controller = new AbortController();
    const { signal } = controller;
    const apiUrl = getApiUrl();
    const read = (async () => {
      let failures = 0;
      for (;;) {
        signal.throwIfAborted();
        if (apiUrl !== getApiUrl()) throw new DOMException("API changed", "AbortError");
        try {
          const thread = await api.chat.open(
            id,
            AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          );
          signal.throwIfAborted();
          if (apiUrl !== getApiUrl()) throw new DOMException("API changed", "AbortError");
          return thread;
        } catch (cause) {
          if (signal.aborted || (cause instanceof ApiError && cause.status < 500)) throw cause;
          await waitToReconnect(reconnectDelay(++failures), signal, wakeOnConnectivity);
        }
      }
    })().finally(() => {
      if (restoring.current.get(id)?.controller === controller) restoring.current.delete(id);
    });
    restoring.current.set(id, { controller, read });
    return read;
  }, []);
  const queueHolds = useRef(new Map<string, AbortController>());
  const defaults = useRef(initials.page.config);
  const awaitingSettings = useRef(new Set<string>());

  // Retain next-turn choices independently of closed tabs and their message graphs.
  const closedChoices = useRef(
    new Map<string, Pick<ChatTab, "config" | "providerDrafts"> & { updatedAt: number }>(),
  );
  const mutate = useCallback((change: (tabs: ChatTab[]) => ChatTab[]) => {
    tabsRef.current = change(tabsRef.current).filter((tab) => {
      if (!releasable(tab)) return true;
      if (
        tab.thread &&
        (tab.providerDrafts || JSON.stringify(tab.config) !== JSON.stringify(tab.thread.config))
      ) {
        const choices = closedChoices.current;
        choices.set(tab.thread.id, {
          updatedAt: tab.thread.updatedAt,
          config: tab.config,
          providerDrafts: tab.providerDrafts,
        });
        if (choices.size > 20) choices.delete(choices.keys().next().value as string);
      }
      return false;
    });
    setTabs(tabsRef.current);
  }, []);
  const update = useCallback(
    (key: string, change: (tab: ChatTab) => Partial<ChatTab>) =>
      mutate((current) =>
        current.map((tab) => {
          if (tab.key !== key) return tab;
          const next = { ...tab, ...change(tab) };
          const handoffFrom =
            tab.thread?.assistant &&
            next.thread?.assistant &&
            tab.thread.id !== next.thread.id &&
            next.queued.length
              ? tab.thread.id
              : undefined;
          if (
            next.thread &&
            next.queueRevision === tab.queueRevision &&
            (handoffFrom ||
              tab.queued !== next.queued ||
              tab.sendingQueued !== next.sendingQueued ||
              (!tab.thread && next.queued.length))
          ) {
            next.queueRevision =
              next.queued.length || next.sendingQueued ? crypto.randomUUID() : undefined;
            const warn = () =>
              update(key, () => ({
                queueWarning: "Browser storage unavailable. Queue changes may not survive reload.",
              }));
            next.queueSaving = true;
            next.queueWrite = saveQueue(scope, next.thread.id, tab, next, handoffFrom)
              .then(
                (owned) => {
                  if (owned === "memory") {
                    if (!tab.queueWarning) warn();
                    return owned;
                  }
                  if (!owned)
                    update(key, () => ({
                      queuePaused: true,
                      error:
                        "The queue changed in another tab. Copy any new text and reload before sending.",
                    }));
                  return owned;
                },
                () => {
                  warn();
                  // A failed transaction cannot establish ownership of a saved queue.
                  return tab.queueRevision ? false : "memory";
                },
              )
              .finally(() => {
                // Older writes can finish while an edit or removal is still saving.
                update(key, (current) =>
                  current.queueWrite === next.queueWrite ? { queueSaving: false } : {},
                );
              });
          }
          return next;
        }),
      ),
    [mutate, scope],
  );
  const activate = useCallback(
    (surface: ChatSurface, key: string) => {
      activeKeysRef.current = { ...activeKeysRef.current, [surface]: key };
      setActiveKeys(activeKeysRef.current);
      update(key, () => ({ attention: false, hidden: false }));
    },
    [update],
  );
  const handoff = useCallback(
    (from: ChatSurface, to: ChatSurface) => {
      if (from === to) return;
      const fromKey = activeKeysRef.current[from];
      const fromTab = tabsRef.current.find((tab) => tab.key === fromKey);
      // Expanding an empty surface has nothing to carry over; keep the destination
      // tab (and its unsent draft) instead of replacing it with a blank one.
      if (!fromTab || isBlank(fromTab)) return;
      activate(to, fromKey);
      const detached = blankTab(defaults.current, creationProject.current);
      mutate((current) => [...current, detached]);
      activate(from, detached.key);
    },
    [activate, mutate],
  );
  const find = useCallback((key: string) => tabsRef.current.find((tab) => tab.key === key), []);

  const loadSettings = useCallback(async () => {
    try {
      const preferences = await api.settings.get();
      const saved = ChatSettingsSchema.parse(preferences.chat ?? {});
      const remembered = parseChatPreferences(readStorage(CHAT_PREFERENCES_KEY));
      let resolved = withPreferences(saved, remembered);
      if (resolved.providerId) {
        const providers = await api.settings.providers.get();
        const profile = providers.providers.find(
          (item) =>
            item.id === resolved.providerId && item.agent === resolved.agent && item.enabled,
        );
        resolved = profile
          ? withPreferences(
              {
                ...saved,
                agent: profile.agent,
                providerId: profile.id,
                model: profile.model,
                agentOptions: profile.options ? { [profile.agent]: profile.options } : {},
              },
              remembered,
            )
          : saved;
      }
      defaults.current = resolved;
      const restored = awaitingSettings.current;
      awaitingSettings.current = new Set();
      mutate((current) =>
        current.map((tab) =>
          isBlank(tab) || restored.has(tab.key)
            ? { ...tab, config: defaults.current, providerDrafts: undefined }
            : tab,
        ),
      );
      setReady(true);
    } catch (cause) {
      const text = message(cause, "Chat settings could not be loaded.");
      update(activeKeysRef.current.page, () => ({ error: text }));
      if (activeKeysRef.current.side !== activeKeysRef.current.page)
        update(activeKeysRef.current.side, () => ({ error: text }));
    }
  }, [mutate, update]);
  useEffect(() => {
    void loadSettings();
    const changed = () => {
      void loadSettings();
    };
    window.addEventListener("orc-chat-settings-changed", changed);
    return () => window.removeEventListener("orc-chat-settings-changed", changed);
  }, [loadSettings]);
  useEffect(
    () => () => {
      if (textTimer.current !== null) window.clearTimeout(textTimer.current);
      textTimer.current = null;
      for (const entry of restoring.current.values()) entry.controller.abort();
      restoring.current.clear();
      for (const stream of streams.current.values()) stream.controller.abort();
      streams.current.clear();
      for (const hold of queueHolds.current.values()) hold.abort();
      queueHolds.current.clear();
    },
    [],
  );

  const cancelRun = useCallback(
    (key: string, runId: string) => {
      void api.chat.cancel(runId).catch((cause) => {
        if (cause instanceof ApiError && cause.status === 409) return;
        update(key, (tab) =>
          tab.streaming && tab.runId === runId
            ? {
                stopRequested: false,
                queuePaused: true,
                error: message(cause, "The response could not be stopped."),
              }
            : {},
        );
      });
    },
    [update],
  );

  const apply = useCallback(
    (key: string, event: ChatEvent) => {
      const background = !isTabVisible(key);
      if (event.type === "thread") {
        const stream = streams.current.get(key);
        const current = find(key);
        // Stop can precede the first thread event. A replay must not cancel twice.
        if (current?.stopRequested && !current.runId) cancelRun(key, event.runId);
        if (stream?.closed) {
          streams.current.delete(key);
          stream.controller.abort();
          return;
        }
        update(key, (tab) => {
          const moved = !!tab.thread?.assistant && tab.thread.id !== event.thread.id;
          return {
            thread: event.thread,
            ...(event.thread.config.supervisor && !tab.config.supervisor
              ? { config: { ...tab.config, supervisor: true } }
              : {}),
            runId: event.runId,
            ...(tab.runId && tab.runId !== event.runId ? { stopRequested: false } : {}),
            ...(moved ? { historyBefore: null } : {}),
            messages: (moved ? tab.messages.slice(-1) : tab.messages).map((message, index, list) =>
              index === list.length - 1 && message.role === "user"
                ? {
                    ...message,
                    attachments: [...event.thread.messages]
                      .reverse()
                      .find((entry) => entry.role === "user")?.attachments,
                  }
                : message,
            ),
          };
        });
      } else if (event.type === "turn") update(key, () => ({ turn: event.turn }));
      else if (event.type === "capabilities")
        update(key, (tab) => ({
          thread: tab.thread ? { ...tab.thread, capabilities: event.capabilities } : tab.thread,
          ...(tab.steerRetry ? { steerRetry: { ...tab.steerRetry, waiting: false } } : {}),
        }));
      else if (event.type === "model")
        update(key, (tab) => ({
          thread: tab.thread ? { ...tab.thread, runtimeModel: event.model } : tab.thread,
        }));
      else if (event.type === "text") {
        // Interjections, tool offsets and completion read the buffer synchronously.
        // Limit text-only renders to about 30 Hz on active surfaces. Activating a
        // background tab already publishes the latest snapshot through update().
        tabsRef.current = tabsRef.current.map((tab) =>
          tab.key === key ? { ...tab, streamText: tab.streamText + event.text } : tab,
        );
        if (textTimer.current === null && !background && !document.hidden)
          textTimer.current = window.setTimeout(() => {
            textTimer.current = null;
            setTabs(tabsRef.current);
          }, 32);
      } else if (event.type === "narration")
        update(key, (tab) => ({
          streamText: "",
          activity: appendChatActivity(tab.activity, event),
        }));
      else if (event.type === "remote")
        update(key, () => ({
          streamText: `Started on **${event.host_label}**. It keeps running there, even when this machine is off. [Open it on ${event.host_label}](${event.open_url})`,
        }));
      else if (event.type === "error") update(key, () => ({ error: event.message }));
      else if (event.type === "session")
        update(key, (tab) => ({
          thread: tab.thread ? { ...tab.thread, runtimeId: event.runtimeId } : tab.thread,
        }));
      else if (event.type === "permission_request")
        update(key, (tab) => ({
          // A reattach re-emits still-pending prompts; never stack duplicate cards.
          permissions: tab.permissions.some((request) => request.requestId === event.data.requestId)
            ? tab.permissions
            : [...tab.permissions, event.data],
          attention: tab.attention || background,
        }));
      else if (event.type === "question_request")
        update(key, (tab) => ({
          questions: tab.questions.some((request) => request.requestId === event.data.requestId)
            ? tab.questions
            : [...tab.questions, event.data],
          attention: tab.attention || background,
        }));
      else if (event.type === "request_resolved")
        update(key, (tab) => ({
          permissions: tab.permissions.filter((request) => request.requestId !== event.requestId),
          questions: tab.questions.filter((request) => request.requestId !== event.requestId),
        }));
      else if (event.type === "interjection")
        update(key, (tab) => {
          const change = withInterjection(tab, event.message);
          return change.sealedId
            ? { ...change, interjectionSegments: [...tab.interjectionSegments, change.sealedId] }
            : change;
        });
      else if (event.type !== "done")
        update(key, (tab) => {
          // A stateful update (tool result, plan, subagent) belongs to the segment
          // that owns the entry — but only segments sealed in THIS run: plan ids are
          // constant across turns, so scanning older history would rewrite the
          // previous turn's plan in place.
          if (!ownsChatActivity(tab.activity, event)) {
            const owner = activityUpdateTarget(tab.messages, tab.interjectionSegments, event);
            if (owner)
              return {
                messages: tab.messages.map((message) =>
                  message.id === owner.id
                    ? { ...message, activity: appendChatActivity(message.activity ?? [], event) }
                    : message,
                ),
              };
          }
          return { activity: appendChatActivity(tab.activity, event, tab.streamText.length) };
        });
    },
    [cancelRun, find, isTabVisible, update],
  );
  const finish = useCallback(
    (key: string) =>
      update(key, (tab) => ({
        messages:
          tab.streamText || tab.activity.length || tab.turn?.outcome
            ? [
                ...tab.messages,
                {
                  id: tab.assistantId,
                  role: "assistant",
                  content: tab.streamText,
                  activity: tab.activity,
                  timestamp: Date.now(),
                  agent: tab.respondingAgent,
                  turn: tab.turn,
                },
              ]
            : tab.messages,
        streaming: false,
        reconnecting: false,
        streamText: "",
        activity: [],
        interjectionSegments: [],
        turn: undefined,
        permissions: [],
        questions: [],
        attention: tab.attention || (tab.streaming && !isTabVisible(key)),
      })),
    [isTabVisible, update],
  );
  /**
   * A finished turn is assembled locally, so its message carries a client id and
   * no persisted timing. Read the stored thread so copy, fork and duration work
   * on the message the server actually saved. Skip it once a new turn started.
   */
  const syncThread = useCallback(
    async (key: string) => {
      const threadId = find(key)?.thread?.id;
      if (!threadId) return;
      const fresh = await api.chat.get(threadId).catch(() => null);
      if (!fresh) return;
      queryClient.setQueryData(chatTailKey(threadId), fresh);
      update(key, (tab) =>
        tab.streaming && tab.thread?.id === threadId
          ? {}
          : {
              thread: fresh,
              ...mergeWindow(tab, fresh),
              ...settleDoubt(tab, fresh),
            },
      );
    },
    [find, update, queryClient],
  );
  /**
   * Reads one turn's events into a tab. Closing the stream detaches; the server keeps the turn.
   * Resolves false when there was no turn to follow.
   */
  const follow = useCallback(
    async (
      key: string,
      open: (signal: AbortSignal) => Promise<Response>,
      onOpen?: () => void,
      recover?: { messageId: string },
    ): Promise<boolean | "busy"> => {
      streams.current.get(key)?.controller.abort();
      const stream = { controller: new AbortController(), closed: false };
      streams.current.set(key, stream);
      const current = () => streams.current.get(key) === stream;
      let connect = open;
      let retried = false;
      let failures = 0;
      let busy = false;
      let historySynced = false;
      try {
        while (current() && !stream.controller.signal.aborted) {
          const connection = new AbortController();
          const signal = AbortSignal.any([stream.controller.signal, connection.signal]);
          const activity = watchStream(connection);
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          try {
            const threadId = find(key)?.thread?.id;
            if (retried && threadId) {
              // A replay cutoff hides pre-interjection prose: refresh the stored
              // snapshot so a missed seal or human message is restored before the
              // live continuation reattaches.
              const snapshot = await api.chat.get(threadId, signal);
              signal.throwIfAborted();
              update(key, (tab) => ({
                thread: snapshot,
                ...mergeWindow(tab, snapshot),
                interjectionSegments: [],
                streamText: "",
                activity: [],
              }));
            }
            const response = await connect(signal);
            signal.throwIfAborted();
            if (!current()) return true;
            if (response.status === 401) window.dispatchEvent(new Event(API_ACCESS_CHANGED));
            if (response.status === 204) {
              const tab = find(key);
              const threadId = tab?.thread?.id;
              // A snapshot with an unanswered message may predate a just-finished turn.
              if (
                threadId &&
                (retried || tab?.messages[tab.messages.length - 1]?.role === "user")
              ) {
                const fresh = await api.chat.get(threadId, signal);
                if (current())
                  update(key, (loaded) => ({
                    thread: fresh,
                    ...mergeWindow(loaded, fresh),
                    ...settleDoubt(loaded, fresh),
                    streamText: "",
                    activity: [],
                    error: null,
                  }));
                historySynced = true;
              }
              return false;
            }
            if (!response.ok) {
              const body: unknown = await response.json().catch(() => null);
              throw new ApiError(
                body &&
                  typeof body === "object" &&
                  "error" in body &&
                  typeof body.error === "string"
                  ? body.error
                  : `Chat request failed (HTTP ${response.status}).`,
                response.status,
                body && typeof body === "object" && "code" in body && typeof body.code === "string"
                  ? body.code
                  : null,
              );
            }
            if (!response.body) throw new Error("The agent returned no response stream.");
            onOpen?.();
            update(key, () => ({
              reconnecting: false,
              ...(retried
                ? { streamText: "", activity: [], permissions: [], questions: [], error: null }
                : {}),
            }));
            reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            let completed = false;
            const consume = (line: string) => {
              const event = parseChatEvent(line);
              if (event?.type === "done") completed = true;
              else if (event) apply(key, event);
            };
            while (current() && !stream.controller.signal.aborted) {
              const { done, value } = await reader.read();
              if (!current()) return true;
              signal.throwIfAborted();
              activity();
              if (!done) failures = 0;
              buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const line of lines) consume(line);
              if (done) consume(buffer);
              if (completed) return true;
              if (done) throw new Error("The chat connection ended before the reply finished.");
            }
          } catch (cause) {
            if (!current() || stream.controller.signal.aborted) return true;
            const threadId = find(key)?.thread?.id;
            const existingMessage =
              cause instanceof ApiError && cause.code === "CHAT_MESSAGE_EXISTS";
            if (!threadId) {
              if (!recover || (cause instanceof ApiError && cause.status < 500 && !existingMessage))
                throw cause;
              const slowFailure =
                existingMessage ||
                (cause instanceof ApiError && cause.status >= 500) ||
                (cause instanceof Error && cause.name === "AbortError");
              const deadline = Date.now() + (slowFailure ? 60_000 : 15_000);
              const recovery = new AbortController();
              const recoverySignal = AbortSignal.any([stream.controller.signal, recovery.signal]);
              const recoveryTimer = setTimeout(() => recovery.abort(), deadline - Date.now());
              let found: ChatThread | null = null;
              let attempts = 0;
              update(key, () => ({ reconnecting: true }));
              try {
                while (!found && current() && !recoverySignal.aborted && Date.now() < deadline) {
                  await waitToReconnect(
                    reconnectDelay(++attempts),
                    recoverySignal,
                    wakeOnConnectivity,
                  );
                  if (!current() || stream.controller.signal.aborted) return true;
                  if (recoverySignal.aborted || Date.now() >= deadline) break;
                  found = await api.chat
                    .byMessage(recover.messageId, recoverySignal)
                    .catch(() => null);
                }
              } finally {
                clearTimeout(recoveryTimer);
              }
              if (!current() || stream.controller.signal.aborted) return true;
              if (!found) throw cause;
              const adopted = found;
              update(key, () => ({
                thread: adopted,
                messages: adopted.messages,
                config: adopted.config,
                historyBefore: threadCursor(adopted),
                interjectionSegments: [],
                error: null,
              }));
              onOpen?.();
              retried = true;
              connect = (signal) =>
                fetch(`${getApiUrl()}/chat/threads/${encodeURIComponent(adopted.id)}/live`, {
                  headers: activeApiHeaders(),
                  credentials: "include",
                  signal,
                });
              continue;
            }
            if (existingMessage) onOpen?.();
            else if (cause instanceof ApiError && cause.status < 500) throw cause;
            retried = true;
            failures++;
            update(key, () => ({ reconnecting: true }));
            // Never repeat POST /chat/stream: it may already have started a turn.
            connect = (signal) =>
              fetch(`${getApiUrl()}/chat/threads/${encodeURIComponent(threadId)}/live`, {
                headers: activeApiHeaders(),
                credentials: "include",
                signal,
              });
          } finally {
            connection.abort();
            void reader?.cancel().catch(() => {});
            reader?.releaseLock();
          }
          await waitToReconnect(
            reconnectDelay(failures),
            stream.controller.signal,
            wakeOnConnectivity,
          );
        }
        return true;
      } catch (cause) {
        if (current() && !stream.controller.signal.aborted && waitingConflict(cause)) {
          busy = true;
          return "busy";
        }
        if (current() && !stream.controller.signal.aborted)
          update(key, () => ({
            // A rejected request already has an explanation. Refresh only helps a lost connection.
            error:
              cause instanceof ApiError
                ? cause.message
                : find(key)?.thread
                  ? `${message(cause, "The chat connection failed.")} Use Refresh to reconnect.`
                  : "Your message didn't reach the agent.",
          }));
        return true;
      } finally {
        if (current()) {
          streams.current.delete(key);
          if (!busy) {
            finish(key);
            if (!historySynced) void syncThread(key);
          }
        }
      }
    },
    [apply, finish, syncThread, update, find],
  );
  const attach = useCallback(
    (key: string, threadId: string) =>
      follow(
        key,
        (signal) =>
          fetch(`${getApiUrl()}/chat/threads/${encodeURIComponent(threadId)}/live`, {
            headers: activeApiHeaders(),
            credentials: "include",
            signal,
          }),
        () =>
          update(key, (tab) => ({
            streaming: true,
            ...(tab.streaming ? {} : { runId: "", stopRequested: false }),
            assistantId: crypto.randomUUID(),
            interjectionSegments: [],
            respondingAgent: tab.config.agent,
            streamText: "",
            activity: [],
            permissions: [],
            questions: [],
          })),
      ),
    [follow, update],
  );

  const loadActivity = useCallback(
    async (key: string, id: string) => {
      const pending = () => {
        const thread = find(key)?.thread;
        return thread?.id === id && thread.activityDeferred === true;
      };
      if (pending()) update(key, () => ({ activityFailed: false }));
      for (let failures = 0; pending(); ) {
        const before = find(key)?.messages;
        try {
          const fresh = await api.chat.get(id, AbortSignal.timeout(60_000));
          if (!pending()) return;
          queryClient.setQueryData(chatTailKey(id), fresh);
          update(key, (tab) => {
            if (!tab.thread) return {};
            const thread = { ...tab.thread, activityDeferred: undefined };
            const known = new Set(fresh.messages.map((entry) => entry.id));
            if (thread.messages.every((entry) => known.has(entry.id)))
              return { thread, messages: fillActivity(tab.messages, fresh.messages, before) };
            // The chat changed between the two reads: page what this read no longer covers.
            const from = tab.messages.findIndex((entry) => known.has(entry.id));
            if (from === -1)
              return tab.streaming ? {} : { thread: fresh, ...mergeWindow(tab, fresh) };
            return {
              thread,
              messages: fillActivity(tab.messages.slice(from), fresh.messages, before),
              historyBefore: threadCursor(fresh),
            };
          });
          return;
        } catch (cause) {
          if (cause instanceof ApiError && cause.status < 500 && cause.status !== 429) {
            if (pending())
              update(key, () => ({
                activityFailed: true,
                error: `Tool activity could not be loaded. ${cause.message}`,
              }));
            return;
          }
          await waitToReconnect(
            reconnectDelay(++failures),
            AbortSignal.timeout(60_000),
            wakeOnConnectivity,
          ).catch(() => undefined);
        }
      }
    },
    [find, queryClient, update],
  );

  const refresh = useCallback(
    async (surface: ChatSurface, rebuild = false, recover = false) => {
      const key = activeKeysRef.current[surface];
      const tab = find(key);
      if (!tab?.thread || tab.refreshing) return;
      update(key, () => ({ refreshing: true, error: null }));
      try {
        const fresh = await (rebuild ? api.chat.refresh : recover ? restoreThread : api.chat.get)(
          tab.thread.id,
        );
        if (find(key)?.thread?.id !== tab.thread.id) return;
        const previous = streams.current.get(key);
        streams.current.delete(key);
        previous?.controller.abort();
        update(key, () => ({
          thread: fresh,
          config: fresh.config,
          messages: fresh.messages,
          historyBefore: threadCursor(fresh),
          streaming: false,
          streamText: "",
          activity: [],
          permissions: [],
          questions: [],
          reconnecting: false,
        }));
        void loadActivity(key, fresh.id);
        void attach(key, fresh.id);
      } catch (cause) {
        update(key, () => ({ error: message(cause, "Chat could not be refreshed.") }));
      } finally {
        update(key, () => ({ refreshing: false }));
      }
    },
    [attach, find, loadActivity, update, restoreThread],
  );

  const openThread = useCallback(
    (
      surface: ChatSurface,
      next: ChatThread,
      options: { activate?: boolean; follow?: boolean; projectId?: string | null } = {},
    ) => {
      const existing = tabsRef.current.find((tab) => tab.thread?.id === next.id);
      const inferred = next.projectId === undefined ? projectForCwd(next.cwd) : next.projectId;
      const remembered = closedChoices.current.get(next.id);
      closedChoices.current.delete(next.id);
      const loaded = {
        projectId:
          options.projectId !== undefined
            ? options.projectId
            : existing && existing.projectId !== undefined
              ? existing.projectId
              : (inferred ?? undefined),
        thread: next,
        messages:
          existing && next.activityDeferred
            ? fillActivity(next.messages, existing.messages)
            : next.messages,
        config: next.config,
        ...(remembered && remembered.updatedAt === next.updatedAt
          ? { config: remembered.config, providerDrafts: remembered.providerDrafts }
          : {}),
        historyBefore: threadCursor(next),
        loadingHistory: false,
        error: null,
      };
      let key: string;
      if (existing) {
        key = existing.key;
        if (!existing.streaming) update(key, () => loaded);
        else if (options.projectId !== undefined)
          update(key, () => ({ projectId: options.projectId }));
      } else {
        const active = find(activeKeysRef.current[surface]);
        if (
          active &&
          isBlank(active) &&
          options.activate !== false &&
          !isActiveElsewhere(surface, active.key)
        ) {
          key = active.key;
          update(key, () => loaded);
        } else {
          const tab = { ...blankTab(next.config), ...loaded };
          key = tab.key;
          mutate((current) => [...current, tab]);
        }
      }
      if (!existing) {
        // A reload can race a server acknowledgement or another open browser tab.
        // Restore only unsent entries, paused until the user resumes this conversation.
        void readQueue(scope, next.id, next.messages)
          .then((saved) => {
            if (!saved) return;
            update(key, (current) =>
              current.thread?.id === next.id &&
              !current.queueWrite &&
              !current.queued.length &&
              !current.sendingQueued
                ? { ...saved, queuePaused: !!saved.queued.length }
                : {},
            );
          })
          .catch(() => {
            /* A browser without storage can still chat in memory. */
          });
      }
      if (options.activate !== false) activate(surface, key);
      void loadActivity(key, next.id);
      if (existing?.streaming) return key;
      if (options.follow !== false) void attach(key, next.id);
      return key;
    },
    [activate, attach, isActiveElsewhere, loadActivity, mutate, update, find, projectForCwd, scope],
  );
  const showThread = useCallback(
    async (surface: ChatSurface, id: string, isCurrent?: () => boolean) => {
      const open = tabsRef.current.find((tab) => tab.thread?.id === id);
      if (open) {
        if (!isCurrent || isCurrent()) activate(surface, open.key);
        return;
      }
      const cached = queryClient.getQueryData<ChatThread>(chatTailKey(id));
      const thread = cached ?? (await (isCurrent ? restoreThread : api.chat.open)(id));
      if (isCurrent && !isCurrent()) return;
      if (!cached) {
        openThread(surface, thread);
        return;
      }
      const key = openThread(surface, thread, { follow: false });
      await syncThread(key);
      if (find(key)?.thread?.id === id) void attach(key, id);
    },
    [activate, attach, find, openThread, restoreThread, queryClient, syncThread],
  );
  const newTab = useCallback(
    (
      surface: ChatSurface,
      options: { projectId?: string | null; fresh?: boolean; workspace?: ChatWorkspace } = {},
    ) => {
      const projectId =
        options.projectId !== undefined
          ? options.projectId
          : ((options.workspace?.cwd ? projectForCwd(options.workspace.cwd) : null) ??
            creationProject.current);
      const blank =
        !options.fresh &&
        tabsRef.current.find(
          (candidate) => isBlank(candidate) && !isActiveElsewhere(surface, candidate.key),
        );
      if (blank) {
        update(blank.key, () => ({
          config: defaults.current,
          projectId,
          ...(options.workspace ? { workspace: options.workspace } : {}),
          error: null,
        }));
        return activate(surface, blank.key);
      }
      const tab = blankTab(defaults.current, projectId);
      if (options.workspace) tab.workspace = options.workspace;
      mutate((current) => [...current, tab]);
      activate(surface, tab.key);
    },
    [activate, isActiveElsewhere, mutate, update, projectForCwd],
  );
  const startAgentConversation = useCallback(
    (
      surface: ChatSurface,
      agent: string,
      providerId?: string,
      model = "",
      options?: ChatAgentOptions,
      permissionMode?: ChatConfig["permissionMode"],
    ) => {
      const agentOptions = providerId ? {} : { ...defaults.current.agentOptions };
      if (options) agentOptions[agent] = options;
      const next = blankTab(
        {
          ...defaults.current,
          agent,
          providerId,
          model,
          agentOptions,
          ...(permissionMode ? { permissionMode } : {}),
        },
        creationProject.current,
      );
      mutate((current) => [...current, next]);
      activate(surface, next.key);
    },
    [activate, mutate],
  );
  const selectProvider = useCallback(
    async (surface: ChatSurface, profile: ProviderProfile) => {
      const current = find(activeKeysRef.current[surface]);
      if (!current) return;
      if (current.thread?.assistant) {
        const { key, thread } = current;
        try {
          const saved = await api.chat.configure(thread.id, { providerId: profile.id });
          update(key, (tab) =>
            tab.thread?.id === thread.id
              ? { config: saved.config, thread: { ...tab.thread, config: saved.config } }
              : {},
          );
          void queryClient.invalidateQueries({ queryKey: ["assistant-settings"] });
          void queryClient.invalidateQueries({ queryKey: ["agent-instances"] });
        } catch (cause) {
          update(key, (tab) =>
            tab.thread?.id === thread.id
              ? { error: message(cause, "The provider could not be saved.") }
              : {},
          );
        }
        return;
      }
      const next = providerSelection(current.config, current.providerDrafts, profile);
      update(current.key, () => next);
      savePreferences(next.config);
    },
    [find, queryClient, update],
  );
  const closeTab = useCallback(
    (key: string) => {
      update(key, () => ({ hidden: true, queuePaused: true }));
      for (const surface of ["page", "side"] as const) {
        if (activeKeysRef.current[surface] !== key) continue;
        const next = tabsRef.current.find(
          (tab) => !tab.hidden && (!isBlank(tab) || !isActiveElsewhere(surface, tab.key)),
        );
        if (next) activate(surface, next.key);
        else {
          const blank = blankTab(defaults.current, creationProject.current);
          mutate((current) => [...current, blank]);
          activate(surface, blank.key);
        }
      }
    },
    [activate, isActiveElsewhere, mutate, update],
  );

  const setThreadProject = useCallback(
    (threadId: string, projectId: string) => {
      for (const { key, thread } of tabsRef.current)
        if (thread?.id === threadId)
          update(key, () => ({ projectId, thread: { ...thread, projectId } }));
    },
    [update],
  );

  const [stored] = useState(() => parseChatTabs(readStorage(CHAT_TABS_KEY)));
  const pendingTabs = useRef(new Set(stored.threads));
  const initialLinks = useRef(initialChatSurfaceLinks(pathname, search, desktopViewport));
  const initialAssistant = useRef(new URLSearchParams(search).get("assistant"));
  useEffect(() => {
    // Explicit Assistant URLs own the selection even before a thread id is known.
    // Restore drafts and tabs in the background without replacing that selection.
    const restorePage =
      !launchFolder &&
      !initialLinks.current.pageLinked &&
      initialAssistant.current !== "1" &&
      !(initialAssistant.current === "side" && initialLinks.current.redirecting);
    const restoreSide = !initialLinks.current.sideLinked && initialAssistant.current !== "side";
    const restoredDrafts = (stored.draftTabs ?? []).map((saved) => ({
      ...blankTab(defaults.current, saved.projectId),
      key: saved.key,
      draft: saved.draft,
      ...(saved.createdAt ? { createdAt: saved.createdAt } : {}),
    }));
    if (restoredDrafts.length) {
      for (const tab of restoredDrafts) awaitingSettings.current.add(tab.key);
      mutate((current) => [...current, ...restoredDrafts]);
    }
    if (stored.activeKey && !stored.active && restorePage) activate("page", stored.activeKey);
    if (stored.sideActiveKey && !stored.sideActive && restoreSide)
      activate("side", stored.sideActiveKey);
    const restoreSideId =
      stored.sideActive !== undefined
        ? stored.sideActive
        : !initialLinks.current.pageShown && initialLinks.current.sideShown
          ? stored.active
          : null;
    let active = true;
    for (const id of pendingTabs.current) {
      void restoreThread(id).then(
        (thread) => {
          if (!active) return;
          pendingTabs.current.delete(id);
          const untouched = (surface: ChatSurface) =>
            activeKeysRef.current[surface] === initials[surface].key &&
            tabsRef.current.some((tab) => tab.key === initials[surface].key && isBlank(tab));
          const activatePage = restorePage && id === stored.active && untouched("page");
          const activateSide = restoreSide && id === restoreSideId && untouched("side");
          const key = openThread("page", thread, {
            activate: activatePage,
            projectId: stored.projectIds?.[id],
          });
          const draft = stored.threadDrafts?.[id];
          if (draft) update(key, (tab) => ({ draft: tab.draft || draft }));
          if (activateSide) activate("side", key);
        },
        (cause) => {
          if (
            active &&
            cause instanceof ApiError &&
            (cause.status === 404 || cause.status === 410)
          ) {
            pendingTabs.current.delete(id);
            mutate((current) => current);
          }
        },
      );
    }
    return () => {
      active = false;
    };
  }, [activate, mutate, openThread, update, initials, stored, restoreThread, launchFolder]);
  useEffect(() => {
    const threads = tabs.flatMap((tab) => (tab.thread && !tab.hidden ? [tab.thread.id] : []));
    const activeTab = tabs.find((tab) => tab.key === activeKeys.page);
    const sideTab = tabs.find((tab) => tab.key === activeKeys.side);
    const active = activeTab?.thread?.id ?? null;
    const sideActive = sideTab?.thread?.id ?? null;
    const projectIds = Object.fromEntries(
      tabs.flatMap((tab) =>
        tab.thread && !tab.hidden && tab.projectId !== undefined
          ? [[tab.thread.id, tab.projectId]]
          : [],
      ),
    );
    const threadDrafts = Object.fromEntries(
      tabs.flatMap((tab) =>
        tab.thread && !tab.hidden && tab.draft.trim() ? [[tab.thread.id, tab.draft]] : [],
      ),
    );
    const draftTabs = tabs
      .flatMap((tab) =>
        !tab.thread && !tab.hidden && tab.draft.trim()
          ? [
              {
                key: tab.key,
                draft: tab.draft,
                ...(tab.projectId !== undefined ? { projectId: tab.projectId } : {}),
                ...(tab.createdAt ? { createdAt: tab.createdAt } : {}),
              },
            ]
          : [],
      )
      .slice(0, 20);
    // A slow or temporarily unavailable daemon must not erase unresolved tabs
    // or their unsent drafts on the first render after a reload.
    for (const id of pendingTabs.current) {
      if (threads.includes(id)) continue;
      threads.push(id);
      const draft = stored.threadDrafts?.[id];
      if (draft) threadDrafts[id] = draft;
      const project = stored.projectIds?.[id];
      if (project !== undefined) projectIds[id] = project;
    }
    const snapshot = JSON.stringify({
      threads,
      active:
        activeTab && isBlank(activeTab) && stored.active && pendingTabs.current.has(stored.active)
          ? stored.active
          : active,
      sideActive:
        sideTab &&
        isBlank(sideTab) &&
        stored.sideActive &&
        pendingTabs.current.has(stored.sideActive)
          ? stored.sideActive
          : sideActive,
      ...(activeTab && !activeTab.thread ? { activeKey: activeTab.key } : {}),
      ...(sideTab && !sideTab.thread ? { sideActiveKey: sideTab.key } : {}),
      ...(Object.keys(projectIds).length ? { projectIds } : {}),
      ...(Object.keys(threadDrafts).length ? { threadDrafts } : {}),
      ...(draftTabs.length ? { draftTabs } : {}),
    });
    if (snapshot !== readStorage(CHAT_TABS_KEY)) writeStorage(CHAT_TABS_KEY, snapshot);
  }, [tabs, activeKeys, stored]);

  const tabFor = useCallback(
    (surface: ChatSurface) =>
      tabs.find((candidate) => candidate.key === activeKeys[surface]) ??
      tabs[0] ??
      initials[surface],
    [tabs, activeKeys, initials],
  );

  const setConfig = useCallback(
    (surface: ChatSurface, next: ChatConfig) => {
      update(activeKeysRef.current[surface], () => ({ config: next }));
      savePreferences(next);
    },
    [update],
  );
  const loadOlder = useCallback(
    async (surface: ChatSurface) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      if (!current?.thread || current.historyBefore === null || current.loadingHistory) return;
      update(key, () => ({ loadingHistory: true, error: null }));
      try {
        const page = await api.chat.history(current.thread.id, current.historyBefore);
        update(key, (tab) =>
          tab.thread?.id === current.thread?.id && tab.historyBefore === current.historyBefore
            ? { historyBefore: pageCursor(page), messages: [...page.messages, ...tab.messages] }
            : {},
        );
      } catch (cause) {
        update(key, () => ({ error: message(cause, "Older messages could not be loaded.") }));
      } finally {
        update(key, () => ({ loadingHistory: false }));
      }
    },
    [update, find],
  );

  const releaseQueue = useCallback(
    (key: string) => {
      queueHolds.current.get(key)?.abort();
      const controller = new AbortController();
      queueHolds.current.set(key, controller);
      const signal = controller.signal;
      const owns = () => queueHolds.current.get(key) === controller;
      void (async () => {
        let failures = 0;
        try {
          while (!signal.aborted && owns()) {
            await waitToReconnect(
              failures ? reconnectDelay(failures) : 1000,
              signal,
              wakeOnConnectivity,
            );
            if (signal.aborted || !owns()) return;
            const tab = find(key);
            if (!tab?.queueHeld || tab.queued.length === 0) return;
            if (tab.queuePaused || tab.streaming || tab.refreshing) continue;
            if (tab.unsentId && !(await serverAnswers(signal))) {
              failures++;
              continue;
            }
            const threadId = tab.thread?.id;
            if (threadId) {
              try {
                const session = await api.chat.session(threadId);
                if (signal.aborted || !owns()) return;
                if (session.running) continue;
              } catch {
                if (signal.aborted || !owns()) return;
              }
            }
            if (!owns()) return;
            update(key, (current) => (current.queueHeld ? { queueHeld: false } : {}));
            return;
          }
        } finally {
          if (owns()) queueHolds.current.delete(key);
        }
      })();
    },
    [find, update],
  );

  const sendQueued = useCallback(
    async (key: string, userMessage: QueuedMessage) => {
      const current = find(key);
      if (
        !ready ||
        !current ||
        current.streaming ||
        current.refreshing ||
        current.queuePaused ||
        current.queueHeld ||
        current.steering ||
        current.steerDoubt === userMessage.id ||
        current.editingQueuedId ||
        current.error ||
        current.queued[0]?.id !== userMessage.id ||
        streams.current.has(key)
      )
        return;
      const { config, thread } = current;
      const pendingFiles = current.queuedFiles[userMessage.id] ?? [];
      let accepted = false;
      let disconnected = false;
      update(key, (tab) => ({
        sendingQueued: userMessage,
        queued: tab.queued.filter((entry) => entry.id !== userMessage.id),
        messages: [...tab.messages, { ...userMessage, timestamp: Date.now() }],
        streaming: true,
        stopRequested: false,
        streamText: "",
        activity: [],
        error: null,
        runId: "",
        assistantId: crypto.randomUUID(),
        interjectionSegments: [],
        respondingAgent: config.agent,
        turn: undefined,
      }));
      const post = async (signal: AbortSignal): Promise<Response> => {
        if ((await find(key)?.queueWrite) === false || scope !== queueScope())
          throw new ApiError("Queue ownership changed. Reload before sending.", 409, null);
        let workspace = current.workspace;
        if (!thread && !workspace) {
          const ssh = await api.ssh.get();
          const last = current.projectId ? undefined : folderHistory(ssh.host).last;
          workspace = { host: ssh.host, ...(last ? { cwd: last } : {}), worktree: false };
        }
        if (!thread && workspace?.cwd) rememberFolder(workspace.host ?? null, workspace.cwd);
        const modes = permissionModes(
          thread?.capabilities ??
            (
              await queryClient.fetchQuery({
                queryKey: ["agent-capabilities", config.agent, thread?.id],
                queryFn: () => api.chat.capabilities(config.agent, thread?.id),
                staleTime: 30000,
              })
            ).capabilities,
        );
        const payload = {
          ...(!thread && current.projectId ? { projectId: current.projectId } : {}),
          messages: [{ role: "user", content: userMessage.content }],
          clientMessageId: userMessage.id,
          agent: config.agent,
          providerId: config.providerId,
          model: config.model,
          agentOptions: config.agentOptions,
          // An open conversation keeps its stored choice; only a new one adopts
          // the composer value.
          ...(thread
            ? {}
            : {
                sendWhileRunning: config.sendWhileRunning,
                ...(supportsSessionGoal(config.agent, undefined, workspace)
                  ? { supervisor: config.supervisor, supervisorOptions: config.supervisorOptions }
                  : {}),
              }),
          ...(config.permissionMode && modes.length
            ? {
                permissionMode: modes.includes(config.permissionMode)
                  ? config.permissionMode
                  : "default",
              }
            : {}),
          ...(thread ? { threadId: thread.id } : { workspace }),
          context: { source: "webchat", route: currentRoute() },
        };
        const files = current.queuedFiles[userMessage.id] ?? [];
        let form: FormData | undefined;
        if (files.length) {
          form = new FormData();
          form.set("payload", JSON.stringify(payload));
          for (const file of files) form.append("files", file, file.name);
        }
        return fetch(`${getApiUrl()}/chat/${form ? "uploads" : "stream"}`, {
          method: "POST",
          headers: {
            "X-Orc-Source": "ui",
            ...(desktopBridge()?.preview ? { "X-Orc-Desktop-Client": desktopClientId() } : {}),
            ...activeApiHeaders(),
            ...(!form ? { "Content-Type": "application/json" } : {}),
          },
          credentials: "include",
          body: form ?? JSON.stringify(payload),
          signal,
        });
      };
      const followed = await follow(
        key,
        (signal) =>
          post(signal).catch((cause) => {
            disconnected = !(cause instanceof ApiError);
            throw cause;
          }),
        () => {
          accepted = true;
          update(key, () => ({ sendingQueued: undefined, unsentId: undefined }));
        },
        thread ? undefined : { messageId: userMessage.id },
      );
      if (followed === "busy") {
        update(key, (tab) => ({
          sendingQueued: undefined,
          messages: tab.messages.filter((entry) => entry.id !== userMessage.id),
          queued: tab.queued.some((entry) => entry.id === userMessage.id)
            ? tab.queued
            : [userMessage, ...tab.queued],
          streaming: false,
          streamText: "",
          activity: [],
          error: null,
          queueHeld: true,
          runId: "",
          turn: undefined,
        }));
        releaseQueue(key);
        return;
      }
      const after = find(key);
      // false = the server had no turn; its fresh messages show whether this send was
      // stored. A new chat has no thread to inspect, so an error means the send was lost.
      const lost =
        !accepted &&
        !!after &&
        (after.thread
          ? followed === false
            ? !after.messages.some((entry) => entry.id === userMessage.id)
            : !!after.error
          : !!after.error);
      if (lost) {
        // The server drops a repeat of a message it already stored, so one resend is safe.
        const resend = disconnected && after.unsentId !== userMessage.id;
        update(key, (tab) => ({
          sendingQueued: undefined,
          messages: tab.messages.filter((entry) => entry.id !== userMessage.id),
          queued: tab.queued.some((entry) => entry.id === userMessage.id)
            ? tab.queued
            : [userMessage, ...tab.queued],
          queuePaused: tab.queuePaused || !resend,
          queueHeld: resend,
          unsentId: disconnected ? userMessage.id : undefined,
          // A new chat keeps the server's rejection reason but never points at
          // Refresh, which is a no-op without a thread.
          error: disconnected ? null : lostSendError(tab),
        }));
        if (resend) releaseQueue(key);
        return;
      }
      update(key, (tab) => ({
        sendingQueued: undefined,
        unsentId: undefined,
        queuedFiles: Object.fromEntries(
          Object.entries(tab.queuedFiles).filter(([id]) => id !== userMessage.id),
        ),
        ...(!accepted && pendingFiles.length ? { files: [...pendingFiles, ...tab.files] } : {}),
      }));
    },
    [ready, follow, update, find, releaseQueue, queryClient, scope],
  );
  // Queued messages can predate the first stream event or survive a reconnect.
  // Tell each live run once, without moving drafts or attachments off-device.
  const yielded = useRef(new Set<string>());
  useEffect(() => {
    if (!ready) return;
    const live = new Set<string>();
    for (const tab of tabs) {
      const { runId, key } = tab;
      if (!tab.config.supervisor || !tab.streaming || !runId) continue;
      if (tab.queued.every((entry) => entry.id === tab.steering || steersSoon(tab, entry)))
        continue;
      live.add(runId);
      if (yielded.current.has(runId)) continue;
      void api.chat.yieldToQueue(runId).catch((cause) => {
        update(key, (current) =>
          current.runId === runId && current.streaming && current.queued.length
            ? {
                queueWarning: message(cause, "Could not give the queue priority. Pause the goal."),
              }
            : {},
        );
      });
    }
    yielded.current = live;
  }, [tabs, ready, update]);

  // Reserve a turn synchronously before opening its stream. Background tabs drain their
  // own queues, and an error or explicit Stop leaves remaining messages pending.
  useEffect(() => {
    if (!ready) return;
    for (const tab of tabs) {
      if (
        tab.queued.length &&
        !tab.streaming &&
        !tab.refreshing &&
        !tab.error &&
        !tab.queuePaused &&
        !tab.queueHeld &&
        !tab.steering &&
        tab.steerDoubt !== tab.queued[0]?.id &&
        !tab.editingQueuedId &&
        !streams.current.has(tab.key)
      ) {
        void sendQueued(tab.key, tab.queued[0]);
      }
    }
  }, [tabs, ready, sendQueued]);

  // Keyed so an awaited steer can queue into the conversation that asked for it,
  // even if another tab became active meanwhile.
  const queueFor = useCallback(
    async (key: string, input: string, files = find(key)?.files, steer = false) => {
      if (!ready || !files || (!input.trim() && !files.length)) return;
      const entry: QueuedMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content: input.trim() || "Please inspect the attached files.",
        timestamp: Date.now(),
        ...(steer ? { steer } : {}),
      };
      update(key, (tab) => ({
        queued: [...tab.queued, entry],
        // A refused text-only steer must leave the next draft's attachments alone.
        ...(files.length
          ? { files: [], queuedFiles: { ...tab.queuedFiles, [entry.id]: files } }
          : {}),
        // An explicit new send resumes a stopped queue.
        queuePaused: false,
        error: tab.streaming && !steer ? tab.error : null,
      }));
      const current = find(key);
      if (current?.steerDoubt && !current.streaming) void syncThread(key);
    },
    [ready, find, update, syncThread],
  );
  const send = useCallback(
    (surface: ChatSurface, input: string) => queueFor(activeKeysRef.current[surface], input),
    [queueFor],
  );

  const stop = useCallback(
    (key: string) => {
      const current = find(key);
      if (!current?.streaming || current.stopRequested) return;
      update(key, () => ({ stopRequested: true, error: null }));
      if (current.runId) cancelRun(key, current.runId);
    },
    [cancelRun, find, update],
  );

  const cancel = useCallback(
    (surface: ChatSurface) => {
      const key = activeKeysRef.current[surface];
      update(key, () => ({ queuePaused: true }));
      stop(key);
    },
    [stop, update],
  );

  const setChildWork = useCallback(
    (surface: ChatSurface, workingChildren: number, waitingChildren: number) =>
      update(activeKeysRef.current[surface], (current) =>
        current.workingChildren === workingChildren && current.waitingChildren === waitingChildren
          ? {}
          : { workingChildren, waitingChildren },
      ),
    [update],
  );

  const editQueued = useCallback(
    (surface: ChatSurface, id: string | null, content?: string) => {
      const key = activeKeysRef.current[surface];
      update(key, (tab) => {
        if (id && (id === tab.steering || !tab.queued.some((entry) => entry.id === id))) return {};
        if (content !== undefined && !content.trim()) return {};
        // Edited text is a new message: its old ID may already be in the conversation.
        const doubted = content !== undefined && !!id && tab.steerDoubt === id;
        return {
          ...(doubted ? { steerDoubt: undefined } : {}),
          editingQueuedId: content === undefined ? id : null,
          queuedDraft:
            content === undefined
              ? (tab.queued.find((entry) => entry.id === id)?.content ?? "")
              : "",
          queued:
            content === undefined
              ? tab.queued
              : tab.queued.map((entry) =>
                  entry.id === id
                    ? {
                        ...entry,
                        ...(doubted ? { id: crypto.randomUUID() } : {}),
                        content: content.trim(),
                      }
                    : entry,
                ),
        };
      });
    },
    [update],
  );

  const setDraft = useCallback(
    (key: string, next: string | ((current: string) => string)) =>
      update(key, (tab) => {
        const draft = typeof next === "function" ? next(tab.draft) : next;
        return {
          draft,
          ...(!tab.thread && !tab.draft.trim() && draft.trim() ? { createdAt: Date.now() } : {}),
        };
      }),
    [update],
  );
  const removeQueued = useCallback(
    (surface: ChatSurface, id: string) =>
      update(activeKeysRef.current[surface], (tab) =>
        tab.steering === id
          ? {}
          : {
              queued: tab.queued.filter((entry) => entry.id !== id),
              queueHeld: tab.queued.some((entry) => entry.id !== id) && tab.queueHeld,
              queuedFiles: Object.fromEntries(
                Object.entries(tab.queuedFiles).filter(([key]) => key !== id),
              ),
              ...(tab.editingQueuedId === id ? { editingQueuedId: null, queuedDraft: "" } : {}),
            },
      ),
    [update],
  );
  const setQueuedDraft = useCallback(
    (surface: ChatSurface, queuedDraft: string) =>
      update(activeKeysRef.current[surface], () => ({ queuedDraft })),
    [update],
  );

  const forceQueued = useCallback(
    async (surface: ChatSurface, id: string) => {
      const key = activeKeysRef.current[surface];
      const tab = find(key);
      const queued = tab?.queued.find((entry) => entry.id === id);
      if (!tab || !queued || tab.refreshing || tab.editingQueuedId || tab.steering === id) return;
      const entry: QueuedMessage = { ...queued, steer: undefined };
      const stream = streams.current.get(key);
      queueHolds.current.get(key)?.abort();
      update(key, () => ({
        queued: [entry, ...tab.queued.filter((item) => item.id !== id)],
        queuePaused: false,
        queueHeld: false,
        unsentId: undefined,
        error: null,
        // This turn is about to stop, so nothing else should steer into it.
        ...(tab.streaming
          ? { steerRetry: { runId: tab.runId, attempts: 0, waiting: false, held: true } }
          : {}),
      }));
      if (!tab.streaming && tab.steerDoubt) void syncThread(key);
      if (!tab.streaming || (await find(key)?.queueWrite) === false) return;
      const current = find(key);
      // The running stream can receive its first ID while the queue write commits.
      if (
        stream &&
        streams.current.get(key) === stream &&
        current?.queued[0] === entry &&
        (!tab.runId || current.runId === tab.runId) &&
        scope === queueScope()
      )
        stop(key);
    },
    [find, stop, update, scope, syncThread],
  );
  const moveQueued = useCallback(
    (surface: ChatSurface, id: string, direction: -1 | 1) => {
      update(activeKeysRef.current[surface], (tab) => {
        const index = tab.queued.findIndex((entry) => entry.id === id);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= tab.queued.length) return {};
        const queued = [...tab.queued];
        const moved = queued[index];
        if (!moved) return {};
        queued.splice(index, 1);
        queued.splice(target, 0, moved);
        return { queued };
      });
    },
    [update],
  );

  const steeringRequest = useRef<{
    key: string;
    runId: string;
    input: string;
    requestId: string;
  } | null>(null);
  // "unavailable" means the turn cannot take the message now (no live run in this
  // API, capability withdrawn, steering limit). It is not a failure: the caller
  // queues the message instead of asking the user to fix something.
  const steerInput = useCallback(
    async (
      key: string,
      input: string,
      requestId: string,
      retry: boolean,
    ): Promise<"steered" | "unavailable" | "unconfirmed" | "failed"> => {
      const current = find(key);
      if (!current?.streaming || !current.runId) return "unavailable";
      const runId = current.runId;
      try {
        const thread = await api.chat
          .steer(runId, input, requestId)
          .catch(async (cause: unknown) => {
            // Only the provider acknowledgement clears the persisted dispatch status.
            if (
              !current.thread ||
              (!retry &&
                cause instanceof ApiError &&
                cause.status < 500 &&
                cause.code !== STEER_UNCONFIRMED)
            )
              throw cause;
            const saved = await api.chat
              .get(current.thread.id, AbortSignal.timeout(5000))
              .catch(() => null);
            const receipt = saved?.messages.find((m) => m.id === requestId);
            if (
              !saved ||
              !receipt ||
              receipt.role !== "user" ||
              receipt.content !== input.trim() ||
              receipt.activity?.some((a) => a.id === `steering:${requestId}`)
            ) {
              if (retry && cause instanceof ApiError && cause.status === 409)
                throw new ApiError(
                  "Delivery could not be confirmed. Check this conversation before resending.",
                  409,
                  STEER_UNCONFIRMED,
                );
              throw cause;
            }
            return saved;
          });
        const delivered = thread.messages.find((message) => message.id === requestId) ?? {
          id: requestId,
          role: "user" as const,
          content: input,
          timestamp: Date.now(),
        };
        const tab = find(key);
        if (tab?.thread?.id === thread.id && tab.runId === runId && tab.streaming)
          update(key, (fresh) => {
            const change = withInterjection(fresh, delivered);
            return {
              thread,
              error: null,
              ...change,
              ...(change.sealedId
                ? { interjectionSegments: [...fresh.interjectionSegments, change.sealedId] }
                : {}),
            };
          });
        else {
          // The turn ended (or another started) while delivery was in flight: the
          // stored thread owns the order now, and splitting the live buffer would
          // misplace the message. Reconcile from storage instead.
          update(key, () => ({ error: null }));
          void syncThread(key);
        }
        return "steered";
      } catch (cause) {
        const unconfirmed = cause instanceof ApiError && cause.code === STEER_UNCONFIRMED;
        // A plain conflict means the turn cannot take the message: queueing is safe.
        // An unconfirmed steer may already be in the conversation, so resending it
        // would duplicate both the text and the turn.
        if (cause instanceof ApiError && cause.status === 409 && !unconfirmed) return "unavailable";
        update(key, () => ({
          error: message(cause, "The message could not be sent into the active response."),
        }));
        return unconfirmed ? "unconfirmed" : "failed";
      }
    },
    [find, update, syncThread],
  );
  const refusedSteer = useCallback(
    (key: string, id: string, place: (queued: QueuedMessage[]) => QueuedMessage[]) => {
      const tab = find(key);
      if (!tab) return;
      const attempts = tab.steerRetry?.runId === tab.runId ? tab.steerRetry.attempts + 1 : 1;
      const steerRetry: SteerRetry = {
        runId: tab.runId,
        attempts,
        waiting: true,
        // A refusal stops a goal's review, so its message opens the next turn instead.
        held: !!tab.config.supervisor && hasOutput(tab),
      };
      update(key, (current) => ({
        steering: undefined,
        steerRetry,
        // The dispatch event can arrive before the refusal that rolls it back.
        messages: current.messages.filter((entry) => entry.id !== id),
        queued: place(current.queued),
      }));
      window.setTimeout(
        () =>
          update(key, (current) =>
            current.steerRetry === steerRetry
              ? { steerRetry: { ...steerRetry, waiting: false } }
              : {},
          ),
        reconnectDelay(attempts),
      );
    },
    [find, update],
  );
  /** Steers now, or queues behind the messages that are already waiting to steer. */
  const sendSteer = useCallback(
    async (key: string, input: string): Promise<"steered" | "queued" | "failed"> => {
      const current = find(key);
      if (!current) return "failed";
      const previous = steeringRequest.current;
      const retry =
        previous?.key === key && previous.runId === current.runId && previous.input === input;
      if (
        !canSteer(current) ||
        current.steering ||
        (!retry && current.queued.some((entry) => wantsToSteer(current, entry)))
      ) {
        await queueFor(key, input, [], true);
        return "queued";
      }
      const requestId = retry ? previous.requestId : crypto.randomUUID();
      const earlier = new Set(current.queued.map((entry) => entry.id));
      steeringRequest.current = { key, runId: current.runId, input, requestId };
      update(key, () => ({ steering: requestId }));
      setResponding(true);
      const outcome = await steerInput(key, input, requestId, retry);
      setResponding(false);
      const entry: QueuedMessage = {
        id: requestId,
        role: "user",
        content: input.trim(),
        timestamp: Date.now(),
        steer: true,
      };
      const place = (queued: QueuedMessage[]) => {
        const index = queued.map((item) => earlier.has(item.id)).lastIndexOf(true) + 1;
        return [...queued.slice(0, index), entry, ...queued.slice(index)];
      };
      const overtaken =
        outcome === "failed" && !!find(key)?.queued.some((item) => !earlier.has(item.id));
      if (
        (outcome === "steered" || outcome === "unavailable" || overtaken) &&
        steeringRequest.current?.requestId === requestId
      )
        steeringRequest.current = null;
      if (outcome === "unavailable") {
        refusedSteer(key, requestId, place);
        update(key, (tab) => (tab.stopRequested ? {} : { queuePaused: false, error: null }));
        return "queued";
      }
      if (overtaken) {
        update(key, (tab) => ({
          steering: undefined,
          queuePaused: true,
          steerDoubt: requestId,
          queued: place(tab.queued),
        }));
        return "queued";
      }
      update(key, (tab) => ({
        steering: undefined,
        ...(outcome === "steered" && tab.draft === input ? { draft: "" } : {}),
      }));
      return outcome === "steered" ? "steered" : "failed";
    },
    [find, queueFor, refusedSteer, steerInput, update],
  );
  const steerQueued = useCallback(
    async (key: string, id: string) => {
      const runId = find(key)?.runId;
      update(key, () => ({ steering: id }));
      const owned = (await find(key)?.queueWrite) !== false && scope === queueScope();
      const current = find(key);
      const entry = current && nextSteer(current);
      if (!owned || !entry || entry.id !== id || current.runId !== runId) {
        update(key, () => ({
          steering: undefined,
          ...(owned
            ? {}
            : {
                queuePaused: true,
                error: "Queue ownership changed. Reload before sending.",
              }),
        }));
        return;
      }
      const outcome = await steerInput(key, entry.content, id, false);
      if (outcome === "unavailable") {
        refusedSteer(key, id, (queued) => queued);
        return;
      }
      update(key, (tab) =>
        outcome === "failed"
          ? { steering: undefined, queuePaused: true, steerDoubt: id }
          : {
              steering: undefined,
              steerRetry: undefined,
              ...(tab.steerDoubt === id ? { steerDoubt: undefined } : {}),
              queued: tab.queued.filter((item) => item.id !== id),
            },
      );
    },
    [find, refusedSteer, scope, steerInput, update],
  );
  useEffect(() => {
    if (!ready) return;
    for (const tab of tabs) {
      const entry = tab.steering ? undefined : nextSteer(tab);
      if (entry) void steerQueued(tab.key, entry.id);
    }
  }, [tabs, ready, steerQueued]);
  const deliver = useCallback(
    async (surface: ChatSurface, input: string): Promise<"steered" | "queued" | "failed"> => {
      const key = activeKeysRef.current[surface];
      const checking = find(key)?.checkingFiles;
      if (checking && !(await checking)) return "failed";
      const current = find(key);
      if (!ready || !current) return "failed";
      if (
        current.streaming &&
        current.config.sendWhileRunning === "steer" &&
        !current.files.length &&
        canSteerText(current, input)
      )
        return sendSteer(key, input);
      await queueFor(key, input, current.files);
      return "queued";
    },
    [find, queueFor, ready, sendSteer],
  );
  const steer = useCallback(
    async (surface: ChatSurface) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      if (
        !current?.streaming ||
        !current.runId ||
        !current.draft.trim() ||
        current.files.length ||
        responding
      )
        return;
      const input = current.draft;
      const outcome = canSteerText(current, input)
        ? await sendSteer(key, input)
        : await queueFor(key, input, current.files);
      if (outcome !== "failed")
        update(key, (tab) => ({ draft: tab.draft === input ? "" : tab.draft }));
    },
    [find, queueFor, responding, sendSteer, update],
  );

  const respondPermission = useCallback(
    async (
      surface: ChatSurface,
      decision: "approved" | "session" | "denied",
      feedback?: string,
    ) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      const pending = current?.permissions[0];
      if (!current || !pending || responding) return;
      setResponding(true);
      try {
        await api.chat.permission(current.runId, pending.requestId, decision, feedback);
        update(key, (tab) => ({
          permissions: tab.permissions.filter((request) => request.requestId !== pending.requestId),
        }));
      } catch (cause) {
        update(key, () => ({ error: message(cause, "Permission could not be sent.") }));
      } finally {
        setResponding(false);
      }
    },
    [responding, update, find],
  );
  const respondQuestion = useCallback(
    async (surface: ChatSurface, answers: Record<string, string[]>) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      const pending = current?.questions[0];
      if (!current || !pending || responding) return;
      setResponding(true);
      try {
        const runId = current.runId;
        const { message: recorded } = await api.chat.answer(runId, pending.requestId, answers);
        const tab = find(key);
        const live = tab?.runId === runId && tab.streaming;
        update(key, (fresh) => {
          const change: Partial<InterjectionChange> = live ? withInterjection(fresh, recorded) : {};
          return {
            questions: fresh.questions.filter((request) => request.requestId !== pending.requestId),
            ...change,
            ...(change.sealedId
              ? { interjectionSegments: [...fresh.interjectionSegments, change.sealedId] }
              : {}),
          };
        });
        if (!live) void syncThread(key);
      } catch (cause) {
        update(key, () => ({ error: message(cause, "Answer could not be sent.") }));
      } finally {
        setResponding(false);
      }
    },
    [responding, update, find, syncThread],
  );
  const changePermissions = useCallback(
    async (surface: ChatSurface, next: ChatConfig) => {
      const key = activeKeysRef.current[surface];
      setConfig(surface, next);
      const current = find(key);
      const mode = next.permissionMode;
      if (!mode || !current?.streaming || !current.runId) return;
      try {
        const updated = await api.chat.permissionMode(current.runId, mode);
        update(key, (tab) =>
          tab.thread?.id === updated.id
            ? {
                thread: updated,
                config: {
                  ...tab.config,
                  permissionMode: updated.config.permissionMode,
                  agentOptions: updated.config.agentOptions,
                },
              }
            : {},
        );
      } catch (cause) {
        update(key, () => ({ error: message(cause, "Permissions could not be changed.") }));
      }
    },
    [setConfig, update, find],
  );
  const changeModel = useCallback(
    async (surface: ChatSurface, model: string) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      if (!current || model === current.config.model) return;
      if (
        !current.thread ||
        (current.config.providerId &&
          current.config.providerId !==
            (current.thread.config.providerId ?? current.thread.config.agent))
      ) {
        setConfig(surface, { ...current.config, model });
        return;
      }
      const threadId = current.thread.id;
      // Keep the tab until a failed save can roll back its optimistic choice.
      update(key, (tab) => ({
        config: { ...tab.config, model },
        pendingModelSaves: (tab.pendingModelSaves ?? 0) + 1,
      }));
      try {
        const saved = await api.chat.configure(threadId, { model });
        update(key, (tab) =>
          tab.thread?.id === threadId && tab.config.model === model
            ? {
                thread: {
                  ...tab.thread,
                  config: { ...tab.thread.config, model: saved.config.model },
                },
              }
            : {},
        );
      } catch (cause) {
        update(key, (tab) =>
          tab.thread?.id === threadId && tab.config.model === model
            ? {
                config: { ...tab.config, model: current.config.model },
                error: message(cause, "The model could not be saved."),
              }
            : {},
        );
      } finally {
        update(key, (tab) => ({ pendingModelSaves: (tab.pendingModelSaves ?? 1) - 1 }));
      }
    },
    [find, setConfig, update],
  );
  const changePreference = useCallback(
    async (
      surface: ChatSurface,
      patch: Partial<Pick<ChatConfig, "sendWhileRunning" | "supervisor" | "supervisorOptions">> & {
        clearGoal?: true;
      },
    ) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      if (!current) return;
      if (!current.thread) {
        if (patch.clearGoal) return false;
        update(key, (tab) => ({ config: { ...tab.config, ...patch } }));
        return true;
      }
      try {
        const updated = await api.chat.configure(current.thread.id, patch);
        if (patch.clearGoal) {
          update(key, (tab) =>
            tab.thread?.id === updated.id ? { thread: updated, config: updated.config } : {},
          );
          return true;
        }
        // The stored snapshot may predate the live turn's steering capability.
        update(key, (tab) =>
          tab.thread?.id === updated.id
            ? {
                config: { ...tab.config, ...patch },
                thread: {
                  ...tab.thread,
                  supervision: updated.supervision,
                  config: { ...tab.thread.config, ...patch },
                },
              }
            : {},
        );
        return true;
      } catch (cause) {
        update(key, () => ({
          error: message(cause, "The session preference could not be saved."),
        }));
        return false;
      }
    },
    [find, update],
  );
  const applyAgentOptions = useCallback(
    async (surface: ChatSurface, agent: string, options: ChatAgentOptions) => {
      const key = activeKeysRef.current[surface];
      const current = find(key);
      if (!current) return false;
      const agentOptions = { ...current.config.agentOptions, [agent]: options };
      if (current.thread) await api.chat.configure(current.thread.id, { agentOptions });
      update(key, (tab) =>
        tab.config.agent === agent
          ? {
              config: {
                ...tab.config,
                agentOptions: { ...tab.config.agentOptions, [agent]: options },
              },
            }
          : {},
      );
      return true;
    },
    [update, find],
  );
  const addFiles = useCallback(
    (surface: ChatSurface, files: File[]) => {
      const key = activeKeysRef.current[surface];
      const previous = find(key)?.checkingFiles;
      // Serialize rapid pastes per draft, including comparisons still in flight at send time.
      const stage = async () => {
        if (previous) await previous;
        const current = find(key);
        if (!current) return false;
        const next = [...current.files];
        let size = next.reduce((sum, file) => sum + file.size, 0);
        for (const file of new Set(files)) {
          if (next.includes(file)) continue;
          if (file.type.startsWith("image/")) {
            const candidates = next.filter(
              (other) => other.size === file.size && other.type.startsWith("image/"),
            );
            if (candidates.length && (await sameImage(file, candidates))) continue;
          }
          size += file.size;
          if (next.length >= UPLOAD_MAX_FILES || size > UPLOAD_MAX_BYTES) {
            update(key, () => ({ error: "Attach at most 10 files, totaling at most 20 MB" }));
            return false;
          }
          next.push(file);
        }
        const added = next.slice(current.files.length);
        update(key, (tab) => ({ files: [...tab.files, ...added], error: null }));
        return true;
      };
      const pending: Promise<boolean> = stage()
        .catch(() => {
          update(key, () => ({ error: "Could not read the image. Try attaching it again." }));
          return false;
        })
        .finally(() => {
          if (find(key)?.checkingFiles === pending)
            update(key, () => ({ checkingFiles: undefined }));
        });
      update(key, () => ({ checkingFiles: pending }));
    },
    [find, update],
  );
  const removeFile = useCallback(
    (surface: ChatSurface, index: number) =>
      update(activeKeysRef.current[surface], (current) => ({
        files: current.files.filter((_, candidate) => candidate !== index),
      })),
    [update],
  );
  const setWorkspace = useCallback(
    (surface: ChatSurface, workspace: ChatWorkspace) =>
      update(activeKeysRef.current[surface], (current) =>
        current.thread || current.streaming
          ? {}
          : {
              workspace,
              ...(workspace.cwd
                ? { projectId: workspace.host ? null : projectForCwd(workspace.cwd) }
                : {}),
            },
      ),
    [projectForCwd, update],
  );

  return {
    projectScope: selectedProject ?? "all",
    tabs,
    activeKeys,
    tabFor,
    handoff,
    selectTab: activate,
    closeTab,
    setThreadProject,
    newTab,
    startAgentConversation,
    selectProvider,
    showThread,
    addFiles,
    removeFile,
    setDraft,
    setQueuedDraft,
    editQueued,
    removeQueued,
    moveQueued,
    forceQueued,
    refresh,
    setChildWork,
    setWorkspace,
    setConfig,
    changePermissions,
    changeModel,
    changePreference,
    applyAgentOptions,
    ready,
    openThread,
    loadOlder,
    steer,
    respondPermission,
    respondQuestion,
    responding,
    queueFor,
    send,
    deliver,
    cancel,
  };
}

type ChatStore = ReturnType<typeof useChatStore>;

// Start on a user turn so a page never splits a grouped assistant response.
function previousPage(messages: ChatMessage[], end: number) {
  let start = Math.max(0, end - 60);
  while (start > 0 && messages[start]?.role === "assistant") start--;
  return start;
}

function useChatSurfaceController(
  store: ChatStore,
  surface: ChatSurface,
  workspacePicker: {
    session: FolderPickerSession;
    owner: { key: string; surface: ChatSurface } | null;
    setOwner: (owner: { key: string; surface: ChatSurface } | null) => void;
  },
) {
  const tab = store.tabFor(surface);
  const activeKey = tab.key;
  const workspacePickerSession = workspacePicker.session;
  const { owner, setOwner } = workspacePicker;
  const workspacePickerOpen =
    owner?.key === activeKey &&
    (owner.surface === surface || store.tabFor(owner.surface).key !== activeKey);
  const setWorkspacePickerOpen = useCallback(
    (open: boolean) => setOwner(open ? { key: activeKey, surface } : null),
    [setOwner, activeKey, surface],
  );

  const selectTab = useCallback(
    (key: string) => store.selectTab(surface, key),
    [store.selectTab, surface],
  );
  const newTab = useCallback(
    (options?: { projectId?: string | null; fresh?: boolean; workspace?: ChatWorkspace }) =>
      store.newTab(surface, options),
    [store.newTab, surface],
  );
  const startAgentConversation = useCallback(
    (
      agent: string,
      providerId?: string,
      model?: string,
      options?: ChatAgentOptions,
      permissionMode?: ChatConfig["permissionMode"],
    ) => store.startAgentConversation(surface, agent, providerId, model, options, permissionMode),
    [store.startAgentConversation, surface],
  );
  const selectProvider = useCallback(
    (profile: ProviderProfile) => store.selectProvider(surface, profile),
    [store.selectProvider, surface],
  );
  const showThread = useCallback(
    (id: string) => store.showThread(surface, id),
    [store.showThread, surface],
  );
  const openThread = useCallback(
    (
      next: ChatThread,
      options?: { activate?: boolean; follow?: boolean; projectId?: string | null },
    ) => store.openThread(surface, next, options),
    [store.openThread, surface],
  );
  const addFiles = useCallback(
    (files: File[]) => store.addFiles(surface, files),
    [store.addFiles, surface],
  );
  const removeFile = useCallback(
    (index: number) => store.removeFile(surface, index),
    [store.removeFile, surface],
  );
  const setDraft = useCallback(
    (next: string | ((current: string) => string)) => store.setDraft(activeKey, next),
    [store.setDraft, activeKey],
  );
  const setQueuedDraft = useCallback(
    (queuedDraft: string) => store.setQueuedDraft(surface, queuedDraft),
    [store.setQueuedDraft, surface],
  );
  const editQueued = useCallback(
    (id: string | null, content?: string) => store.editQueued(surface, id, content),
    [store.editQueued, surface],
  );
  const removeQueued = useCallback(
    (id: string) => store.removeQueued(surface, id),
    [store.removeQueued, surface],
  );
  const moveQueued = useCallback(
    (id: string, direction: -1 | 1) => store.moveQueued(surface, id, direction),
    [store.moveQueued, surface],
  );
  const forceQueued = useCallback(
    (id: string) => store.forceQueued(surface, id),
    [store.forceQueued, surface],
  );
  const refresh = useCallback(
    (rebuild?: boolean, recover?: boolean) => store.refresh(surface, rebuild, recover),
    [store.refresh, surface],
  );
  const setChildWork = useCallback(
    (workingChildren: number, waitingChildren: number) =>
      store.setChildWork(surface, workingChildren, waitingChildren),
    [store.setChildWork, surface],
  );
  const openWorkspacePicker = useCallback(
    (initial: string) => {
      workspacePickerSession.reset(initial);
      setOwner({ key: activeKey, surface });
    },
    [workspacePickerSession.reset, setOwner, activeKey, surface],
  );
  const setWorkspace = useCallback(
    (workspace: ChatWorkspace) => store.setWorkspace(surface, workspace),
    [store.setWorkspace, surface],
  );
  const setConfig = useCallback(
    (next: ChatConfig) => store.setConfig(surface, next),
    [store.setConfig, surface],
  );
  const changePermissions = useCallback(
    (next: ChatConfig) => store.changePermissions(surface, next),
    [store.changePermissions, surface],
  );
  const changeModel = useCallback(
    (model: string) => store.changeModel(surface, model),
    [store.changeModel, surface],
  );
  const changePreference = useCallback(
    (patch: Parameters<typeof store.changePreference>[1]) => store.changePreference(surface, patch),
    [store.changePreference, surface],
  );
  const applyAgentOptions = useCallback(
    (agent: string, options: ChatAgentOptions) => store.applyAgentOptions(surface, agent, options),
    [store.applyAgentOptions, surface],
  );
  // Imported history already has a provider cursor. Saved chats have the whole
  // transcript in memory, but only the visible page needs a rendering runtime.
  const threadId = tab.thread?.id;
  const [page, setPage] = useState<{ id: string | undefined; start: number }>({
    id: undefined,
    start: 0,
  });
  let start = page.start;
  if (page.id !== threadId || (start >= tab.messages.length && start > 0)) {
    start =
      threadId && tab.historyBefore === null ? previousPage(tab.messages, tab.messages.length) : 0;
    setPage({ id: threadId, start });
  }
  const displayMessages = useMemo(
    () => (start ? tab.messages.slice(start) : tab.messages),
    [start, tab.messages],
  );
  const loadOlder = useCallback(
    async (messageId?: string) => {
      if (!start) return store.loadOlder(surface);
      // Follow an inventory link in one render instead of mounting every intervening page.
      const target = messageId ? tab.messages.findIndex((message) => message.id === messageId) : -1;
      const end = messageId ? target + 1 : start;
      setPage({ id: threadId, start: previousPage(tab.messages, end) });
    },
    [start, store.loadOlder, surface, threadId, tab.messages],
  );
  const steer = useCallback(() => store.steer(surface), [store.steer, surface]);
  const respondPermission = useCallback(
    (decision: "approved" | "session" | "denied", feedback?: string) =>
      store.respondPermission(surface, decision, feedback),
    [store.respondPermission, surface],
  );
  const respondQuestion = useCallback(
    (answers: Record<string, string[]>) => store.respondQuestion(surface, answers),
    [store.respondQuestion, surface],
  );
  const sendGoal = (condition: string) => store.queueFor(activeKey, `/goal ${condition}`, []);
  const send = useCallback((input: string) => store.send(surface, input), [store.send, surface]);
  const deliver = useCallback(
    (input: string) => store.deliver(surface, input),
    [store.deliver, surface],
  );
  const cancel = useCallback(() => store.cancel(surface), [store.cancel, surface]);

  return {
    surface,
    projectScope: store.projectScope,
    projectId: tab.projectId ?? null,
    tabs: store.tabs,
    activeKey,
    selectTab,
    closeTab: store.closeTab,
    setThreadProject: store.setThreadProject,
    newTab,
    startAgentConversation,
    selectProvider,
    showThread,
    messages: tab.messages,
    displayMessages,
    hiddenMessages: start,
    draft: tab.draft,
    files: tab.files,
    addFiles,
    removeFile,
    setDraft,
    queued: tab.steering
      ? tab.queued.filter(
          (entry) =>
            entry.id !== tab.steering || !tab.messages.some((item) => item.id === entry.id),
        )
      : tab.queued,
    steersSoon: (entry: QueuedMessage) => steersSoon(tab, entry),
    queuePaused: tab.queuePaused,
    unsent: hasUnsentMessage(tab),
    queueWarning: tab.queueWarning,
    queueSaving: tab.queueSaving,
    editingQueuedId: tab.editingQueuedId,
    queuedDraft: tab.queuedDraft,
    setQueuedDraft,
    editQueued,
    removeQueued,
    moveQueued,
    forceQueued,
    streaming: tab.streaming,
    stopRequested: tab.stopRequested,
    reconnecting: tab.reconnecting,
    refreshing: tab.refreshing,
    refresh,
    setChildWork,
    streamText: tab.streamText,
    activity: tab.activity,
    error: tab.error,
    activityFailed: tab.activityFailed,
    workspace: tab.workspace,
    workspacePickerSession,
    workspacePickerOpen,
    setWorkspacePickerOpen,
    openWorkspacePicker,
    setWorkspace,
    config: tab.config,
    setConfig,
    changePermissions,
    changeModel,
    changePreference,
    canSteerLive: steersLive(tab),
    supportsGoal: supportsSessionGoal(tab.config.agent, tab.thread, tab.workspace),
    steerAvailable: canSteer(tab),
    applyAgentOptions,
    ready: store.ready,
    thread: tab.thread,
    openThread,
    historyBefore: tab.historyBefore,
    loadingHistory: tab.loadingHistory,
    loadOlder,
    permission: tab.permissions[0] ?? null,
    steer,
    respondPermission,
    question: tab.questions[0] ?? null,
    respondQuestion,
    responding: store.responding,
    sendGoal,
    send,
    deliver,
    cancel,
    streamingId: tab.assistantId,
    streamingAgent: tab.respondingAgent,
    turn: tab.turn,
  };
}

type ChatController = ReturnType<typeof useChatSurfaceController>;

const ChatStoreContext = createContext<ChatStore | null>(null);
const ChatContext = createContext<ChatController | null>(null);
const ChatPageContext = createContext<ChatController | null>(null);
const ChatSideContext = createContext<ChatController | null>(null);

function useChatLinks(store: ChatStore, desktopViewport: boolean) {
  const [params, setParams] = useSearchParams();
  const { pathname, search } = useLocation();
  const links = chatSurfaceLinks(pathname, search, desktopViewport);
  const hasLiveLink = params.has(SESSION_LIVE_PARAM);
  const loadingPage = useRef<string | null>(null);
  const loadingSide = useRef<string | null>(null);
  const [settled, setSettled] = useState(0);
  const { showThread } = store;
  const pageCurrent = store.tabFor("page").thread?.id ?? null;
  const sideCurrent = store.tabFor("side").thread?.id ?? null;

  useEffect(() => {
    const target = links.pageLinked;
    if (links.redirecting || !target || target === loadingPage.current) return;
    let active = true;
    loadingPage.current = target;
    showThread("page", target, () => active && loadingPage.current === target)
      .catch(() => {})
      .finally(() => {
        if (!active || loadingPage.current !== target) return;
        loadingPage.current = null;
        setSettled((count) => count + 1);
      });
    return () => {
      active = false;
      if (loadingPage.current === target) loadingPage.current = null;
    };
  }, [links.redirecting, links.pageLinked, showThread]);

  useEffect(() => {
    const target = links.sideLinked;
    if (links.redirecting || !target || target === loadingSide.current) return;
    let active = true;
    loadingSide.current = target;
    showThread("side", target, () => active && loadingSide.current === target)
      .catch(() => {})
      .finally(() => {
        if (!active || loadingSide.current !== target) return;
        loadingSide.current = null;
        setSettled((count) => count + 1);
      });
    return () => {
      active = false;
      if (loadingSide.current === target) loadingSide.current = null;
    };
  }, [links.redirecting, links.sideLinked, showThread]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: settled triggers re-sync once a link load finishes
  useEffect(() => {
    if (links.redirecting) return;
    const current = new URLSearchParams(window.location.search);
    const next = new URLSearchParams(current);
    if (
      links.pageShown &&
      links.pageParam &&
      !loadingPage.current &&
      !hasLiveLink &&
      pageCurrent !== links.pageLinked
    ) {
      if (pageCurrent) next.set(links.pageParam, pageCurrent);
      else next.delete(links.pageParam);
    }
    if (
      links.sideShown &&
      links.sideParam &&
      !loadingSide.current &&
      sideCurrent !== links.sideLinked
    ) {
      if (sideCurrent) next.set(links.sideParam, sideCurrent);
      else next.delete(links.sideParam);
    }
    if (next.toString() !== current.toString())
      setParams(next, { replace: true, state: window.history.state?.usr });
  }, [
    links.redirecting,
    links.pageShown,
    links.pageParam,
    links.pageLinked,
    links.sideShown,
    links.sideParam,
    links.sideLinked,
    hasLiveLink,
    pageCurrent,
    sideCurrent,
    setParams,
    settled,
  ]);
}

const threadMessages = new WeakMap<ChatMessage, ThreadMessageLike>();
function toThreadMessage(message: ChatMessage): ThreadMessageLike {
  let converted = threadMessages.get(message);
  if (!converted) {
    converted = {
      id: message.id,
      role: message.role,
      content: [{ type: "text", text: message.content }],
      createdAt: new Date(message.timestamp),
      metadata: {
        custom: {
          agent: message.agent,
          activity: message.activity,
          providerActivity: message.providerActivity,
          attachments: message.attachments,
          deliveries: message.deliveries,
          content: message.content,
          turn: message.turn,
        },
      },
    };
    threadMessages.set(message, converted);
  }
  return converted;
}
const asThreadMessage = (message: ThreadMessageLike) => message;

function useSurfaceRuntime(chat: ChatController) {
  const history = useMemo(
    () => groupChatMessages(chat.displayMessages).messages.map(toThreadMessage),
    [chat.displayMessages],
  );
  const messages = useMemo<ThreadMessageLike[]>(() => {
    if (!chat.streaming) return history;
    return [
      ...history,
      {
        id: chat.streamingId,
        role: "assistant",
        content: [{ type: "text", text: chat.streamText }],
        status: { type: "running" },
        metadata: {
          custom: {
            agent: chat.streamingAgent,
            activity: chat.activity,
            turn: chat.turn,
            live: true,
          },
        },
      },
    ];
  }, [
    history,
    chat.streaming,
    chat.streamingId,
    chat.streamingAgent,
    chat.streamText,
    chat.activity,
    chat.turn,
  ]);
  return useExternalStoreRuntime({
    messages,
    convertMessage: asThreadMessage,
    isRunning: chat.streaming,
    onNew: async (message: AppendMessage) => {
      await chat.send(
        message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      );
    },
    onCancel: async () => chat.cancel(),
  });
}

export function ChatProvider({
  children,
  desktopViewport: desktopOverride,
}: {
  children: ReactNode;
  desktopViewport?: boolean;
}) {
  const detectedDesktop = useBreakpoint("xl");
  const desktopViewport = desktopOverride ?? detectedDesktop;
  const store = useChatStore(desktopViewport);
  useChatLinks(store, desktopViewport);
  useChatTailPrefetch();
  const workspacePickerSession = useFolderPickerSession();
  const [workspacePickerOwner, setWorkspacePickerOwner] = useState<{
    key: string;
    surface: ChatSurface;
  } | null>(null);
  const workspacePicker = {
    session: workspacePickerSession,
    owner: workspacePickerOwner,
    setOwner: setWorkspacePickerOwner,
  };
  const page = useChatSurfaceController(store, "page", workspacePicker);
  const side = useChatSurfaceController(store, "side", workspacePicker);
  useEffect(() => {
    if (
      workspacePickerOwner &&
      workspacePickerOwner.key !== page.activeKey &&
      workspacePickerOwner.key !== side.activeKey
    )
      setWorkspacePickerOwner(null);
  }, [workspacePickerOwner, page.activeKey, side.activeKey]);
  return createElement(
    ChatStoreContext.Provider,
    { value: store },
    createElement(
      ChatPageContext.Provider,
      { value: page },
      createElement(
        ChatSideContext.Provider,
        { value: side },
        createElement(ChatContext.Provider, { value: page }, children),
      ),
    ),
  );
}

export function ChatSurfaceProvider({
  surface,
  children,
}: {
  surface: ChatSurface;
  children: ReactNode;
}) {
  const page = useContext(ChatPageContext);
  const side = useContext(ChatSideContext);
  const chat = surface === "side" ? side : page;
  if (!chat) throw new Error("ChatSurfaceProvider must be used inside ChatProvider");
  const runtime = useSurfaceRuntime(chat);
  return createElement(
    ChatContext.Provider,
    { value: chat },
    createElement(AssistantRuntimeProvider, { runtime }, children),
  );
}

export function useChat(surface?: ChatSurface) {
  const current = useContext(ChatContext);
  const page = useContext(ChatPageContext);
  const side = useContext(ChatSideContext);
  if (!current || !page || !side) throw new Error("useChat must be used inside ChatProvider");
  if (surface === "side") return side;
  if (surface === "page") return page;
  return current;
}

export function useChatSurfaces() {
  const store = useContext(ChatStoreContext);
  if (!store) throw new Error("useChatSurfaces must be used inside ChatProvider");
  return {
    projectScope: store.projectScope,
    tabs: store.tabs,
    activeKeys: store.activeKeys,
    page: store.tabFor("page"),
    side: store.tabFor("side"),
    handoff: store.handoff,
  };
}
