import { nativeChatAgent, nativeChatResumeUnavailableReason } from "@orcai/core/chat";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Ellipsis,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type LiveSession, type TranscriptPage } from "@/api/client";
import { AgentIcon } from "@/components/AgentIcon";
import { AgentMessageText } from "@/components/AgentMessageText";
import { ChatSessionAnalytics } from "@/components/ChatSessionAnalytics";
import { chipOption } from "@/components/ComposerChip";
import { Markdown } from "@/components/Markdown";
import { SessionActions } from "@/components/SessionActions";
import { SessionCacheUsage } from "@/components/SessionCacheUsage";
import { SessionHistoryDetails } from "@/components/SessionHistoryDetails";
import { SessionLineage } from "@/components/SessionLineage";
import { SessionMessageInbox } from "@/components/SessionMessageInbox";
import { SnoozedWaitingBanner } from "@/components/SnoozeMenu";
import { StateBadge } from "@/components/StateBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { useChat } from "@/hooks/useChat";
import { useHumanRequests } from "@/hooks/useHumanRequests";
import { useTranscript } from "@/hooks/useSessions";
import { liveSessionState } from "@/lib/agent-state";
import { nativeHistoryEntry } from "@/lib/chat-history-list";
import { CLIPBOARD_ERROR, copyText } from "@/lib/clipboard";
import { formatTokens, formatWhen, resumeCommand } from "@/lib/live-sessions";
import { isRequestSnoozed, pendingRequestsForSession } from "@/lib/snooze";

type Turn = TranscriptPage["turns"][number];
type TurnBlock = Turn["blocks"][number];

const iconButton = {
  variant: "ghost",
  size: "icon",
  className: "shrink-0 max-sm:size-11 pointer-coarse:size-11",
} as const;

const HIGHLIGHT = "session-search";

const PREVIEW_KEYS = [
  "command",
  "cmd",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
];

function inputPreview(input: string): string {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    for (const key of PREVIEW_KEYS) {
      if (typeof parsed[key] === "string") return parsed[key] as string;
    }
  } catch {}
  return input;
}

function prettyInput(input: string): string {
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
}

function useSearchHighlight(
  root: React.RefObject<HTMLElement | null>,
  query: string,
  dependency: unknown,
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: dependency re-runs highlighting when turns change
  useEffect(() => {
    const el = root.current;
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown })
      .Highlight;
    if (!el || !registry || !HighlightCtor) return;
    const needle = query.trim().toLowerCase();
    const paint = () => {
      registry.delete(HIGHLIGHT);
      if (needle.length < 2) return;
      const ranges: Range[] = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.toLowerCase() ?? "";
        for (
          let at = text.indexOf(needle);
          at >= 0;
          at = text.indexOf(needle, at + needle.length)
        ) {
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          ranges.push(range);
        }
      }
      if (ranges.length > 0) registry.set(HIGHLIGHT, new HighlightCtor(...ranges));
    };
    paint();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(paint, 150);
    });
    observer.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      registry.delete(HIGHLIGHT);
    };
  }, [root, query, dependency]);
}

