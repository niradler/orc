import { MessagePrimitive, ThreadPrimitive } from "@assistant-ui/react";
import { ChatTurnSchema } from "@orcai/core/chat";
import { ORC_HANDOFF_PREAMBLE } from "@orcai/core/chat-context";
import { agentLabel, supportsManualCompaction } from "@orcai/core/coding-agents";
import {
  parseSessionDeliveryEnvelope,
  type SessionDelivery,
  type SessionMessage,
  sessionMessageHookSupported,
} from "@orcai/core/session-messages";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChartColumn,
  ChevronDown,
  ChevronsDownUp,
  History,
  ListPlus,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  SkipForward,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  type ComponentProps,
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ApiError, api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { AgentMessageText, AgentTextStreamProvider } from "@/components/AgentMessageText";
import {
  AssistantHandoffPrompt,
  AssistantHandoffReply,
  handoffReplyIds,
} from "@/components/AssistantHandoff";
import { AssistantSessionContext } from "@/components/AssistantSessions";
import { ChatActivityList } from "@/components/ChatActivityList";
import { ChatAgentModelPicker } from "@/components/ChatAgentModelPicker";
import { ChatPermissionPrompt, ChatPlanReview } from "@/components/ChatApprovalCard";
import { ChatAttachments } from "@/components/ChatAttachments";
import {
  ChatContinueInTerminal,
  useChatContinueInTerminal,
} from "@/components/ChatContinueInTerminal";
import { ChatSessionPicker } from "@/components/ChatControls";
import { ChatConversationInfo } from "@/components/ChatConversationInfo";
import { ChatDeliveryList, placeNotices } from "@/components/ChatDeliveryCard";
import {
  ChatDictationButton,
  ChatDictationPill,
  isDictationShortcut,
  useDictation,
} from "@/components/ChatDictation";
import { ChatForkNotice } from "@/components/ChatForkNotice";
import { ChatLiveAnnouncer } from "@/components/ChatLiveStatus";
import { ChatMessageActions } from "@/components/ChatMessageActions";
import {
  ChatPromptMenu,
  chatCommandOptionId,
  useChatPromptMenu,
} from "@/components/ChatPromptMenu";
import { ChatQuestionBar, ChatQuestionForm } from "@/components/ChatQuestionForm";
import { ChatSelectionToolbar } from "@/components/ChatSelectionToolbar";
import { ChatSessionAnalytics } from "@/components/ChatSessionAnalytics";
import { ChatContextMeter, useChatContextUsage } from "@/components/ChatSessionStrip";
import { ChatIdleCompactionStatus, ChatTurnDivider } from "@/components/ChatTurnMeta";
import {
  ChatVoiceButton,
  ChatVoiceOverlay,
  isVoiceShortcut,
  useVoiceMode,
} from "@/components/ChatVoiceMode";
import { ChatWorkStatus } from "@/components/ChatWorkStatus";
import { ChatWorkspaceControls, SessionWorkspace } from "@/components/ChatWorkspaceControls";
import { ComposerBoxContext, chipOption } from "@/components/ComposerChip";
import { CreateTaskDialog } from "@/components/CreateTaskDialog";
import { MobileChatShell } from "@/components/chat-mobile/MobileChatShell";
import { IssueStartCountdown } from "@/components/IssueStartCountdown";
import { RequestCard } from "@/components/RequestCard";
import {
  SessionDrawer,
  SessionHomeToggles,
  SessionInspector,
  SessionTerminalCenter,
  useSessionContext,
  useSessionLiveLink,
} from "@/components/SessionHome";
import { SessionLineage } from "@/components/SessionLineage";
import { SessionMessageInbox } from "@/components/SessionMessageInbox";
import { SessionView } from "@/components/SessionView";
import { SnoozedWaitingBanner } from "@/components/SnoozeMenu";
import { ScratchpadFormDialog } from "@/components/scratchpad/ScratchpadFormDialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useLeaveAssistantView } from "@/hooks/useAssistantView";
import { CHAT_THREAD_PARAM, SIDE_CHAT_THREAD_PARAM, useChat } from "@/hooks/useChat";
import { useHumanRequests } from "@/hooks/useHumanRequests";
import { useInventoryJump } from "@/hooks/useInventoryJump";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { useOpenLiveSession } from "@/hooks/useOpenLiveSession";
import { usePanelWidth } from "@/hooks/usePanelWidth";
import { usePinnedScroll } from "@/hooks/usePinnedScroll";
import { useProjects } from "@/hooks/useProjects";
import { useResourceFallback } from "@/hooks/useResourceFallback";
import { useSessionHome } from "@/hooks/useSessionHome";
import {
  useCancelSessionMessage,
  useDeliverSessionMessage,
  useMoveSessionMessage,
  useSendSessionMessage,
  useSessionChildren,
  useSessionLineage,
  useSessionMessages,
  useSessionSubagents,
} from "@/hooks/useSessions";
import { useCompactViewport } from "@/hooks/useVisualViewport";
import { pendingLabel } from "@/lib/agent-state";
import { chatBackgroundWork } from "@/lib/chat-background";
import { commandSegments } from "@/lib/chat-commands";
import { chatDividers } from "@/lib/chat-dividers";
import { retryPrompt } from "@/lib/chat-retry";
import {
  appendDraftQuote,
  boundedText,
  type ChatSelectionAction,
  quoteDraft,
  SELECTION_CAPTURE_LIMIT,
  type SelectionSource,
  selectionTitle,
  taskBody,
} from "@/lib/chat-selection";
import { ChatToolSourceContext } from "@/lib/chat-tool-source";
import { pastedTextName, shouldAttachPaste } from "@/lib/composer-chips";
import {
  type ComposerBox,
  composerHandoff,
  composerHandoffTransform,
} from "@/lib/composer-handoff";
import { ChatFilePreviewContext, useDesktopPreview } from "@/lib/desktop-preview-context";
import { scratchpadPath } from "@/lib/scratchpad-routes";
import { inspectorFileParams } from "@/lib/session-home";
import { isRequestSnoozed, pendingRequestsForSession } from "@/lib/snooze";
import { matchSubagents } from "@/lib/subagent-links";
import { cn } from "@/lib/utils";
import { ChatGoal, GoalReceipt } from "./ChatGoal";

// The highlight layer must wrap text exactly like the textarea above it.
const composerText = "p-2 text-base leading-relaxed [scrollbar-gutter:stable]";
// Three rows of 16px text at leading-relaxed, plus the composer's own padding.
const HERO_INPUT_HEIGHT = 96;

// Share one observer per scroller. Keep each anchor for history links and preserve
// the measured row height while the rich contents are outside the reading area.
function historyWindow(root: HTMLElement) {
  const listeners = new Map<Element, (entry: IntersectionObserverEntry) => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) listeners.get(entry.target)?.(entry);
    },
    { root, rootMargin: "900px 0px" },
  );
  return (row: HTMLElement, notify: (entry: IntersectionObserverEntry) => void) => {
    listeners.set(row, notify);
    observer.observe(row);
    return () => {
      observer.unobserve(row);
      listeners.delete(row);
    };
  };
}

function ChatMessageFrame({
  observe,
  children,
  style,
  plainText,
  ...props
}: ComponentProps<typeof MessagePrimitive.Root> & {
  observe: ReturnType<typeof historyWindow> | null;
  plainText: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row || !observe) return;
    return observe(row, (entry) => {
      if (entry.isIntersecting) setHeight(null);
      else if (
        entry.boundingClientRect.height &&
        !row.matches(":focus-within") &&
        !row.querySelector("details[open]") &&
        !window.getSelection()?.containsNode(row, true)
      )
        setHeight(entry.boundingClientRect.height);
    });
  }, [observe]);
  const reserved = observe && height;
  return (
    <MessagePrimitive.Root
      {...props}
      ref={ref}
      style={reserved ? { height: reserved, position: "relative" } : style}
    >
      {reserved ? <span className="sr-only">{plainText}</span> : children}
    </MessagePrimitive.Root>
  );
}

function PersistentSessionPicker({
  instance,
  onSelect,
}: {
  instance: string;
  onSelect: () => void;
}) {
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const inventory = useQuery({ queryKey: ["agent-instances"], queryFn: api.agentInstances.list });
  const ids = new Set([
    "assistant",
    ...(inventory.data?.instances.map((item) => item.id) ?? []),
    instance,
  ]);
  if (ids.size < 2) return null;
  return (
    <select
      aria-label="Persistent agent sessions"
      data-testid="persistent-sessions"
      className="h-9 w-full min-w-0 truncate rounded-md border border-border bg-surface px-2 text-sm pointer-coarse:h-11"
      value={instance}
      onChange={(event) => {
        const next = new URLSearchParams(params);
        const id = event.target.value;
        if (id === "assistant") next.delete("agentInstance");
        else next.set("agentInstance", id);
        next.delete(
          pathname === "/chat" || params.get("chat") === "full"
            ? SIDE_CHAT_THREAD_PARAM
            : CHAT_THREAD_PARAM,
        );
        setParams(next);
        onSelect();
      }}
    >
      {Array.from(ids, (id) => (
        <option key={id} value={id}>
          {id === "assistant" ? "Assistant" : id}
        </option>
      ))}
    </select>
  );
}

interface ChatPanelProps {
  open: boolean;
  onToggle: () => void;
  embedded?: boolean;
  onClose?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onSidePanel?: () => void;
  historyStart?: ReactNode;
  onBackToChat?: () => void;
}
const iconButton =
  "inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-on-surface-variant hover:bg-surface hover:text-on-surface disabled:opacity-40";

const headerIconButton = cn(iconButton, "shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11");

const textParts = {
  Text: ({ text }: { text: string }) => <AgentMessageText>{text}</AgentMessageText>,
};
const userTextParts = {
  Text: ({ text }: { text: string }) => <AgentMessageText userTurn>{text}</AgentMessageText>,
};
const attachmentKeys = new WeakMap<File, string>();
function attachmentKey(file: File): string {
  let key = attachmentKeys.get(file);
  if (!key) {
    key = crypto.randomUUID();
    attachmentKeys.set(file, key);
  }
  return key;
}

function hasItems(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}

