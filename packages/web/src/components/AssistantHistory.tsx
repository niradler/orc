import type { ChatMessage, ChatThread } from "@orcai/core/chat";
import { parseSessionDeliveryEnvelope } from "@orcai/core/session-messages";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import {
  AssistantHandoffPrompt,
  AssistantHandoffReply,
  AssistantSessionDivider,
  handoffReplyIds,
} from "@/components/AssistantHandoff";
import { ChatDeliveryList, placeNotices } from "@/components/ChatDeliveryCard";
import { Markdown } from "@/components/Markdown";
import { useSessionMessages } from "@/hooks/useSessions";
import { type ChatCursor, pageCursor, threadCursor } from "@/lib/chat-cursor";

type Session = { thread: ChatThread; messages: ChatMessage[]; before: ChatCursor | null };

function SessionMessages({ id, messages }: { id: string; messages: ChatMessage[] }) {
  const replies = handoffReplyIds(messages);
  const inbox = useSessionMessages(id);
  const notices = placeNotices(messages, inbox.data, false);
  const cards = (deliveries: ReturnType<typeof placeNotices>["trailing"]) =>
    deliveries.length ? (
      <div className="mx-auto mb-1 w-full max-w-(--chat-width) min-w-0">
        <ChatDeliveryList
          deliveries={deliveries}
          timestamp={deliveries[0]?.timestamp ?? 0}
          rawContent=""
        />
      </div>
    ) : null;
  const rows = messages.map((message) => {
    if (message.automation === "idle_compaction") return null;
    if (message.automation === "handoff") return <AssistantHandoffPrompt key={message.id} />;
    if (replies.has(message.id))
      return <AssistantHandoffReply key={message.id} content={message.content} />;
    const deliveries =
      message.role === "user"
        ? message.deliveries?.length
          ? message.deliveries
          : parseSessionDeliveryEnvelope(message.content)
        : null;
    return (
      <div
        key={message.id}
        data-testid="assistant-history-message"
        data-role={message.role}
        className="mx-auto mb-1 w-full max-w-(--chat-width) min-w-0"
      >
        {deliveries?.length ? (
          <ChatDeliveryList
            deliveries={deliveries}
            timestamp={message.timestamp}
            rawContent={message.content}
          />
        ) : message.role === "user" ? (
          <div className="ml-auto w-fit max-w-[90%] rounded-2xl bg-surface px-4 py-2 whitespace-pre-wrap wrap-break-word">
            {message.content}
          </div>
        ) : (
          <div className="min-w-0 wrap-break-word">
            <Markdown chat>{message.content}</Markdown>
          </div>
        )}
      </div>
    );
  });
  return (
    <>
      {messages.map((message, index) => (
        <Fragment key={message.id}>
          {cards(notices.byMessage.get(message.id) ?? [])}
          {rows[index]}
        </Fragment>
      ))}
      {cards(notices.trailing)}
    </>
  );
}

export function AssistantHistory({ previous }: { previous: string | undefined }) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const oldest = sessions[sessions.length - 1];
  const next = oldest
    ? oldest.before !== null
      ? oldest
      : oldest.thread.assistant?.previous
    : previous;

  const load = useCallback(async () => {
    if (!next || loading) return;
    setLoading(true);
    setError(null);
    try {
      const viewport = top.current?.closest<HTMLElement>("[data-testid='chat-messages']");
      if (typeof next === "string") {
        const thread = await api.chat.get(next);
        if (viewport) anchor.current = { height: viewport.scrollHeight, top: viewport.scrollTop };
        setSessions((current) => [
          ...current,
          { thread, messages: thread.messages, before: threadCursor(thread) },
        ]);
      } else if (next.before !== null) {
        const page = await api.chat.history(next.thread.id, next.before);
        if (viewport) anchor.current = { height: viewport.scrollHeight, top: viewport.scrollTop };
        setSessions((current) =>
          current.map((session) =>
            session === next
              ? {
                  ...session,
                  messages: [...page.messages, ...session.messages],
                  before: pageCursor(page),
                }
              : session,
          ),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Earlier session could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [loading, next]);

  useLayoutEffect(() => {
    const held = anchor.current;
    const viewport = top.current?.closest<HTMLElement>("[data-testid='chat-messages']");
    if (!held || !viewport || !sessions.length) return;
    viewport.scrollTop = held.top + viewport.scrollHeight - held.height;
    anchor.current = null;
  }, [sessions]);

  useEffect(() => {
    const viewport = top.current?.closest<HTMLElement>("[data-testid='chat-messages']");
    if (!viewport || !next) return;
    let last = viewport.scrollTop;
    let height = viewport.scrollHeight;
    const onScroll = () => {
      const upward = viewport.scrollTop < last && viewport.scrollHeight === height;
      last = viewport.scrollTop;
      height = viewport.scrollHeight;
      if (upward && viewport.scrollTop < 48) void load();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [load, next]);

  if (!previous) return null;
  return (
    <div ref={top} data-testid="assistant-history" className="flex flex-col">
      {next && (
        <button
          type="button"
          data-testid="assistant-load-previous"
          disabled={loading}
          className="mx-auto mb-4 block min-h-8 rounded-md border border-border px-3 text-sm text-primary hover:bg-surface disabled:opacity-50 max-sm:min-h-11"
          onClick={() => void load()}
        >
          {loading ? "Loading earlier session…" : "Earlier session"}
        </button>
      )}
      {error && (
        <p role="alert" className="mx-auto mb-2 text-xs text-error">
          {error}
        </p>
      )}
      {sessions
        .slice()
        .reverse()
        .map((session) => (
          <div
            key={session.thread.id}
            data-testid="assistant-history-session"
            className="flex flex-col"
          >
            <SessionMessages id={session.thread.id} messages={session.messages} />
            <AssistantSessionDivider handoff={session.thread.assistant?.handoff} />
          </div>
        ))}
    </div>
  );
}