function ToolBox({
  block,
  open,
}: {
  block: Extract<TurnBlock, { type: "tool_use" }>;
  open: boolean;
}) {
  const done = block.result !== undefined;
  const failed = "isError" in block && block.isError === true;
  return (
    <details
      open={open || undefined}
      data-testid="tool-box"
      className="border-l border-border bg-background"
    >
      <summary className="flex cursor-pointer items-center gap-2 px-2 py-1.5 font-label text-xs font-medium text-outline hover:text-on-surface">
        <span className="text-secondary shrink-0">{block.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono normal-case tracking-normal text-on-surface-variant">
          {inputPreview(block.input)}
        </span>
        <span
          className={`shrink-0 ${failed ? "text-error" : done ? "text-outline" : "text-tertiary"}`}
        >
          {failed ? "failed" : done ? "done" : "no result"}
        </span>
      </summary>
      <div className="space-y-2 border-t border-border px-2 py-2">
        <div className="font-label text-xs font-medium text-outline">Input</div>
        <pre className="max-h-72 overflow-auto rounded-lg bg-background p-2 font-mono text-xs text-on-surface-variant whitespace-pre-wrap wrap-break-word">
          {prettyInput(block.input)}
        </pre>
        {done && (
          <>
            <div className="font-label text-xs font-medium text-outline">Result</div>
            <pre className="max-h-96 overflow-auto rounded-lg bg-background p-2 font-mono text-xs text-on-surface-variant whitespace-pre-wrap wrap-break-word">
              {block.result}
            </pre>
          </>
        )}
      </div>
    </details>
  );
}

function Block({
  block,
  matched,
  userTurn,
}: {
  block: TurnBlock;
  matched: boolean;
  userTurn: boolean;
}) {
  if (block.type === "text")
    return (
      <div className="chat-message">
        <AgentMessageText revealContext={matched} userTurn={userTurn}>
          {block.text}
        </AgentMessageText>
      </div>
    );
  if (block.type === "tool_use") return <ToolBox block={block} open={matched} />;
  const label = block.type === "thinking" ? "thinking" : "result";
  return (
    <details open={matched || undefined}>
      <summary className="cursor-pointer font-label text-xs font-medium text-outline hover:text-on-surface">
        {label}
      </summary>
      {block.type === "thinking" ? (
        <div className="mt-1">
          <Markdown>{block.text.trim()}</Markdown>
        </div>
      ) : (
        <pre className="mt-1 max-h-96 overflow-auto rounded-lg bg-background p-2 font-mono text-xs text-on-surface-variant whitespace-pre-wrap wrap-break-word">
          {block.text}
        </pre>
      )}
    </details>
  );
}

/**
 * The read-only view of a discovered session: its transcript, cache usage, lineage,
 * scratchpads and message queue. Resumable providers open in chat instead; this stays
 * the reader for providers whose store chat cannot continue and for reading without
 * importing the conversation.
 */
/** Analytics stay collapsed: the transcript is the page, and the charts are
 *  worth loading only when someone asks for them. */
function SessionAnalyticsDetails({ sessionId, live }: { sessionId: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      data-testid="session-analytics"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer py-2 text-xs text-muted-foreground max-sm:py-3.5 pointer-coarse:py-3.5">
        Analytics
      </summary>
      {open && (
        <div className="max-h-[60vh] overflow-y-auto border-t border-border p-3">
          <ChatSessionAnalytics sessionId={sessionId} streaming={live} hideOnError />
        </div>
      )}
    </details>
  );
}

export function SessionView({
  sessionId,
  initialQuery = "",
  onResumed,
}: {
  sessionId: string;
  initialQuery?: string;
  onResumed: () => void;
}) {
  const [query, setQuery] = useState<string | null>(initialQuery || null);
  const searchOpen = query !== null;
  const searchInput = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  const [cursor, setCursor] = useState(0);
  const sessionQuery = useQuery({
    queryKey: ["sessions", "live-one", sessionId],
    queryFn: () => api.sessions.liveOne(sessionId),
    retry: false,
  });
  const session: LiveSession | undefined = sessionQuery.data;
  const live = session !== undefined && session.status !== "stopped";
  const search = query && query.trim().length >= 2 ? query.trim() : "";
  const { data, isLoading, isFetching, error, refetch, dataUpdatedAt } = useTranscript(sessionId);

  const bodyRef = useRef<HTMLDivElement>(null);
  const turnsRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const seenTotal = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const scrollToEnd = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight });
    requestAnimationFrame(() => el.scrollTo({ top: el.scrollHeight }));
  }, []);
  useSearchHighlight(turnsRef, search, data?.turns);

  // The viewer already loads every page. Searching must not cache another copy per keystroke.
  const matches = useMemo(() => {
    const needle = search.toLowerCase();
    if (!needle || !data) return [];
    return data.turns
      .filter((turn) =>
        turn.blocks.some((block) =>
          ("text" in block ? block.text : `${block.name} ${block.input} ${block.result ?? ""}`)
            .toLowerCase()
            .includes(needle),
        ),
      )
      .map((turn) => turn.index);
  }, [data, search]);
  const target = matches[cursor];

  useEffect(() => {
    if (!data) return;
    if (target !== undefined) {
      stick.current = false;
      document.getElementById(`turn-${target}`)?.scrollIntoView({ block: "center" });
      return;
    }
    if (stick.current) scrollToEnd();
  }, [target, data, scrollToEnd]);

  useEffect(() => {
    if (data && atBottom) seenTotal.current = data.total;
  }, [data, atBottom]);

  const go = (step: number) => {
    if (matches.length > 0) setCursor((c) => (c + step + matches.length) % matches.length);
  };
  const continueReason = session ? nativeChatResumeUnavailableReason(session.agent) : null;
  const resumable = session ? Boolean(nativeChatAgent(session.agent)) : false;
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState("");
  const [copied, setCopied] = useState(false);
  const command = session ? (resumeCommand(session) ?? "") : "";
  const chat = useChat();
  const copyCommand = async () => {
    setResumeError("");
    if (!(await copyText(command))) return setResumeError(CLIPBOARD_ERROR);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const resume = async () => {
    if (!session || resuming) return;
    setResuming(true);
    setResumeError("");
    try {
      chat.openThread(await api.chat.resume(session.id));
      onResumed();
    } catch (cause) {
      setResumeError(cause instanceof Error ? cause.message : "The session could not be opened.");
    } finally {
      setResuming(false);
    }
  };

  const queryClient = useQueryClient();
  const humanRequests = useHumanRequests();
  const pendingRequests = useMemo(
    () =>
      session
        ? pendingRequestsForSession(humanRequests.data, {
            sourceId: session.id,
            runtimeId: session.session_id,
            backend: session.agent,
            host: session.host,
          })
        : [],
    [humanRequests.data, session],
  );
  const snoozedRequest = useMemo(
    () => pendingRequests.find((request) => isRequestSnoozed(request)) ?? null,
    [pendingRequests],
  );
  const wakeSnoozed = useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) =>
      api.humanRequests.unsnooze(id, version),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["human-requests"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
  const closeSearch = () => {
    setQuery(null);
    setCursor(0);
    searchButton.current?.focus();
  };

  return (
    <div data-testid="session-view" className="flex min-h-0 flex-1 flex-col">
      <div className="max-h-[70%] shrink-0 overflow-y-auto border-b border-surface-highest px-4 py-1 sm:px-6">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {session && <AgentIcon agent={session.agent} />}
          {pendingRequests.length > 0 && <StateBadge state="needs-you" />}
          {data && (
            <span data-testid="transcript-status" className="truncate tabular-nums">
              {data.total} {data.total === 1 ? "turn" : "turns"}
            </span>
          )}
          <span className="flex-1" />
          {resumable && (
            <Button
              data-testid="open-chat-resume"
              variant="ghost"
              size="sm"
              className="max-sm:h-11 pointer-coarse:h-11 text-primary"
              disabled={resuming}
              onClick={() => void resume()}
            >
              {resuming ? "Opening…" : "Continue in chat"}
            </Button>
          )}
          <Button
            ref={searchButton}
            {...iconButton}
            aria-label="Search this session"
            data-testid="transcript-search-toggle"
            aria-expanded={searchOpen}
            onClick={() => (searchOpen ? closeSearch() : setQuery(""))}
          >
            <Search />
          </Button>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                {...iconButton}
                actionHelp={false}
                title="Session actions"
                aria-label="Session actions"
                data-testid="session-view-actions"
              >
                <Ellipsis />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="w-72 p-1"
              data-testid="session-view-menu"
              aria-label="Session actions"
            >
              {session && (
                <>
                  <div className="mb-1 space-y-1 border-b border-border px-2 py-2 text-xs wrap-anywhere">
                    <SessionHistoryDetails
                      entry={nativeHistoryEntry(session)}
                      state={pendingRequests.length ? "needs-you" : liveSessionState(session)}
                    />
                    {session.tokens_used != null && <p>{formatTokens(session)} tokens</p>}
                    {live && data && (
                      <p>Live · updated {new Date(dataUpdatedAt).toLocaleTimeString()}</p>
                    )}
                  </div>
                  <SessionActions session={session} actionClass={chipOption} />
                </>
              )}
              {command && (
                <button
                  type="button"
                  data-testid="copy-resume"
                  title={command}
                  onClick={() => void copyCommand()}
                  className={chipOption}
                >
                  {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                  {copied ? (
                    <span data-testid="resume-feedback" role="status">
                      Resume command copied
                    </span>
                  ) : (
                    "Copy resume command"
                  )}
                </button>
              )}
              <PopoverClose
                data-testid="transcript-refresh"
                className={chipOption}
                onClick={() => {
                  stick.current = true;
                  void refetch();
                }}
              >
                <RefreshCw size={14} className={isFetching ? "animate-spin" : ""} />
                Refresh session
              </PopoverClose>
            </PopoverContent>
          </Popover>
        </div>
        {searchOpen && (
          <div className="flex items-center gap-2 py-1">
            <Input
              ref={searchInput}
              data-testid="transcript-search"
              aria-label="Search this session"
              type="search"
              value={query}
              placeholder="Search this session"
              onChange={(e) => {
                setQuery(e.target.value);
                setCursor(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                } else if (e.key === "Enter") go(e.shiftKey ? -1 : 1);
              }}
              className="min-w-0 flex-1"
            />
            {search && (
              <span data-testid="transcript-match-count" className="text-xs text-muted-foreground">
                {matches.length === 0 ? "no matches" : `${cursor + 1} / ${matches.length}`}
              </span>
            )}
            {matches.length > 1 && (
              <>
                <Button {...iconButton} aria-label="Previous match" onClick={() => go(-1)}>
                  <ChevronLeft />
                </Button>
                <Button {...iconButton} aria-label="Next match" onClick={() => go(1)}>
                  <ChevronRight />
                </Button>
              </>
            )}
          </div>
        )}
        {snoozedRequest && snoozedRequest.snooze_until !== null && (
          <SnoozedWaitingBanner
            compact
            className="mt-2"
            until={snoozedRequest.snooze_until}
            busy={wakeSnoozed.isPending}
            error={wakeSnoozed.error?.message ?? null}
            onWake={() =>
              wakeSnoozed.mutate({ id: snoozedRequest.id, version: snoozedRequest.version })
            }
          />
        )}
        {session && !resumable && continueReason && (
          <p data-testid="session-view-read-only" className="mt-2 text-xs text-outline">
            {continueReason}
          </p>
        )}
        {resumeError && (
          <p role="alert" className="mt-2 text-xs text-error">
            {resumeError}
          </p>
        )}
        <SessionCacheUsage sessionId={sessionId} live={live} />
        <SessionAnalyticsDetails sessionId={sessionId} live={live} />
        {session && <SessionLineage sessionId={session.id} />}
        {session && <SessionMessageInbox session={session} />}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={bodyRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6"
          onScroll={(e) => {
            const el = e.currentTarget;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
            stick.current = near;
            setAtBottom(near);
          }}
        >
          {sessionQuery.error ? (
            <div
              data-testid="session-view-unavailable"
              className="font-body text-xs text-outline py-12 text-center"
            >
              Could not load this session: {sessionQuery.error.message}
            </div>
          ) : isLoading ? (
            <div className="space-y-4">
              {[...Array(5)].map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
                <Skeleton key={i} className="h-16 w-full bg-surface-highest" />
              ))}
            </div>
          ) : error || !data ? (
            <div
              data-testid="transcript-unavailable"
              className="font-body text-xs text-outline py-12 text-center"
            >
              {error
                ? `Could not load the conversation: ${error.message}`
                : "No conversation was recorded for this session."}
              <p className="mt-2">
                {resumable
                  ? "Open it from the session list to continue it in chat."
                  : "This provider keeps its CLI history separate, so it cannot continue in chat."}
              </p>
              <button
                type="button"
                className="mt-3 min-h-11 text-primary hover:underline"
                onClick={() => refetch()}
              >
                Retry conversation
              </button>
            </div>
          ) : (
            <div ref={turnsRef} className="space-y-3">
              {data.turns.map((turn) => {
                const matched = matches.includes(turn.index);
                const blocks = turn.blocks.map((block, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
                  <Block key={i} block={block} matched={matched} userTurn={turn.role === "user"} />
                ));
                return (
                  <div
                    key={turn.index}
                    id={`turn-${turn.index}`}
                    data-testid="transcript-turn"
                    data-role={turn.role}
                    style={{
                      contentVisibility: "auto",
                      containIntrinsicSize: "auto 120px",
                    }}
                    className={`border-b border-border/65 px-4 py-3 text-on-surface space-y-2 ${turn.index === target ? "ring-1 ring-primary" : ""}`}
                  >
                    <div className="font-label text-xs font-medium text-outline">
                      {turn.role}
                      {turn.time ? ` · ${formatWhen(turn.time)}` : ""}
                    </div>
                    {turn.role === "system" ? (
                      <details open={matched || undefined}>
                        <summary className="cursor-pointer font-label text-xs font-medium text-outline hover:text-on-surface">
                          injected context
                        </summary>
                        <div className="mt-2 space-y-2">{blocks}</div>
                      </details>
                    ) : turn.role === "compaction" ? (
                      <details open={matched || undefined}>
                        <summary className="cursor-pointer font-label text-xs font-medium text-outline hover:text-on-surface">
                          compaction summary
                        </summary>
                        <div className="mt-2 space-y-2">{blocks}</div>
                      </details>
                    ) : (
                      blocks
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {data && !atBottom && (
          <button
            type="button"
            data-testid="jump-to-latest"
            onClick={() => {
              stick.current = true;
              scrollToEnd();
            }}
            className="absolute bottom-4 right-6 inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 font-body text-xs text-primary shadow-lg hover:bg-surface-bright"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            Jump to latest
            {data.total > seenTotal.current && ` · ${data.total - seenTotal.current} new`}
          </button>
        )}
      </div>
    </div>
  );
}