export function ChatPanel({
  open,
  onToggle,
  embedded = false,
  onClose,
  fullscreen = false,
  onToggleFullscreen,
  onSidePanel,
  historyStart,
  onBackToChat,
}: ChatPanelProps) {
  const {
    surface,
    displayMessages: messages,
    hiddenMessages,
    streamingId,
    streaming,
    stopRequested,
    reconnecting,
    refreshing,
    refresh,
    setChildWork,
    streamingAgent,
    streamText,
    activity,
    turn,
    error,
    activityFailed,
    config,
    ready,
    thread,
    historyBefore: nativeHistoryBefore,
    loadingHistory,
    loadOlder,
    permission,
    respondPermission,
    changePermissions,
    question,
    respondQuestion,
    responding,
    activeKey,
    supportsGoal,
    tabs,
    newTab,
    draft,
    files,
    addFiles,
    removeFile,
    setDraft,
    queued,
    queuePaused,
    unsent,
    steersSoon,
    queueWarning,
    queueSaving,
    editingQueuedId,
    queuedDraft,
    setQueuedDraft,
    editQueued,
    removeQueued,
    moveQueued,
    forceQueued,
    send,
    deliver,
    steer,
    canSteerLive,
    steerAvailable,
    cancel,
    projectId,
    openThread,
  } = useChat();
  const historyBefore = hiddenMessages || nativeHistoryBefore;
  const assistantSessions = useContext(AssistantSessionContext);
  const assistant = !!thread?.assistant;
  const namedInstance =
    thread?.assistant && thread.assistant.id !== "assistant" ? thread.assistant.id : undefined;
  const assistantSettingsUrl = namedInstance
    ? `/packages/agents?instanceSettings=${encodeURIComponent(namedInstance)}`
    : "/settings?settingsSection=assistant";
  const assistantSettingsLabel = namedInstance ? `${namedInstance} settings` : "Assistant settings";
  const assistantMessage = `Message ${namedInstance ?? "Assistant"}`;
  const issueStart = thread?.issueStart;
  const scheduledIssue = issueStart?.sendAt != null;
  const restoredIssue = useRef<string | null>(null);
  const focusIssueDraft = useRef(false);
  useEffect(() => {
    if (!thread?.id || !issueStart || scheduledIssue || restoredIssue.current === thread.id) return;
    restoredIssue.current = thread.id;
    setDraft((current) => current || issueStart.prompt);
  }, [thread?.id, issueStart, scheduledIssue, setDraft]);
  const session = useQuery({
    queryKey: ["chat-threads", "session", thread?.id],
    queryFn: () => api.chat.session(thread?.id ?? ""),
    enabled: !!thread?.runtimeId,
    // A claim that went stale while this tab was away is re-verified on focus
    // instead of popping the working panel on an idle session.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: useResourceFallback(),
  });
  const answers = session.data?.queued ?? [];
  const sessionChanged = !!session.data?.changed && !streaming && !refreshing;
  const agentRunning =
    session.data?.live?.status === "running" && !session.data.running && !streaming;
  const agentInbox =
    agentRunning && session.data?.live && sessionMessageHookSupported(session.data.live.agent)
      ? session.data.live
      : null;
  // The watcher's "running" claim can go stale (the agent finished or died without a
  // status update). Never hard-lock the composer on it: offer an explicit override.
  const [agentOverride, setAgentOverride] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the deps are change triggers, not reads — drop the override when the thread or its running claim changes
  useEffect(() => {
    setAgentOverride(false);
  }, [thread?.id, session.data?.live?.status]);
  const agentBlocked = agentRunning && !agentInbox && !agentOverride;
  const queueToAgent = useSendSessionMessage(agentInbox?.id ?? null);
  const threadInboxId = !agentInbox && thread?.id ? thread.id : null;
  const threadSessionMessages = useSessionMessages(threadInboxId);
  const queuedSessionMessages = useMemo(
    () =>
      (threadSessionMessages.data ?? []).filter(
        (entry) => entry.state === "queued" && entry.delivery?.kind !== "notify",
      ),
    [threadSessionMessages.data],
  );
  const deliverSessionMessage = useDeliverSessionMessage(threadInboxId);
  const cancelSessionMessage = useCancelSessionMessage(threadInboxId);
  const moveSessionMessage = useMoveSessionMessage(threadInboxId);
  const resetSessionQueueMutations = useCallback(() => {
    deliverSessionMessage.reset();
    cancelSessionMessage.reset();
    moveSessionMessage.reset();
  }, [deliverSessionMessage.reset, cancelSessionMessage.reset, moveSessionMessage.reset]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset stale mutation errors when switching threads
  useEffect(() => {
    resetSessionQueueMutations();
  }, [threadInboxId, resetSessionQueueMutations]);
  const sessionQueueError =
    deliverSessionMessage.error ?? cancelSessionMessage.error ?? moveSessionMessage.error;
  const runElsewhere = !!session.data?.running && !streaming && !refreshing;
  const turnElsewhere = runElsewhere || (agentRunning && !refreshing);
  // The usage API only knows sessions it discovered from an agent or terminal.
  const contextUsage = useChatContextUsage(thread?.sourceId, streaming);
  const humanRequests = useHumanRequests();
  const threadPendingRequests = useMemo(
    () =>
      thread
        ? pendingRequestsForSession(humanRequests.data, {
            threadId: thread.id,
            sourceId: thread.sourceId,
            runtimeId: thread.runtimeId,
            backend: thread.backend,
            host: thread.host,
          })
        : [],
    [humanRequests.data, thread],
  );
  const snoozedThreadRequest = useMemo(
    () => threadPendingRequests.find((request) => isRequestSnoozed(request)) ?? null,
    [threadPendingRequests],
  );
  const childWorking = session.data?.workingChildren ?? 0;
  const childWaiting = session.data?.waitingChildren ?? 0;
  useEffect(() => {
    if (thread?.id) setChildWork(childWorking, childWaiting);
  }, [thread?.id, childWorking, childWaiting, setChildWork]);
  const forkDisabledReason = assistant
    ? "The Assistant conversation cannot be forked."
    : streaming || refreshing || reconnecting || turnElsewhere
      ? "Wait for the current response to finish before forking."
      : undefined;
  const followedChange = useRef(0);
  useEffect(() => {
    if (!sessionChanged || !thread || error) return;
    if (followedChange.current === session.dataUpdatedAt) return;
    followedChange.current = session.dataUpdatedAt;
    void refresh(true).finally(() => session.refetch());
  }, [sessionChanged, thread, error, refresh, session.dataUpdatedAt, session.refetch]);
  const recoveredMark = session.data?.recoveredMark;
  const followedRecovery = useRef<string | null>(null);
  useEffect(() => {
    if (!recoveredMark || !thread || streaming || refreshing) return;
    const recovery = `${thread.id}:${recoveredMark}`;
    if (thread.transcriptMark === recoveredMark || followedRecovery.current === recovery) return;
    followedRecovery.current = recovery;
    void refresh(false);
  }, [recoveredMark, thread, streaming, refreshing, refresh]);
  const followedSession = useRef<string | null>(null);
  useEffect(() => {
    if (!session.data?.running) followedSession.current = null;
    if (!runElsewhere || !thread || followedSession.current === thread.id) return;
    followedSession.current = thread.id;
    void refresh(false, true).finally(() => session.refetch());
  }, [runElsewhere, refresh, thread, session.data?.running, session.refetch]);
  const followedAutomaticTurn = useRef<string | null>(null);
  useEffect(() => {
    // The tail read can land between the automatic turn's claim and completion.
    // Attach even when the corresponding session invalidation was coalesced.
    const pending =
      thread?.turn?.origin === "system" &&
      thread.turn.status === "running" &&
      messages[messages.length - 1]?.automation === "supervisor";
    const runId = pending
      ? thread.turn?.runId
      : (session.data?.backgroundRunId ?? session.data?.idleCompactionRunId);
    if (
      !thread ||
      !runId ||
      session.data?.running ||
      refreshing ||
      streaming ||
      (runId === thread.turn?.runId && !pending) ||
      runId === followedAutomaticTurn.current
    )
      return;
    followedAutomaticTurn.current = runId;
    void refresh(false, true);
  }, [
    refresh,
    refreshing,
    messages,
    session.data?.idleCompactionRunId,
    session.data?.backgroundRunId,
    session.data?.running,
    streaming,
    thread,
  ]);
  // A turn that ends at once, such as a failed launch, is over before this tab sees it running.
  const missedPress = useMemo(() => {
    const first = messages[0]?.timestamp ?? 0;
    const shown = new Set(
      messages.flatMap((message) => (message.deliveries ?? []).map((delivery) => delivery.id)),
    );
    return threadSessionMessages.data?.find(
      (entry) =>
        entry.delivery?.kind === "ui_action" &&
        entry.state === "delivered" &&
        entry.created_at >= first &&
        !shown.has(entry.id),
    )?.id;
  }, [messages, threadSessionMessages.data]);
  const followedPress = useRef<string | null>(null);
  useEffect(() => {
    if (!missedPress || streaming || refreshing || followedPress.current === missedPress) return;
    followedPress.current = missedPress;
    void refresh(false, true);
  }, [missedPress, streaming, refreshing, refresh]);
  const reload = async () => {
    await refresh(sessionChanged);
    void session.refetch();
  };
  const children = useSessionChildren(thread?.id ?? null);
  const subagents = useSessionSubagents(thread?.sourceId ?? thread?.id ?? null);
  const lastMessage = messages[messages.length - 1];
  const lastTurnError =
    lastMessage?.role === "assistant" && lastMessage.turn?.outcome === "failed"
      ? lastMessage.turn.error
      : undefined;
  const bannerError = error && error !== lastTurnError ? error : queueWarning;
  const background = chatBackgroundWork(
    streaming ? activity : lastMessage?.role === "assistant" ? (lastMessage.activity ?? []) : [],
    children.data ?? [],
    subagents.data ?? [],
    streaming,
    session.data?.backgroundTasks,
  );
  const queryClient = useQueryClient();
  const wakeSnoozedRequest = useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) =>
      api.humanRequests.unsnooze(id, version),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["human-requests"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const openBackground = async (sessionId: string, native?: boolean) => {
    setBackgroundError(null);
    try {
      // A spawned chat opens directly; a discovered native subagent resumes into chat
      // the same way the session list opens a live session.
      openThread(native ? await api.chat.resume(sessionId) : await api.chat.open(sessionId));
    } catch (cause) {
      setBackgroundError(
        cause instanceof Error ? cause.message : "That session could not be opened.",
      );
    }
  };
  const stopBackground = async (sessionId: string) => {
    setBackgroundError(null);
    try {
      await api.sessions.stop(sessionId);
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
    } catch (cause) {
      setBackgroundError(
        cause instanceof Error ? cause.message : "That session could not be stopped.",
      );
    }
  };
  const stopping = streaming && (stopRequested || session.data?.stopping === true);
  const { pathname } = useLocation();
  const ownsSessionHome = fullscreen || pathname !== "/chat";
  const home = useSessionHome();
  const leaveAssistant = useLeaveAssistantView();
  const lineage = useSessionLineage(thread?.id ?? null);
  const parentSession = lineage.data?.parent ?? null;
  const openSession = useOpenLiveSession();
  const [parentOpening, setParentOpening] = useState(false);
  const [parentError, setParentError] = useState<string | null>(null);
  const openParent = async () => {
    if (!parentSession || parentOpening) return;
    setParentOpening(true);
    setParentError(null);
    try {
      if (parentSession.kind === "chat") {
        const next = await api.chat.open(parentSession.id);
        openThread(next);
        if (surface === "page") {
          home.go({ viewId: null, terminalId: null, liveId: null }, { chatThread: next.id });
        } else if (ownsSessionHome && home.terminalId) {
          home.go({ terminalId: null });
        }
      } else await openSession(parentSession.id);
    } catch (cause) {
      setParentError(
        cause instanceof Error ? cause.message : "The parent session could not be opened.",
      );
    } finally {
      setParentOpening(false);
    }
  };
  const openDeliverySession = useCallback(
    async (sessionId: string, _kind: SessionDelivery["kind"]) => {
      try {
        const next = await api.chat.open(sessionId);
        openThread(next);
        if (surface === "page") {
          home.go({ viewId: null, terminalId: null, liveId: null }, { chatThread: next.id });
        } else if (ownsSessionHome && home.terminalId) {
          home.go({ terminalId: null });
        }
      } catch {
        await openSession(sessionId);
      }
    },
    [home, openSession, openThread, ownsSessionHome, surface],
  );
  const terminalControl = useChatContinueInTerminal({
    inChat: ownsSessionHome,
    onOpened: (terminal) => home.go({ terminalId: terminal.id }),
  });
  const desktop = useBreakpoint("xl");
  const phone = !useBreakpoint("md");
  const compactViewport = useCompactViewport();
  // A blank thread puts the heading and composer together around the middle.
  // The software keyboard compacts the viewport, and then the composer docks so
  // it stays reachable instead of pushing the hero off screen.
  const hero = messages.length === 0 && !streaming && !editingQueuedId && !compactViewport;
  const composerBox = useRef<HTMLFormElement>(null);
  // The hero rectangle of the composer, measured after layout-changing renders so
  // typing in the hero does not skew the handoff. Streaming tokens do not change
  // the key, so they never read layout. Only the first send arms the animation.
  const composerLayout = useRef<{ hero: boolean; scope: string; box: ComposerBox } | null>(null);
  const composerLayoutKey = useRef("");
  const layoutKey = `${hero}:${open ? 1 : 0}:${activeKey}:${thread?.id ?? ""}:${draft.length}:${files.length}:${compactViewport ? 1 : 0}`;
  const handoffArmed = useRef(false);
  useLayoutEffect(() => {
    if (composerLayoutKey.current === layoutKey) return;
    composerLayoutKey.current = layoutKey;
    const node = composerBox.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const box: ComposerBox = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    const scope = `${activeKey}:${thread?.id ?? ""}`;
    const previous = composerLayout.current;
    composerLayout.current = { hero, scope, box };
    if (!handoffArmed.current || hero || !previous?.hero || previous.scope !== scope) return;
    handoffArmed.current = false;
    if (!open || document.hidden || !box.width || !box.height) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const handoff = composerHandoff(previous.box, box);
    if (!handoff) return;
    // 180 ms ease-out: the docked composer starts where the hero was. Web
    // Animations leaves no transform behind once it finishes.
    node.animate([{ transform: composerHandoffTransform(handoff) }, { transform: "none" }], {
      duration: 180,
      easing: "ease-out",
    });
  });
  const docked = fullscreen && desktop && !home.listHidden;
  const rail = fullscreen && desktop && home.listHidden;
  const terminalCenter = ownsSessionHome && !!home.terminalId;
  const viewId = fullscreen && !terminalCenter ? home.viewId : null;
  const viewed = useQuery({
    queryKey: ["sessions", "live-one", viewId],
    queryFn: () => api.sessions.liveOne(viewId as string),
    enabled: !!viewId,
    retry: false,
  }).data;
  const context = useSessionContext(
    terminalCenter ? home.terminalId : null,
    viewId ? { id: viewId, session: viewed } : undefined,
  );
  const [searchParams, setSearchParams] = useSearchParams();
  const canShowSessionOnly =
    fullscreen &&
    phone &&
    !assistant &&
    !assistantSessions &&
    !!thread &&
    !terminalCenter &&
    !viewId &&
    (messages.length > 0 || streaming);
  const sessionOnly = canShowSessionOnly && home.sessionOnly === thread.id;
  const { go: goHome, leaveSessionOnly } = home;
  const enterSessionOnlyButton = useRef<HTMLButtonElement>(null);
  const leaveSessionOnlyButton = useRef<HTMLButtonElement>(null);
  const shownSessionOnly = useRef(false);
  const focusComposer = useRef(false);
  useLayoutEffect(() => {
    if (shownSessionOnly.current === sessionOnly) return;
    shownSessionOnly.current = sessionOnly;
    const composer = focusComposer.current ? input.current : null;
    focusComposer.current = false;
    if (sessionOnly) leaveSessionOnlyButton.current?.focus({ preventScroll: true });
    else if (composer) {
      composer.focus({ preventScroll: true });
      composer.setSelectionRange(composer.value.length, composer.value.length);
    } else enterSessionOnlyButton.current?.focus({ preventScroll: true });
  }, [sessionOnly]);
  // Session context can reconstruct the checkout on every draft edit. Keep the
  // preview provider stable so typing does not reparse every Markdown message.
  const checkoutId =
    fullscreen && thread && context.gitCheckout?.cwd ? context.gitCheckout.id : undefined;
  const desktopPreview = useDesktopPreview();
  const preview = useRef(desktopPreview);
  preview.current = desktopPreview;
  const openChatFile = useCallback(
    async (target: string, line?: number) => {
      if (!checkoutId) return;
      const location = window.location.href;
      const resolved = await queryClient
        .fetchQuery({
          queryKey: ["checkout-resolve", checkoutId, target],
          queryFn: () => api.git.resolveFile(checkoutId, target),
          staleTime: 10_000,
          retry: false,
        })
        .catch((error: unknown) => {
          if (
            error instanceof ApiError &&
            error.status === 400 &&
            (preview.current || error.message === `${target} is outside this checkout`)
          )
            return null;
          throw error;
        });
      if (!resolved && preview.current) return preview.current.openFile(target, line);
      if (resolved?.directory) throw new Error(`${target} is a folder.`);
      if (window.location.href === location)
        setSearchParams((current) =>
          inspectorFileParams(current, {
            terminalId: checkoutId,
            path: resolved?.path ?? target,
            line,
          }),
        );
    },
    [checkoutId, queryClient, setSearchParams],
  );
  // The drawer can take the conversation's space; collapsing or closing it
  // returns the column to the chat instead of leaving a half-empty screen.
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  useEffect(() => {
    if (!home.drawer) setDrawerExpanded(false);
  }, [home.drawer]);
  // A session switch starts the drawer at its normal height again.
  const drawerSessionKey = useRef(activeKey);
  useEffect(() => {
    if (drawerSessionKey.current === activeKey) return;
    drawerSessionKey.current = activeKey;
    setDrawerExpanded(false);
  }, [activeKey]);
  const closeDrawer = () => {
    setDrawerExpanded(false);
    home.go({ drawer: false });
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>('[data-testid="session-drawer-toggle"]')
        ?.focus({ preventScroll: true }),
    );
  };
  const linkError = useSessionLiveLink(home, fullscreen);
  const persistentSide = surface === "side" && !terminalCenter ? thread?.assistant : undefined;
  const title = terminalCenter
    ? (context.terminal?.name ?? "Terminal")
    : viewId
      ? (viewed?.name ?? "Session")
      : (session.data?.title ?? thread?.title);
  const dividers = useMemo(
    () =>
      chatDividers(
        messages,
        contextUsage.data?.compactions ?? [],
        streaming
          ? {
              id: streamingId,
              role: "assistant",
              timestamp: Number.POSITIVE_INFINITY,
              content: streamText,
              activity,
              turn,
            }
          : undefined,
      ),
    [messages, contextUsage.data?.compactions, streaming, streamingId, streamText, activity, turn],
  );
  const storedMessages = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const handoffReplies = useMemo(() => handoffReplyIds(messages), [messages]);
  const notices = useMemo(
    () => placeNotices(messages, threadSessionMessages.data, historyBefore !== null),
    [messages, threadSessionMessages.data, historyBefore],
  );
  // Only the latest interrupted turn offers Retry: resending an older prompt
  // into a conversation that has moved on would re-inject stale instructions.
  const retry = useMemo(() => {
    const last = [...messages].reverse().find((message) => message.role === "assistant");
    if (!last) return null;
    const prompt = retryPrompt(messages, last.id);
    return prompt ? { messageId: last.id, ...prompt } : null;
  }, [messages]);
  // What an attribution line needs from a message the user selected text in.
  const messageSources = useMemo(
    () =>
      new Map(
        messages.map((message) => [
          message.id,
          { agent: message.agent, role: message.role, timestamp: message.timestamp },
        ]),
      ),
    [messages],
  );
  const subagentLinks = useMemo(
    () => matchSubagents(messages, subagents.data ?? []),
    [messages, subagents.data],
  );
  const lastAssistant = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "assistant") return message;
    }
    return undefined;
  }, [messages]);
  const contextWindow = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const window = messages[index]?.turn?.usage?.context_window;
      if (window) return window;
    }
    return undefined;
  }, [messages]);
  // The latest recorded request belongs to the newest assistant turn only when it
  // was recorded after that turn started; otherwise the figure belongs elsewhere.
  const latestUsage = contextUsage.data?.latest ?? null;
  const latestUsageAt = latestUsage?.recorded_at ? Date.parse(latestUsage.recorded_at) : Number.NaN;
  // A finished turn carries a frozen token figure; only a still-live turn reads the
  // session's latest recorded request, so completed turns stop drifting upward.
  const frozenUsage = lastAssistant?.turn?.usage;
  const turnUsage = frozenUsage
    ? frozenUsage
    : latestUsage &&
        Number.isFinite(latestUsageAt) &&
        lastAssistant?.turn &&
        latestUsageAt >= lastAssistant.turn.startedAt
      ? latestUsage
      : null;
  const projects = useProjects();
  const owner = terminalCenter
    ? context.session?.project_id
    : viewId
      ? viewed?.project_id
      : (thread?.projectId ?? tabs.find((tab) => tab.key === activeKey)?.projectId);
  const projectName =
    owner === null
      ? "Unassigned"
      : (projects.data?.find((project) => project.id === owner)?.name ?? "Unknown project");
  const scroll = usePinnedScroll({
    resetKey: `${activeKey}:${thread?.id ?? ""}`,
    count: messages.length + (streaming ? 1 : 0),
    restoring: loadingHistory,
    expanded: sessionOnly,
  });
  const longHistory = messages.length > 100;
  const observeHistory = useMemo(
    () =>
      scroll.element && longHistory && typeof IntersectionObserver !== "undefined"
        ? historyWindow(scroll.element)
        : null,
    [scroll.element, longHistory],
  );
  useInventoryJump(scroll.element, scroll.revealMessage, {
    thread,
    messages,
    loadingHistory,
    loadOlder,
    historyBefore,
    error,
  });
  const sendLabel = agentInbox
    ? "Queue for its next safe point"
    : agentBlocked
      ? "Wait for the running agent"
      : !streaming
        ? "Send message"
        : canSteerLive
          ? "Send now"
          : "Queue message";
  const [goalView, setGoalView] = useState<{ key: string; view: "edit" | "details" } | null>(null);
  const goal = thread?.supervision;
  const receiptId =
    goal?.status !== "accept"
      ? undefined
      : goal.driver === "provider"
        ? [...messages].reverse().find((message) => message.turn?.supervisor)?.id
        : goal.history?.[goal.history.length - 1]?.messageId;
  const submit = () => {
    if (dictation.busy || scheduledIssue) return;
    if (agentInbox) {
      const body = draft.trim();
      if (!body || files.length || queueToAgent.isPending) return;
      setDraft("");
      queueToAgent.mutate(body, {
        onError: () => setDraft((current) => (current === "" ? body : current)),
      });
      return;
    }
    if (!ready || agentBlocked || (!draft.trim() && !files.length)) return;
    if (draft.trim() === "/goal" && supportsGoal && !assistant) {
      setDraft("");
      setGoalView({ key: activeKey, view: "edit" });
      return;
    }
    if (!streaming) scroll.pinToBottom();
    // The first message docks the hero composer; animate that one move only.
    if (hero) handoffArmed.current = true;
    const text = draft;
    setDraft("");
    // A failed steer keeps the text so the user can retry; a queued or steered
    // message already left the composer.
    void deliver(text).then((outcome) => {
      if (outcome === "failed") {
        handoffArmed.current = false;
        setDraft((current) => (current === "" ? text : current));
      }
    });
  };
  const compactDisabled =
    !thread?.runtimeId ||
    streaming ||
    reconnecting ||
    refreshing ||
    queued.length > 0 ||
    files.length > 0;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  // Which pending question the human folded away; a new request id opens expanded.
  const [collapsedQuestion, setCollapsedQuestion] = useState<string | null>(null);
  // Each mounted chat panel owns its form id, so a second panel cannot capture the first's bar.
  const questionFormId = useId();
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [analyticsFocusModel, setAnalyticsFocusModel] = useState<string | null>(null);
  const openModelSplit = (model: string) => {
    setAnalyticsFocusModel(model);
    setAnalyticsOpen(true);
  };
  const workspace = thread && fullscreen && !assistant && !viewId && !terminalCenter && (
    <SessionWorkspace thread={thread} projectName={projectName} menu={phone} />
  );
  const breadcrumb = (
    <span data-testid="session-project-breadcrumb" className="truncate text-muted-foreground">
      {projectName}
    </span>
  );
  const sessionTitle = title ?? namedInstance ?? (assistant ? "Assistant" : "New session");
  const heading = (
    <span className="min-w-0 text-left leading-tight">
      <span className="block truncate">{sessionTitle}</span>
      {persistentSide && sessionTitle !== (namedInstance ?? "Assistant") && (
        <span className="block truncate text-xs font-normal text-muted-foreground">
          {namedInstance ?? "Assistant"}
        </span>
      )}
      {phone && !assistant && owner && (
        <span className="block truncate text-xs font-normal">{breadcrumb}</span>
      )}
    </span>
  );
  const refreshAction = (
    <button
      type="button"
      data-testid="chat-refresh-button"
      onClick={() => {
        setActionsOpen(false);
        void reload();
      }}
      disabled={!thread || refreshing}
      className={cn(chipOption, sessionChanged && "text-warning")}
      data-stale={sessionChanged || undefined}
      aria-label={
        sessionChanged ? "Refresh session: it changed outside this chat" : "Refresh session"
      }
    >
      <RefreshCw size={17} className={refreshing || reconnecting ? "animate-spin" : undefined} />
      Refresh session
    </button>
  );
  const terminalAction = !assistant && (
    <ChatContinueInTerminal control={terminalControl} onOpen={() => setActionsOpen(false)} />
  );
  const sessionActions =
    viewId || terminalCenter ? (
      heading
    ) : (
      <Popover open={actionsOpen} onOpenChange={setActionsOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Session actions for ${sessionTitle}`}
            title={sessionTitle}
            data-testid="chat-options-button"
            className={cn(
              "inline-flex min-h-8 min-w-0 max-w-full items-center gap-1 rounded-md px-1 text-sm font-medium hover:bg-surface-high focus-visible:outline-2 focus-visible:outline-focus max-lg:min-h-11 pointer-coarse:min-h-11",
              sessionChanged && "text-warning",
            )}
          >
            {heading}
            <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent
          data-testid="chat-actions-menu"
          aria-label="Session actions"
          align="start"
          className="w-56 p-1 [&_svg]:size-4 [&_svg]:text-muted-foreground"
        >
          {persistentSide && (
            <PersistentSessionPicker
              instance={persistentSide.id}
              onSelect={() => setActionsOpen(false)}
            />
          )}
          {phone && onBackToChat && (
            <button
              type="button"
              data-testid="assistant-back-to-chat"
              className={chipOption}
              onClick={onBackToChat}
            >
              <ArrowLeft size={17} />
              Back to chat
            </button>
          )}
          {assistant ? (
            <Link to={assistantSettingsUrl} className={chipOption}>
              <Settings2 size={17} />
              {assistantSettingsLabel}
            </Link>
          ) : (
            <button
              type="button"
              data-testid="chat-config-button"
              aria-label="Session settings"
              className={chipOption}
              onClick={() => {
                setActionsOpen(false);
                setSettingsOpen(true);
              }}
            >
              <Settings2 size={17} />
              Session settings
            </button>
          )}
          {phone && workspace}
          {terminalAction}
          {refreshAction}
          <button
            type="button"
            data-testid="chat-analytics-button"
            disabled={!thread}
            className={chipOption}
            onClick={() => {
              setActionsOpen(false);
              setAnalyticsOpen(true);
            }}
          >
            <ChartColumn size={17} />
            Session analytics
          </button>
          {supportsManualCompaction(config.agent) && (
            <button
              type="button"
              data-testid="chat-compact-button"
              className={chipOption}
              disabled={compactDisabled}
              onClick={() => {
                setActionsOpen(false);
                void send("/compact");
              }}
            >
              <ChevronsDownUp size={17} />
              Compact context
            </button>
          )}
        </PopoverContent>
      </Popover>
    );
  useEffect(() => {
    if (!open) setActionsOpen(false);
  }, [open]);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (scheduledIssue || !focusIssueDraft.current) return;
    focusIssueDraft.current = false;
    input.current?.focus();
  }, [scheduledIssue]);
  const promptMenu = useChatPromptMenu(assistant ? "" : draft, setDraft, input, projectId);
  const dictation = useDictation(input, setDraft);
  const voice = useVoiceMode(thread?.id, streaming);
  const activeCommandOption = promptMenu.matches[promptMenu.index];
  const inputBackdrop = useRef<HTMLDivElement>(null);
  const plainPaste = useRef(false);
  const [taskFromSelection, setTaskFromSelection] = useState<{
    title: string;
    body: string;
  } | null>(null);
  const [padFromSelection, setPadFromSelection] = useState<{
    title: string;
    content: string;
  } | null>(null);
  const [savedPad, setSavedPad] = useState<{ id: string; title: string } | null>(null);
  const lastActiveKey = useRef(activeKey);
  useLayoutEffect(() => {
    if (lastActiveKey.current === activeKey) return;
    lastActiveKey.current = activeKey;
    dictation.cancel();
    setActionsOpen(false);
    setSavedPad(null);
  }, [activeKey, dictation.cancel]);
  // Selection actions insert into the active tab's draft, so they survive a
  // tab switch like text the user typed there.
  const actOnSelection = useCallback(
    (action: ChatSelectionAction, text: string, source: SelectionSource) => {
      const bounded = boundedText(text, SELECTION_CAPTURE_LIMIT);
      if (!bounded) return;
      setSavedPad(null);
      if (action === "ask") {
        setDraft((current) => appendDraftQuote(current, quoteDraft(bounded, source)));
        if (sessionOnly) {
          focusComposer.current = true;
          leaveSessionOnly();
          return;
        }
        window.requestAnimationFrame(() => {
          const field = input.current;
          if (!field) return;
          field.focus();
          field.setSelectionRange(field.value.length, field.value.length);
        });
        return;
      }
      if (action === "task") {
        setTaskFromSelection({
          title: selectionTitle(bounded),
          body: taskBody(bounded, source),
        });
        return;
      }
      setPadFromSelection({
        title: selectionTitle(bounded),
        content: quoteDraft(bounded, source),
      });
    },
    [leaveSessionOnly, sessionOnly, setDraft],
  );
  const resolveSelectionSource = useCallback(
    (messageId: string): SelectionSource => {
      const entry = messageSources.get(messageId);
      return {
        threadId: thread?.id,
        title: thread?.title ?? "New chat",
        // A quote from your own message is not attributed to the agent.
        agent:
          storedMessages.get(messageId)?.automation === "supervisor"
            ? "Goal review"
            : entry?.role === "user"
              ? "You"
              : agentLabel(entry?.agent ?? config.agent),
        timestamp: entry?.timestamp ?? Date.now(),
      };
    },
    [config.agent, storedMessages, messageSources, thread?.id, thread?.title],
  );
  const draftSegments = useMemo(
    () => commandSegments(draft, promptMenu.commandNames),
    [draft, promptMenu.commandNames],
  );
  const highlighted = draftSegments.some((segment) => segment.command);
  useLayoutEffect(() => {
    if (!open || sessionOnly) return;
    const transcript = scroll.element;
    // Measure the placeholder too. It can wrap on a narrow phone.
    const floor = hero && !draft ? HERO_INPUT_HEIGHT : 42;
    const measure = () => {
      if (!input.current) return;
      const top = transcript?.scrollTop ?? 0;
      input.current.style.height = "auto";
      const height = Math.min(Math.max(input.current.scrollHeight, floor), 160);
      input.current.style.height = `${height}px`;
      // Collapsing the box clamps the transcript, which would read as scrolling up.
      if (transcript) transcript.scrollTop = top;
    };
    measure();
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      measure();
    });
    if (input.current) observer.observe(input.current);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [draft, hero, open, scroll.element, sessionOnly]);
  const staleSessionOnly =
    surface === "page" &&
    !!home.sessionOnly &&
    (searchParams.get(CHAT_THREAD_PARAM) !== home.sessionOnly || dictation.busy || voice.active);
  useEffect(() => {
    if (staleSessionOnly) goHome({ sessionOnly: null }, { replace: true });
  }, [staleSessionOnly, goHome]);
  const savedNotice = savedPad && (
    <p
      role="status"
      data-testid="chat-selection-saved"
      className={cn(
        "mx-auto mb-1.5 w-full max-w-(--chat-width) px-2 text-xs text-on-surface-variant",
        sessionOnly && "mt-1.5 shrink-0 px-4",
      )}
    >
      Saved to{" "}
      <Link
        to={scratchpadPath(savedPad.id)}
        data-testid="chat-selection-saved-link"
        className="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
      >
        {savedPad.title}
      </Link>
    </p>
  );
  const [queueDisclosure, setQueueDisclosure] = useState({ key: activeKey, open: false });
  useLayoutEffect(() => {
    if (open && editingQueuedId)
      setQueueDisclosure((current) =>
        current.key === activeKey && current.open ? current : { key: activeKey, open: true },
      );
    else if (!queued.length && !answers.length && !queuedSessionMessages.length && !streaming)
      setQueueDisclosure((current) =>
        current.key === activeKey && current.open ? { key: activeKey, open: false } : current,
      );
  }, [
    activeKey,
    answers.length,
    editingQueuedId,
    open,
    queued.length,
    queuedSessionMessages.length,
    streaming,
  ]);
  const panel = usePanelWidth({
    storageKey: "orc_chat_panel_width",
    initial: 384,
    min: 288,
    max: 640,
    edge: "left",
  });
  useEffect(() => {
    if (open && !embedded && !window.matchMedia("(pointer: coarse)").matches)
      input.current?.focus();
  }, [open, embedded]);
  // The terminal is another view of the same chat session, not a separate page:
  // one control returns to the conversation without losing either side's state.
  const terminalBack = terminalCenter ? (
    <ActionHelp label="Back to chat">
      <button
        type="button"
        data-testid="chat-terminal-back"
        aria-label="Back to chat"
        className={cn(iconButton, phone && "min-h-11 min-w-11")}
        onClick={() => home.go({ terminalId: null }, { replace: true })}
      >
        <ArrowLeft size={18} />
      </button>
    </ActionHelp>
  ) : null;
  if (!open) return <div data-testid="chat-panel-collapsed" className="hidden" />;
  const panelContent = (
    <ThreadPrimitive.Root
      data-testid="chat-panel"
      data-chat-surface={surface}
      data-streaming={streaming ? "true" : "false"}
      style={embedded ? undefined : { width: panel.width, maxWidth: "50vw" }}
      className={cn(
        "relative h-full flex min-h-0 min-w-0 bg-background",
        embedded ? "w-full" : "shrink-0 border-l border-outline-variant",
        sessionOnly && "chat-session-only",
      )}
    >
      {!embedded && (
        // biome-ignore lint/a11y/useSemanticElements: pointer-driven splitter has no native element
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize chat panel"
          aria-valuenow={panel.width}
          aria-valuemin={288}
          aria-valuemax={640}
          tabIndex={0}
          data-testid="chat-panel-resize"
          title="Drag to resize, double-click to reset"
          className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none hover:bg-surface-highest focus-visible:bg-focus"
          {...panel.handleProps}
        />
      )}
      {!(fullscreen && phone) && (
        <ChatSessionPicker
          enabled={open}
          docked={docked}
          rail={rail}
          wide={fullscreen && !desktop}
          hideTrigger={phone}
          home={fullscreen ? home : undefined}
        />
      )}
      <MobileChatShell enabled={fullscreen && phone} home={home} context={context}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header
            data-testid="chat-header"
            data-chat-gesture-header={phone ? "true" : undefined}
            className={cn(
              "chat-header @container shrink-0",
              phone
                ? "flex items-center gap-1 px-1 py-0.5"
                : "flex min-h-12 items-center gap-1 px-3 py-1",
              !docked &&
                !rail &&
                !phone &&
                (assistantSessions ? "pl-20 pointer-coarse:pl-26" : "pl-40"),
              sessionOnly && "hidden",
            )}
          >
            {onBackToChat && (!phone || terminalCenter || viewId) && (
              <ActionHelp label="Back to chat">
                <button
                  type="button"
                  data-testid="assistant-back-to-chat"
                  aria-label="Back to chat"
                  onClick={onBackToChat}
                  className={headerIconButton}
                >
                  <ArrowLeft size={17} />
                </button>
              </ActionHelp>
            )}
            {!phone && terminalBack}
            {parentSession && (
              <ActionHelp label={`Back to ${parentSession.title}`}>
                <button
                  type="button"
                  data-testid="chat-parent-back"
                  aria-label={`Back to ${parentSession.title}`}
                  disabled={parentOpening}
                  onClick={() => void openParent()}
                  className={cn(iconButton, "shrink-0", phone && "min-h-11 min-w-11")}
                >
                  <ArrowLeft size={18} />
                </button>
              </ActionHelp>
            )}
            {phone && (
              <>
                {terminalBack}
                <button
                  type="button"
                  data-testid="chat-sessions-button"
                  aria-label="Sessions, session history"
                  title="Session history"
                  className={cn(iconButton, "min-h-11 min-w-11 shrink-0")}
                  onClick={() => home.go({ listOpen: true })}
                >
                  <History size={17} />
                </button>
              </>
            )}
            <h2
              className="flex min-w-0 items-center gap-1 text-sm font-medium"
              title={fullscreen ? `${projectName} / ${title ?? "New session"}` : title}
            >
              {!phone && fullscreen && !assistant && (owner || workspace) && (
                <span className="chat-header-controls flex min-w-0 max-w-[min(32cqw,18rem)] items-center gap-1 text-muted-foreground max-sm:shrink-0">
                  {workspace || breadcrumb}
                  <span aria-hidden="true" className="text-muted-foreground">
                    /
                  </span>
                </span>
              )}
              {sessionActions}
            </h2>
            <div className="min-w-0 flex-1" aria-hidden="true" />
            {canShowSessionOnly && (
              <ActionHelp
                label="Session only"
                description="Hide the headers and message box to read the whole screen"
              >
                <button
                  ref={enterSessionOnlyButton}
                  type="button"
                  data-testid="chat-session-only-button"
                  aria-label="Session only"
                  disabled={dictation.busy || voice.active}
                  className={cn(iconButton, "min-h-11 min-w-11 shrink-0")}
                  onClick={() => home.go({ sessionOnly: thread.id })}
                >
                  <Maximize2 size={17} />
                </button>
              </ActionHelp>
            )}
            {phone && (
              <button
                type="button"
                data-testid="chat-clear-button"
                aria-label="New session"
                title="New session"
                disabled={
                  assistantSessions
                    ? assistantSessions.disabled
                    : tabs.some(
                        (tab) =>
                          tab.key !== activeKey &&
                          (tab.permissions.length ||
                            tab.questions.length ||
                            tab.attention ||
                            tab.error),
                      )
                }
                className={cn(
                  iconButton,
                  "min-h-11 min-w-11 shrink-0",
                  parentSession && "max-[22.5rem]:hidden",
                )}
                onClick={() => {
                  if (assistantSessions) return assistantSessions.choose({ action: "new" });
                  leaveAssistant();
                  newTab();
                  if (ownsSessionHome) home.go({ terminalId: null }, { chatThread: null });
                }}
              >
                <SquarePen size={17} />
              </button>
            )}

            {fullscreen && <SessionHomeToggles home={home} gestures={phone} />}
            {onToggleFullscreen && (
              <ActionHelp label="Full screen chat">
                <button
                  type="button"
                  data-testid="chat-fullscreen-button"
                  onClick={onToggleFullscreen}
                  className={cn(headerIconButton, "hidden xl:inline-flex")}
                  aria-label="Full screen chat"
                >
                  <Maximize2 size={17} />
                </button>
              </ActionHelp>
            )}
            {onSidePanel && (
              <ActionHelp label="Side panel">
                <button
                  type="button"
                  data-testid="chat-side-panel-button"
                  onClick={onSidePanel}
                  className={headerIconButton}
                  aria-label="Side panel"
                >
                  <Minimize2 size={17} />
                </button>
              </ActionHelp>
            )}
            {/* The chat page is a regular page: navigation (Back, the sidebar or
                another destination) leaves it, so it has no close button. */}
            {!fullscreen && (
              <ActionHelp label="Close chat">
                <button
                  type="button"
                  onClick={onClose ?? onToggle}
                  data-testid="chat-close-button"
                  className={headerIconButton}
                  aria-label="Close chat"
                >
                  <X size={18} />
                </button>
              </ActionHelp>
            )}
          </header>
          {assistantSessions?.error && (
            <p role="alert" className="px-4 text-sm text-error">
              {assistantSessions.error}
            </p>
          )}
          {(linkError || parentError) && (
            <p role="alert" className="px-4 py-1 text-xs text-error">
              {linkError ?? parentError}
            </p>
          )}
          {terminalCenter && <SessionTerminalCenter context={context} />}
          {viewId && (
            <div
              className={cn(
                "chat-content flex min-h-0 flex-1 flex-col",
                drawerExpanded && "hidden",
              )}
            >
              {/* Another session's transcript must not report button presses to this chat. */}
              <ChatToolSourceContext.Provider value={null}>
                <SessionView
                  key={viewId}
                  sessionId={viewId}
                  onAnalytics={() => setAnalyticsOpen(true)}
                />
              </ChatToolSourceContext.Provider>
            </div>
          )}
          <div
            className={cn(
              "chat-content flex min-h-0 flex-1 flex-col",
              // A blank thread centres the hero heading and composer together.
              hero && "justify-center",
              (terminalCenter || drawerExpanded || viewId) && "hidden",
            )}
          >
            <ChatConversationInfo open={settingsOpen} onOpenChange={setSettingsOpen} />
            {reconnecting && (
              <p
                role="status"
                data-testid="chat-reconnecting"
                className="px-4 py-1 text-xs text-muted-foreground"
              >
                {unsent
                  ? "Your message is not sent yet. Reconnecting…"
                  : "Connection interrupted. Reconnecting…"}
              </p>
            )}
            <div className={cn("relative flex min-h-0 flex-col", !hero && "flex-1")}>
              {sessionOnly && (
                <button
                  ref={leaveSessionOnlyButton}
                  type="button"
                  data-testid="chat-session-only-leave"
                  aria-label="Show controls"
                  title="Show controls"
                  onClick={leaveSessionOnly}
                  className="absolute top-2 right-2 z-10 flex size-11 items-center justify-center rounded-md border border-control-border bg-background text-on-surface shadow-sm hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                >
                  <Minimize2 size={17} />
                </button>
              )}
              <ChatSelectionToolbar
                surface={surface}
                resetKey={`${thread?.id ?? "new"}:${open ? "open" : "closed"}`}
                resolveSource={resolveSelectionSource}
                onAction={actOnSelection}
              />
              <ThreadPrimitive.Viewport
                ref={scroll.viewportRef}
                autoScroll={false}
                scrollToBottomOnRunStart={false}
                scrollToBottomOnInitialize={false}
                scrollToBottomOnThreadSwitch={false}
                data-testid="chat-messages"
                data-pinned={scroll.pinned}
                className={cn(
                  "chat-messages relative min-h-0 overflow-y-auto px-4 py-5 sm:px-6",
                  hero ? "flex-none py-0" : "flex-1",
                  sessionOnly && "pt-14",
                  scroll.pinned && "[overflow-anchor:none]",
                )}
              >
                <div ref={scroll.contentRef} className={cn("flex flex-col", !hero && "min-h-full")}>
                  {historyBefore === null && historyStart}
                  {historyBefore !== null && (
                    <LoadOlder
                      root={scroll.element}
                      count={messages.length}
                      loading={loadingHistory}
                      disabled={loadingHistory || streaming}
                      paused={!!error}
                      onLoad={() => {
                        scroll.keepPosition();
                        void loadOlder();
                      }}
                    />
                  )}
                  {messages.length === 0 && !streaming && (
                    <div
                      className={cn(
                        "chat-empty-state mx-auto flex w-full max-w-(--chat-width) flex-col gap-2",
                        hero ? "px-4 pt-2" : "flex-1 justify-center",
                      )}
                    >
                      <h3 className="text-lg font-medium">
                        {issueStart ? thread?.title : "What are you working on?"}
                      </h3>
                      {!issueStart && (
                        <p className="max-w-xs text-sm leading-relaxed text-on-surface-variant">
                          Ask about your tasks, review agent activity, or work through a coding
                          question.
                        </p>
                      )}
                    </div>
                  )}
                  <ChatForkNotice thread={thread ?? undefined} />
                  <SessionLineage sessionId={thread?.id ?? null} />
                  <ThreadPrimitive.Messages>
                    {({ message }) => {
                      const custom = message.metadata.custom;
                      const live = custom.live === true;
                      const stored = storedMessages.get(message.id);
                      const raw = typeof custom.content === "string" ? custom.content : "";
                      const content =
                        stored?.automation === "supervisor"
                          ? raw.replace(/^Supervisor · /, "")
                          : raw;
                      if (stored?.automation === "idle_compaction") return null;
                      if (stored?.automation === "handoff") return <AssistantHandoffPrompt />;
                      if (stored && handoffReplies.has(message.id))
                        return <AssistantHandoffReply content={stored.content} />;
                      const turn = live ? ChatTurnSchema.safeParse(custom.turn).data : stored?.turn;
                      if (turn?.idleCompaction)
                        return (
                          <ChatIdleCompactionStatus
                            turn={turn}
                            recorded={dividers.idleCompactionSizes.get(message.id)}
                          />
                        );
                      const usage = message.id === lastAssistant?.id ? turnUsage : null;
                      const deliveries =
                        message.role === "user"
                          ? hasItems(custom.deliveries)
                            ? (custom.deliveries as SessionDelivery[])
                            : parseSessionDeliveryEnvelope(content)
                          : null;
                      const isDelivery = !!deliveries?.length;
                      const sections = dividers.inline.get(message.id);
                      const attachments = hasItems(custom.attachments) && (
                        <ChatAttachments value={custom.attachments} />
                      );
                      // A grouped assistant bubble can inherit the first message's turn.
                      const activityTurn =
                        !live && !turn && custom.turn
                          ? ChatTurnSchema.safeParse(custom.turn).data
                          : turn;
                      const renderActivity = (value: unknown, last = true) =>
                        (hasItems(value) ||
                          (last &&
                            (hasItems(custom.providerActivity) ||
                              activityTurn?.outcome === "stopped"))) && (
                          <ChatActivityList
                            value={value}
                            providerActivity={last ? custom.providerActivity : undefined}
                            turn={last ? activityTurn : undefined}
                            live={last && live}
                            subagents={subagentLinks}
                          />
                        );
                      return (
                        <>
                          {dividers.byMessage.get(message.id)?.map((divider, index) => (
                            <ChatTurnDivider
                              // biome-ignore lint/suspicious/noArrayIndexKey: dividers are positional
                              key={`${divider.type}-${index}`}
                              divider={divider}
                              onOpenModelSplit={thread ? openModelSplit : undefined}
                            />
                          ))}
                          {notices.byMessage.has(message.id) && (
                            <div
                              data-testid="chat-notices"
                              className="mx-auto mb-1 w-full max-w-(--chat-width) min-w-0"
                            >
                              <ChatDeliveryList
                                deliveries={notices.byMessage.get(message.id) ?? []}
                                rawContent=""
                                onOpenSession={openDeliverySession}
                              />
                            </div>
                          )}
                          <ChatMessageFrame
                            key={message.id}
                            observe={
                              // Never replace hidden context, deliveries or interactive forms with raw source.
                              !observeHistory ||
                              live ||
                              message.id === lastAssistant?.id ||
                              isDelivery ||
                              /<|orc-ui/i.test(content) ||
                              ORC_HANDOFF_PREAMBLE.test(content)
                                ? null
                                : observeHistory
                            }
                            plainText={content}
                            style={
                              live || message.id === lastAssistant?.id
                                ? undefined
                                : {
                                    contentVisibility: "auto",
                                    containIntrinsicSize: isDelivery ? "auto 44px" : "auto 120px",
                                  }
                            }
                            data-testid="chat-message"
                            data-role={message.role}
                            data-delivery={isDelivery ? "true" : undefined}
                            data-message-id={message.id}
                            className="group/message mx-auto mb-1 w-full max-w-(--chat-width) min-w-0 chat-message"
                          >
                            <div
                              className={
                                stored?.automation === "supervisor"
                                  ? "my-2 border-l-2 border-control-border pl-3 text-sm text-on-surface-variant"
                                  : message.role === "user" && !isDelivery
                                    ? "ml-auto w-fit max-w-[90%] rounded-2xl bg-surface px-4 py-2"
                                    : undefined
                              }
                            >
                              <div
                                data-testid="chat-message-agent"
                                className={
                                  stored?.automation === "supervisor"
                                    ? "mb-1 text-xs font-medium text-muted-foreground"
                                    : "sr-only"
                                }
                              >
                                {stored?.automation === "supervisor"
                                  ? "Goal review"
                                  : isDelivery
                                    ? "Delivery"
                                    : message.role === "user"
                                      ? "You"
                                      : typeof custom.agent === "string"
                                        ? custom.agent
                                        : "Assistant"}
                              </div>
                              <div
                                data-testid="chat-message-content"
                                className="min-w-0 wrap-break-word"
                              >
                                {sections ? (
                                  <>
                                    {attachments}
                                    {sections.map((section, index) => {
                                      const last = index === sections.length - 1;
                                      return (
                                        // biome-ignore lint/suspicious/noArrayIndexKey: ordered boundaries in one turn
                                        <Fragment key={index}>
                                          {section.divider && (
                                            <ChatTurnDivider divider={section.divider} />
                                          )}
                                          {renderActivity(section.activity, last)}
                                          {section.content && (
                                            <AgentTextStreamProvider streaming={last && live}>
                                              <AgentMessageText>{section.content}</AgentMessageText>
                                            </AgentTextStreamProvider>
                                          )}
                                        </Fragment>
                                      );
                                    })}
                                  </>
                                ) : (
                                  <>
                                    {renderActivity(custom.activity)}
                                    {isDelivery ? (
                                      <ChatDeliveryList
                                        deliveries={deliveries}
                                        timestamp={
                                          stored?.timestamp ?? message.createdAt?.getTime()
                                        }
                                        rawContent={content}
                                        onOpenSession={openDeliverySession}
                                      />
                                    ) : (
                                      <>
                                        {attachments}
                                        <AgentTextStreamProvider streaming={live}>
                                          <MessagePrimitive.Parts
                                            components={
                                              message.role === "user" ? userTextParts : textParts
                                            }
                                          />
                                        </AgentTextStreamProvider>
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                            {turn?.supervisor && (
                              <div
                                data-testid="goal-decision"
                                className="text-xs text-muted-foreground"
                              >
                                {receiptId === message.id && goal ? (
                                  <GoalReceipt
                                    state={goal}
                                    open={() => setGoalView({ key: activeKey, view: "details" })}
                                  />
                                ) : (
                                  <span
                                    className={
                                      turn.supervisor.decision === "continue" ||
                                      goal?.history?.[goal.history.length - 1]?.messageId ===
                                        message.id
                                        ? "sr-only"
                                        : ""
                                    }
                                  >
                                    {
                                      {
                                        accept: "Goal complete",
                                        continue: "Follow-up requested",
                                        blocked: "Needs input",
                                        stalled: "No progress",
                                        limit: "Follow-up limit reached",
                                        unavailable: "Review unavailable",
                                        waiting: "Waiting for checks",
                                      }[turn.supervisor.decision]
                                    }
                                  </span>
                                )}
                              </div>
                            )}
                            {!live &&
                              !isDelivery &&
                              (message.role === "user" ||
                                !!content.trim() ||
                                !!custom.turn ||
                                !!stored?.model ||
                                !!usage?.input_tokens) && (
                                <ChatMessageActions
                                  threadId={message.id === streamingId ? undefined : thread?.id}
                                  messageId={message.id}
                                  role={message.role === "user" ? "user" : "assistant"}
                                  content={content}
                                  turn={custom.turn}
                                  model={stored?.model}
                                  tokens={usage?.input_tokens}
                                  cachedTokens={usage?.cached_input_tokens}
                                  forkDisabledReason={forkDisabledReason}
                                  onForked={openThread}
                                  threadTitle={thread?.title ?? "New chat"}
                                  agent={agentLabel(
                                    typeof custom.agent === "string" ? custom.agent : config.agent,
                                  )}
                                  timestamp={stored?.timestamp ?? message.createdAt?.getTime()}
                                  onRetry={
                                    retry?.messageId === message.id && !streaming
                                      ? () => void send(retry.prompt)
                                      : undefined
                                  }
                                  retryHint={
                                    retry && !retry.received
                                      ? "Send this prompt again. The agent may not have received it."
                                      : undefined
                                  }
                                  onSelectionAction={actOnSelection}
                                />
                              )}
                          </ChatMessageFrame>
                        </>
                      );
                    }}
                  </ThreadPrimitive.Messages>
                  {dividers.trailing.map((divider, index) => (
                    <ChatTurnDivider
                      // biome-ignore lint/suspicious/noArrayIndexKey: dividers are positional
                      key={`${divider.type}-${index}`}
                      divider={divider}
                      onOpenModelSplit={thread ? openModelSplit : undefined}
                    />
                  ))}
                  {notices.trailing.length > 0 && (
                    <div
                      data-testid="chat-notices"
                      className="mx-auto mb-1 w-full max-w-(--chat-width) min-w-0"
                    >
                      <ChatDeliveryList
                        deliveries={notices.trailing}
                        rawContent=""
                        onOpenSession={openDeliverySession}
                      />
                    </div>
                  )}
                </div>
              </ThreadPrimitive.Viewport>
              {thread?.activityDeferred && !activityFailed && scroll.pinned && (
                <div
                  role="status"
                  data-testid="chat-activity-loading"
                  className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center px-4"
                >
                  <span className="flex min-h-8 items-center rounded-md border border-outline-variant bg-background px-3 text-xs text-on-surface-variant">
                    Loading tool activity…
                  </span>
                </div>
              )}
              {!scroll.pinned && messages.length > 0 && (
                <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center px-4">
                  <button
                    type="button"
                    data-testid="chat-jump-latest"
                    aria-label={
                      scroll.newCount ? `Jump to latest, ${scroll.newCount} new` : "Jump to latest"
                    }
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={scroll.pinToBottom}
                    className="pointer-events-auto flex min-h-8 items-center gap-1.5 rounded-md border border-control-border bg-background px-3 text-xs text-on-surface shadow-sm hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-sm:min-h-11"
                  >
                    <ArrowDown aria-hidden="true" size={14} />
                    Jump to latest
                    {scroll.newCount > 0 && (
                      <span className="text-on-surface-variant">· {scroll.newCount} new</span>
                    )}
                  </button>
                </div>
              )}
            </div>
            {sessionOnly && savedNotice}
            {((streaming && !unsent) || background.length > 0) && (
              <div className={sessionOnly ? "hidden" : "contents"}>
                <ChatWorkStatus
                  agent={streamingAgent}
                  streaming={streaming && !unsent}
                  startedAt={turn?.startedAt}
                  activity={activity}
                  items={background}
                  error={backgroundError}
                  onOpen={(sessionId, native) => void openBackground(sessionId, native)}
                  onStop={(sessionId) => void stopBackground(sessionId)}
                />
              </div>
            )}
            <ChatLiveAnnouncer
              streaming={streaming}
              refreshing={refreshing}
              agent={streamingAgent}
              text={streamText}
              last={messages[messages.length - 1]}
            />
            {bannerError && (
              <div
                role="alert"
                data-testid="chat-error"
                className="shrink-0 max-h-32 overflow-auto border-t border-outline-variant px-4 py-3 text-sm text-error wrap-break-word"
              >
                {bannerError}
              </div>
            )}
            {snoozedThreadRequest && snoozedThreadRequest.snooze_until !== null && (
              <SnoozedWaitingBanner
                until={snoozedThreadRequest.snooze_until}
                busy={wakeSnoozedRequest.isPending}
                error={wakeSnoozedRequest.error?.message ?? null}
                onWake={() =>
                  wakeSnoozedRequest.mutate({
                    id: snoozedThreadRequest.id,
                    version: snoozedThreadRequest.version,
                  })
                }
              />
            )}
            {assistant && !permission && !question && threadPendingRequests.length > 0 && (
              <div
                className="mx-auto w-full max-w-[calc(var(--chat-width)+3rem)] shrink-0 max-h-[45vh] overflow-y-auto px-4 sm:px-6"
                data-testid="assistant-pending-requests"
              >
                {threadPendingRequests
                  .filter((request) => !isRequestSnoozed(request))
                  .map((request) => (
                    <RequestCard key={request.id} request={request} expanded onToggle={() => {}} />
                  ))}
              </div>
            )}
            {(permission || question) && (
              <div
                className="mx-auto w-full max-w-[calc(var(--chat-width)+3rem)] shrink-0 max-h-[45vh] overflow-y-auto"
                data-testid="chat-pending-requests"
              >
                {permission &&
                  (permission.tool === "ExitPlanMode" ? (
                    <ChatPlanReview
                      key={permission.requestId}
                      {...(typeof permission.input?.plan === "string"
                        ? { plan: permission.input.plan }
                        : {})}
                      busy={responding}
                      acceptEdits
                      onApprove={(mode) =>
                        changePermissions({ ...config, permissionMode: mode }).then(() =>
                          respondPermission("approved"),
                        )
                      }
                      onRevise={(feedback) => void respondPermission("denied", feedback)}
                    />
                  ) : (
                    <ChatPermissionPrompt
                      key={permission.requestId}
                      tool={permission.tool}
                      command={permission.command}
                      busy={responding}
                      allowSession={permission.allowSession !== false}
                      feedback={thread?.capabilities?.approvalFeedback === true}
                      onRespond={(decision, feedback) => void respondPermission(decision, feedback)}
                      {...(["claude", "codex", "pi"].includes(config.agent)
                        ? {
                            onAllowAll: () =>
                              void changePermissions({
                                ...config,
                                permissionMode: "bypassPermissions",
                              }),
                          }
                        : {})}
                    />
                  ))}
                {question && collapsedQuestion === question.requestId && (
                  <ChatQuestionBar
                    request={question}
                    formId={questionFormId}
                    onExpand={() => setCollapsedQuestion(null)}
                  />
                )}
                {question && (
                  <div hidden={collapsedQuestion === question.requestId}>
                    <ChatQuestionForm
                      key={question.requestId}
                      request={question}
                      formId={questionFormId}
                      expanded={collapsedQuestion !== question.requestId}
                      busy={responding}
                      onAnswer={respondQuestion}
                      onCollapse={() => setCollapsedQuestion(question.requestId)}
                    />
                  </div>
                )}
              </div>
            )}
            {!streaming &&
              !permission &&
              !question &&
              queued.length === 0 &&
              config.agent !== "claude" &&
              config.permissionMode === "plan" &&
              thread?.capabilities?.permissionModes?.includes("plan") &&
              messages[messages.length - 1]?.role === "assistant" &&
              (messages[messages.length - 1]?.turn ?? turn)?.outcome === "completed" &&
              messages[messages.length - 1]?.content && (
                <ChatPlanReview
                  key={messages[messages.length - 1]?.id}
                  busy={responding}
                  acceptEdits={thread.capabilities.permissionModes.includes("acceptEdits")}
                  onApprove={(mode) =>
                    Promise.all([
                      changePermissions({ ...config, permissionMode: mode }),
                      send("Implement the plan."),
                    ])
                  }
                  onRevise={(feedback) => void send(feedback)}
                />
              )}
            {queued.length + answers.length + queuedSessionMessages.length > 0 && (
              <details
                key={activeKey}
                open={queueDisclosure.key === activeKey && queueDisclosure.open}
                onToggle={(event) =>
                  setQueueDisclosure({ key: activeKey, open: event.currentTarget.open })
                }
                data-testid="chat-message-queue"
                aria-label="Pending messages"
                className={cn(
                  "group mx-auto w-full max-w-[calc(var(--chat-width)+3rem)] shrink-0 border-t border-outline-variant px-4 sm:px-6",
                  sessionOnly && "hidden",
                )}
              >
                <summary
                  data-testid="chat-queue-toggle"
                  className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-xs text-on-surface-variant hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:min-h-8 [&::-webkit-details-marker]:hidden"
                >
                  <ChevronDown
                    size={14}
                    className="shrink-0 transition-transform group-open:rotate-180"
                  />
                  {queueSaving && queued.length ? (
                    <span role="status" data-testid="chat-queue-saving">
                      Saving…
                    </span>
                  ) : (
                    <span role="status" data-testid="chat-pending-count">
                      {queued.length + answers.length + queuedSessionMessages.length} pending
                      {unsent ? " · Not sent" : ""}
                      {queuePaused ? " · Paused" : ""}
                    </span>
                  )}
                </summary>
                <ol className="max-h-[min(30vh,14rem)] overflow-y-auto pb-1">
                  {answers.map((answer) => (
                    <li
                      key={answer.id}
                      data-testid="chat-queued-answer"
                      className="flex min-h-11 items-center gap-2 border-t border-outline-variant text-sm sm:min-h-9"
                    >
                      <span className="shrink-0 text-xs text-on-surface-variant">ORC answer</span>
                      <span className="min-w-0 truncate">{answer.title}</span>
                    </li>
                  ))}
                  {queuedSessionMessages.map((entry, index) => (
                    <QueuedSessionMessage
                      key={entry.id}
                      message={entry}
                      canMoveUp={index > 0}
                      canMoveDown={index < queuedSessionMessages.length - 1}
                      canDeliverNow={steerAvailable && !permission && !question}
                      deliverDisabledReason={
                        permission || question
                          ? "Answer the pending prompt first"
                          : !steerAvailable
                            ? "Wait for the current response to finish or become steerable"
                            : undefined
                      }
                      busy={
                        deliverSessionMessage.isPending ||
                        cancelSessionMessage.isPending ||
                        moveSessionMessage.isPending
                      }
                      onOpenSource={
                        entry.sender_session_id
                          ? () => {
                              void openDeliverySession(
                                entry.sender_session_id as string,
                                entry.delivery?.kind ?? "relay",
                              ).catch(() => {});
                            }
                          : undefined
                      }
                      onMoveUp={() => {
                        resetSessionQueueMutations();
                        moveSessionMessage.mutate({ messageId: entry.id, direction: "up" });
                      }}
                      onMoveDown={() => {
                        resetSessionQueueMutations();
                        moveSessionMessage.mutate({ messageId: entry.id, direction: "down" });
                      }}
                      onDeliverNow={() => {
                        resetSessionQueueMutations();
                        deliverSessionMessage.mutate(entry.id);
                      }}
                      onCancel={() => {
                        resetSessionQueueMutations();
                        cancelSessionMessage.mutate(entry.id);
                      }}
                    />
                  ))}
                  {queued.map((entry, index) => (
                    <QueuedMessage
                      key={entry.id}
                      content={entry.content}
                      steering={steersSoon(entry)}
                      needsAnswer={!!(permission || question)}
                      editing={editingQueuedId === entry.id}
                      draft={queuedDraft}
                      onDraftChange={setQueuedDraft}
                      canMoveUp={index > 0}
                      canMoveDown={index < queued.length - 1}
                      forceDisabled={refreshing || !!editingQueuedId}
                      onEdit={() => editQueued(entry.id)}
                      onMoveUp={() => moveQueued(entry.id, -1)}
                      onMoveDown={() => moveQueued(entry.id, 1)}
                      onSave={(content) => editQueued(entry.id, content)}
                      onCancel={() => editQueued(null)}
                      onForce={() => forceQueued(entry.id)}
                      onRemove={() => removeQueued(entry.id)}
                    />
                  ))}
                </ol>
                {sessionQueueError && (
                  <p
                    role="alert"
                    data-testid="chat-queued-session-error"
                    className="pb-1 text-xs text-error"
                  >
                    {sessionQueueError.message}
                  </p>
                )}
              </details>
            )}
            <div
              data-hero={hero ? "true" : "false"}
              className={cn(
                "chat-composer-footer relative w-full shrink-0 px-4 pt-2 pb-3 sm:px-6",
                // The hero gives the composer the same column and width as the
                // docked footer; only its place in the column changes.
                hero && "pt-4",
                sessionOnly && "hidden",
              )}
            >
              {thread && issueStart && !streaming && (
                <IssueStartCountdown
                  key={thread.id}
                  threadId={thread.id}
                  pending={issueStart}
                  onThread={(next) => openThread(next)}
                  onEdit={(prompt) => {
                    focusIssueDraft.current = true;
                    setDraft(prompt);
                  }}
                  refresh={refresh}
                />
              )}
              {agentRunning && (
                <div className="mx-auto mb-1.5 w-full max-w-(--chat-width) px-2">
                  <p
                    data-testid="chat-agent-running"
                    role="status"
                    className="text-xs text-on-surface-variant"
                  >
                    {agentInbox
                      ? agentInbox.waiting_for
                        ? pendingLabel(agentInbox.waiting_for)
                        : "Running in another agent · messages queue"
                      : agentOverride
                        ? "Send unlocked"
                        : "Running in another agent · wait to send"}
                  </p>
                  {agentBlocked && (
                    <button
                      type="button"
                      data-testid="chat-agent-send-anyway"
                      onClick={() => {
                        setAgentOverride(true);
                        void session.refetch();
                      }}
                      className="mt-0.5 text-xs text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      Send anyway
                    </button>
                  )}
                  {queueToAgent.error && (
                    <p role="alert" className="text-xs text-error">
                      {queueToAgent.error.message}
                    </p>
                  )}
                  {agentInbox && <SessionMessageInbox sessionId={agentInbox.id} />}
                </div>
              )}
              {!sessionOnly && savedNotice}
              {supportsGoal && !assistant && !agentInbox && (
                <ChatGoal
                  key={activeKey}
                  view={goalView?.key === activeKey ? goalView.view : null}
                  onView={(view) => setGoalView(view ? { key: activeKey, view } : null)}
                />
              )}
              <form
                ref={composerBox}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (event.target !== event.currentTarget) return;
                  submit();
                }}
                data-testid="chat-composer-box"
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
                }}
                onDrop={(event) => {
                  if (event.dataTransfer.files.length) {
                    event.preventDefault();
                    if (!assistant) addFiles(Array.from(event.dataTransfer.files));
                  }
                }}
                className="chat-composer-box mx-auto w-full max-w-(--chat-width) rounded-2xl border border-border bg-surface p-2 max-sm:p-1.5 focus-within:ring-2 focus-within:ring-focus"
              >
                {files.length > 0 && (
                  <ul data-testid="chat-attachments" className="flex flex-wrap gap-1 px-2 pb-1">
                    {files.map((file, index) => (
                      <li
                        key={attachmentKey(file)}
                        className="flex min-w-0 max-w-full items-center gap-1 rounded border border-border px-2 text-xs"
                      >
                        <span className="truncate">{file.name}</span>
                        <button
                          type="button"
                          data-testid="chat-remove-attachment"
                          aria-label={`Remove ${file.name}`}
                          className={`${iconButton} max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11`}
                          onClick={() => removeFile(index)}
                        >
                          <X size={13} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!assistant && <ChatPromptMenu {...promptMenu} />}
                <div className="relative">
                  {highlighted && (
                    <div
                      ref={inputBackdrop}
                      aria-hidden
                      data-testid="chat-input-highlight"
                      className={`${composerText} pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words`}
                    >
                      {draftSegments.map((segment, index) =>
                        segment.command ? (
                          <span
                            // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
                            key={index}
                            data-testid="chat-input-command"
                            className="rounded-sm bg-surface-highest text-on-surface shadow-[0_0_0_2px_var(--color-surface-highest)] [-webkit-text-stroke:0.5px_currentColor]"
                          >
                            {segment.text}
                          </span>
                        ) : (
                          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
                          <span key={index}>{segment.text}</span>
                        ),
                      )}
                      {"​"}
                    </div>
                  )}
                  <textarea
                    ref={input}
                    data-testid="chat-input"
                    aria-label={assistant ? assistantMessage : "Message your agent"}
                    aria-controls={!assistant && promptMenu.open ? "chat-prompt-menu" : undefined}
                    aria-activedescendant={
                      !assistant && activeCommandOption
                        ? chatCommandOptionId(activeCommandOption)
                        : undefined
                    }
                    placeholder={
                      assistant
                        ? assistantMessage
                        : phone
                          ? "Ask anything"
                          : "Ask anything. / for commands, @ for files"
                    }
                    disabled={!ready || scheduledIssue}
                    value={scheduledIssue ? issueStart?.prompt.split("\n\n", 1)[0] : draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      if (!assistant) promptMenu.syncCaret();
                    }}
                    onSelect={assistant ? undefined : promptMenu.syncCaret}
                    onScroll={(event) => {
                      if (inputBackdrop.current)
                        inputBackdrop.current.scrollTop = event.currentTarget.scrollTop;
                    }}
                    onPaste={(event) => {
                      const plain = plainPaste.current;
                      plainPaste.current = false;
                      if (event.clipboardData.files.length) {
                        event.preventDefault();
                        if (!assistant) addFiles(Array.from(event.clipboardData.files));
                        return;
                      }
                      const text = event.clipboardData.getData("text/plain");
                      if (assistant || plain || !shouldAttachPaste(text)) return;
                      event.preventDefault();
                      const name = pastedTextName(files.map((file) => file.name));
                      addFiles([new File([text], name, { type: "text/plain" })]);
                    }}
                    onKeyDown={(event) => {
                      plainPaste.current =
                        (event.ctrlKey || event.metaKey) &&
                        event.shiftKey &&
                        event.key.toLowerCase() === "v";
                      if (!assistant && promptMenu.onKeyDown(event)) return;
                      if (dictation.available && isDictationShortcut(event)) {
                        event.preventDefault();
                        dictation.toggle();
                        return;
                      }
                      if (voice.available && !dictation.busy && isVoiceShortcut(event)) {
                        event.preventDefault();
                        void voice.start();
                        return;
                      }
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing &&
                        !window.matchMedia("(pointer: coarse)").matches
                      ) {
                        event.preventDefault();
                        submit();
                      }
                    }}
                    rows={1}
                    className={`chat-composer-input ${composerText} relative block w-full resize-none overflow-y-auto bg-transparent placeholder:text-on-surface-variant focus-visible:outline-hidden disabled:opacity-60 ${highlighted ? "text-transparent caret-on-surface" : ""}`}
                  />
                </div>
                <div className="chat-composer-row flex items-center justify-between gap-2 max-sm:-mx-1">
                  {voice.active && <ChatVoiceOverlay voice={voice} />}
                  {dictation.phase !== "idle" && <ChatDictationPill dictation={dictation} />}
                  <div
                    data-testid="chat-composer-tools"
                    className={cn(
                      "chat-composer-tools flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5",
                      (dictation.phase !== "idle" || voice.active) && "hidden",
                    )}
                  >
                    {!assistant && (
                      <label
                        className={`${iconButton} max-sm:min-h-11 max-sm:min-w-11 focus-within:ring-2 focus-within:ring-focus`}
                        aria-label="Attach files"
                        data-testid="chat-attach-button"
                        title="Attach files (up to 20 MB total)"
                      >
                        <Plus size={17} />
                        <input
                          type="file"
                          multiple
                          data-testid="chat-file-input"
                          aria-label="Attach files"
                          disabled={!ready}
                          className="sr-only"
                          onChange={(event) => {
                            addFiles(Array.from(event.target.files ?? []));
                            event.target.value = "";
                          }}
                        />
                      </label>
                    )}
                    <ChatDictationButton dictation={dictation} disabled={!ready} />
                    <ChatVoiceButton voice={voice} disabled={!ready || dictation.busy} />
                    <ComposerBoxContext value={composerBox}>
                      <ChatAgentModelPicker key={thread?.id ?? "new"} />
                      {!assistant && <ChatWorkspaceControls />}
                    </ComposerBoxContext>
                  </div>
                  <div
                    className={cn(
                      "chat-send-actions ml-auto flex items-center gap-1",
                      voice.active && "hidden",
                    )}
                  >
                    <ChatContextMeter
                      usage={latestUsage ?? frozenUsage}
                      window={latestUsage?.context_window ?? contextWindow}
                      compactions={contextUsage.data?.compactions?.length ?? 0}
                    />
                    {streaming && canSteerLive && (
                      <ActionHelp
                        label="Queue message"
                        description="Hold this message until the current response finishes"
                      >
                        <button
                          type="button"
                          data-testid="chat-queue-button"
                          onClick={() => {
                            if (!draft.trim() && !files.length) return;
                            const text = draft;
                            setDraft("");
                            void send(text);
                          }}
                          disabled={dictation.busy || (!draft.trim() && !files.length)}
                          aria-label="Queue message"
                          className={iconButton}
                        >
                          <ListPlus size={17} />
                        </button>
                      </ActionHelp>
                    )}
                    {streaming && steerAvailable && !canSteerLive && (
                      <ActionHelp
                        label="Send now"
                        description="Send this message into the active response; ordinary Send queues it for later"
                      >
                        <button
                          type="button"
                          data-testid="chat-steer-button"
                          onClick={() => void steer()}
                          disabled={
                            dictation.busy ||
                            !draft.trim() ||
                            !!files.length ||
                            responding ||
                            !steerAvailable
                          }
                          aria-label="Send now"
                          className={iconButton}
                        >
                          <ArrowUp size={17} className="rotate-45" />
                        </button>
                      </ActionHelp>
                    )}
                    {streaming && (
                      <ActionHelp
                        label={stopping ? "Stopping…" : "Stop response"}
                        description={stopping ? "Waiting for the agent to end the turn" : undefined}
                      >
                        <button
                          type="button"
                          data-testid="chat-cancel-button"
                          aria-label={stopping ? "Stopping response" : "Stop response"}
                          onClick={cancel}
                          disabled={stopping}
                          className={cn(iconButton, stopping && "opacity-60")}
                        >
                          {stopping ? (
                            <LoaderCircle size={17} className="motion-safe:animate-spin" />
                          ) : (
                            <Square size={17} />
                          )}
                        </button>
                      </ActionHelp>
                    )}
                    <ActionHelp label={sendLabel} touchHelp={false}>
                      <button
                        type="submit"
                        data-testid="chat-send-button"
                        aria-label={sendLabel}
                        className="chat-send-button inline-flex min-h-8 min-w-8 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
                        disabled={
                          dictation.busy ||
                          (agentInbox
                            ? !draft.trim() || !!files.length || queueToAgent.isPending
                            : !ready || agentBlocked || (!draft.trim() && !files.length))
                        }
                      >
                        <ArrowUp size={18} />
                      </button>
                    </ActionHelp>
                  </div>
                </div>
              </form>
            </div>
          </div>
          {fullscreen && home.drawer && !phone && (
            <SessionDrawer
              context={context}
              expanded={drawerExpanded}
              onToggleExpanded={() => setDrawerExpanded((value) => !value)}
              onClose={closeDrawer}
            />
          )}
        </div>
      </MobileChatShell>
      {fullscreen && !phone && <SessionInspector context={context} home={home} narrow={!desktop} />}
      {taskFromSelection && (
        <CreateTaskDialog
          open
          defaultProjectId={thread?.projectId}
          defaultTitle={taskFromSelection.title}
          defaultBody={taskFromSelection.body}
          onClose={() => setTaskFromSelection(null)}
        />
      )}
      {padFromSelection && (
        <ScratchpadFormDialog
          defaultProjectId={thread?.projectId ?? ""}
          defaultSessionId={thread?.sourceId ?? undefined}
          defaultTitle={padFromSelection.title}
          defaultContent={padFromSelection.content}
          onClose={() => setPadFromSelection(null)}
          onSaved={(pad) => {
            setPadFromSelection(null);
            setSavedPad({ id: pad.id, title: pad.title });
          }}
        />
      )}
      <Dialog
        open={analyticsOpen}
        onOpenChange={(open) => {
          setAnalyticsOpen(open);
          if (!open) setAnalyticsFocusModel(null);
        }}
      >
        <DialogContent
          data-testid="chat-analytics-dialog"
          className="max-h-[85dvh] w-[min(56rem,calc(100vw-24px))] max-w-none overflow-y-auto"
        >
          <DialogTitle className="sr-only">Session analytics</DialogTitle>
          {analyticsOpen && (
            <ChatSessionAnalytics
              threadId={viewId ? null : thread?.id}
              sessionId={viewId}
              streaming={Boolean(viewId && viewed && viewed.status !== "stopped")}
              focusModel={analyticsFocusModel}
            />
          )}
        </DialogContent>
      </Dialog>
    </ThreadPrimitive.Root>
  );
  return (
    <ChatFilePreviewContext.Provider value={checkoutId ? openChatFile : null}>
      <ChatToolSourceContext.Provider value={thread?.id ?? null}>
        {panelContent}
      </ChatToolSourceContext.Provider>
    </ChatFilePreviewContext.Provider>
  );
}

function LoadOlder({
  root,
  count,
  loading,
  disabled,
  paused,
  onLoad,
}: {
  root: HTMLElement | null;
  count: number;
  loading: boolean;
  disabled: boolean;
  paused: boolean;
  onLoad: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const load = useRef(onLoad);
  load.current = onLoad;
  // biome-ignore lint/correctness/useExhaustiveDependencies: count re-arms the observer after each page
  useEffect(() => {
    const target = button.current;
    if (!root || !target || disabled || paused) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load.current();
      },
      { root, rootMargin: "800px 0px 0px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [root, disabled, paused, count]);
  return (
    <button
      ref={button}
      type="button"
      data-testid="chat-load-older"
      disabled={disabled}
      className="mx-auto mb-4 block min-h-8 rounded-md border border-border px-3 text-sm text-primary hover:bg-surface disabled:opacity-50"
      onClick={onLoad}
    >
      {loading ? "Loading older messages…" : "Load older messages"}
    </button>
  );
}

function QueuedMessage({
  content,
  steering,
  needsAnswer,
  editing,
  draft,
  onDraftChange,
  canMoveUp,
  canMoveDown,
  forceDisabled,
  onEdit,
  onMoveUp,
  onMoveDown,
  onSave,
  onCancel,
  onForce,
  onRemove,
}: {
  content: string;
  steering: boolean;
  needsAnswer: boolean;
  editing: boolean;
  draft: string;
  onDraftChange: (draft: string) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  forceDisabled: boolean;
  onEdit: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onSave: (content: string) => void;
  onCancel: () => void;
  onForce: () => void;
  onRemove: () => void;
}) {
  const removeButton = (
    <ActionHelp label="Remove pending message">
      <button
        type="button"
        data-testid="chat-queued-remove"
        aria-label="Remove pending message"
        onClick={onRemove}
        className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-destructive focus-visible:ring-2 focus-visible:ring-focus sm:size-8"
      >
        <Trash2 size={14} />
      </button>
    </ActionHelp>
  );
  return (
    <li data-testid="chat-queued-message" className="border-t border-outline-variant text-sm">
      {editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.trim()) onSave(draft);
          }}
        >
          <textarea
            data-testid="chat-queued-input"
            aria-label="Edit pending message"
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            rows={2}
            className="mt-2 block max-h-32 w-full rounded border border-control-border bg-background p-2 text-base sm:text-sm"
          />
          <div className="flex items-center">
            <button
              type="submit"
              data-testid="chat-queued-save"
              disabled={!draft.trim()}
              className="min-h-8 px-2 text-xs disabled:opacity-40 sm:min-h-8"
            >
              Save
            </button>
            <button
              type="button"
              data-testid="chat-queued-edit-cancel"
              onClick={onCancel}
              className="min-h-8 px-2 text-xs text-on-surface-variant sm:min-h-8"
            >
              Cancel
            </button>
            <div className="ml-auto">{removeButton}</div>
          </div>
        </form>
      ) : (
        <div className="flex min-h-11 items-center gap-1 sm:min-h-9">
          <div className="min-w-0 flex-1 text-xs">
            <p data-testid="chat-queued-content" title={content} className="truncate">
              {content}
            </p>
            {steering && (
              <p data-testid="chat-queued-steering" className="text-on-surface-variant">
                {needsAnswer ? "Sending after you answer" : "Sending when the agent is ready"}
              </p>
            )}
          </div>
          <ActionHelp label="Move pending message up">
            <button
              type="button"
              data-testid="chat-queued-up"
              disabled={!canMoveUp}
              aria-label="Move pending message up"
              onClick={onMoveUp}
              className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
            >
              <ArrowUp size={14} />
            </button>
          </ActionHelp>
          <ActionHelp label="Move pending message down">
            <button
              type="button"
              data-testid="chat-queued-down"
              disabled={!canMoveDown}
              aria-label="Move pending message down"
              onClick={onMoveDown}
              className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
            >
              <ArrowDown size={14} />
            </button>
          </ActionHelp>
          <ActionHelp label="Edit pending message">
            <button
              type="button"
              data-testid="chat-queued-edit"
              onClick={onEdit}
              aria-label="Edit pending message"
              className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus sm:size-8"
            >
              <Pencil size={14} />
            </button>
          </ActionHelp>
          <ActionHelp
            label="Send now, stopping this response"
            description="Stops the current response, then sends this message ahead of the rest of the queue"
          >
            <button
              type="button"
              data-testid="chat-queued-force"
              disabled={forceDisabled}
              aria-label="Send now, stopping this response"
              onClick={onForce}
              className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
            >
              <SkipForward size={14} />
            </button>
          </ActionHelp>
          {removeButton}
        </div>
      )}
    </li>
  );
}

function QueuedSessionMessage({
  message,
  canMoveUp,
  canMoveDown,
  canDeliverNow,
  deliverDisabledReason,
  busy,
  onOpenSource,
  onMoveUp,
  onMoveDown,
  onDeliverNow,
  onCancel,
}: {
  message: SessionMessage;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDeliverNow: boolean;
  deliverDisabledReason?: string;
  busy: boolean;
  onOpenSource?: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDeliverNow: () => void;
  onCancel: () => void;
}) {
  const sourceLabel = message.delivery?.title ?? message.sender_label;
  const preview = message.delivery?.summary || message.body;
  return (
    <li
      data-testid="chat-queued-session-message"
      data-message-id={message.id}
      className="flex min-h-11 flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-outline-variant py-1 text-xs sm:min-h-9 sm:flex-nowrap sm:py-0"
    >
      <div className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 overflow-hidden">
        {onOpenSource ? (
          <button
            type="button"
            data-testid="chat-queued-session-sender"
            onClick={onOpenSource}
            title={sourceLabel}
            className="min-h-8 shrink-0 max-w-36 truncate font-medium text-on-surface underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus max-sm:min-h-11"
          >
            {sourceLabel}
          </button>
        ) : (
          <span
            data-testid="chat-queued-session-sender"
            title={sourceLabel}
            className="shrink-0 max-w-36 truncate font-medium text-on-surface"
          >
            {sourceLabel}
          </span>
        )}
        <span
          data-testid="chat-queued-session-summary"
          title={preview}
          className="min-w-0 flex-1 truncate text-on-surface-variant"
        >
          {preview}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="chat-queued-deliver-now"
          disabled={!canDeliverNow || busy}
          title={deliverDisabledReason ?? "Deliver into the active turn now"}
          onClick={onDeliverNow}
          className="min-h-11 shrink-0 rounded-md border border-control-border px-2 text-xs font-medium text-on-surface hover:bg-surface focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40 sm:min-h-7"
        >
          Deliver now
        </button>
        <ActionHelp label="Move pending message up">
          <button
            type="button"
            data-testid="chat-queued-session-up"
            disabled={!canMoveUp || busy}
            aria-label="Move pending message up"
            onClick={onMoveUp}
            className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
          >
            <ArrowUp size={14} />
          </button>
        </ActionHelp>
        <ActionHelp label="Move pending message down">
          <button
            type="button"
            data-testid="chat-queued-session-down"
            disabled={!canMoveDown || busy}
            aria-label="Move pending message down"
            onClick={onMoveDown}
            className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
          >
            <ArrowDown size={14} />
          </button>
        </ActionHelp>
        <ActionHelp label="Cancel pending message">
          <button
            type="button"
            data-testid="chat-queued-session-cancel"
            disabled={busy}
            aria-label="Cancel pending message"
            onClick={onCancel}
            className="flex size-11 shrink-0 items-center justify-center rounded text-on-surface-variant hover:bg-surface hover:text-destructive focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 sm:size-8"
          >
            <Trash2 size={14} />
          </button>
        </ActionHelp>
      </div>
    </li>
  );
}
