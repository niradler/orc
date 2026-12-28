import type { SessionMessage } from "@orcai/core/session-messages";
import { ChevronDown, ChevronRight, ChevronUp, X } from "lucide-react";
import { useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import {
  useCancelSessionMessage,
  useMoveSessionMessage,
  useSessionMessages,
} from "@/hooks/useSessions";
import { formatWhen } from "@/lib/live-sessions";

const STATE_LABEL: Record<SessionMessage["state"], string> = {
  queued: "Queued",
  delivering: "Delivering",
  delivered: "Delivered",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
  failed: "Failed",
};

const STATE_STYLE: Record<SessionMessage["state"], string> = {
  queued: "text-primary",
  delivering: "text-tertiary",
  delivered: "text-outline",
  cancelled: "text-outline",
  interrupted: "text-tertiary",
  failed: "text-error",
};

export function SessionMessageInbox({ sessionId }: { sessionId: string }) {
  const { data: messages = [], error } = useSessionMessages(sessionId);
  const cancel = useCancelSessionMessage(sessionId);
  const move = useMoveSessionMessage(sessionId);
  const [open, setOpen] = useState(false);

  if (error)
    return (
      <p data-testid="session-messages-error" className="text-xs text-error" role="alert">
        Could not load messages: {error.message}
      </p>
    );
  if (!messages.length) return null;
  const queued = messages.filter((message) => message.state === "queued").length;
  const delivering = messages.some((message) => message.state === "delivering");
  const summary = queued ? `${queued} queued` : delivering ? "delivering" : "none queued";

  return (
    <section data-testid="session-messages" className="mt-2 border-t border-border pt-1">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="session-messages-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="inline-flex min-h-11 items-center gap-1.5 font-label text-xs font-medium text-on-surface-variant hover:text-on-surface"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          )}
          Messages
          <span className="font-normal text-outline">{summary}</span>
        </button>
        <HelpPopover label="session messages" testId="session-messages-help">
          A message is delivered to this session at its next safe point: after its current tool
          call, or when an ended session is resumed. It is not approval, and the agent cannot use it
          to change configuration.
        </HelpPopover>
      </div>
      {open && (
        <ul className="divide-y divide-border/60 pb-2">
          {messages.slice(0, 20).map((message) => (
            <li
              key={message.id}
              data-testid="session-message-row"
              data-state={message.state}
              className="flex items-start gap-2 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-label text-xs">
                  <span data-testid="session-message-state" className={STATE_STYLE[message.state]}>
                    {STATE_LABEL[message.state]}
                  </span>
                  <span className="text-outline">{message.sender_label}</span>
                  {message.hop > 0 && <span className="text-outline">hop {message.hop}</span>}
                  <span className="text-outline">
                    {formatWhen(new Date(message.created_at).toISOString())}
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 font-body text-xs text-on-surface-variant wrap-break-word whitespace-pre-wrap">
                  {message.body}
                </p>
                {message.delivery_error && (
                  <p className="mt-1 line-clamp-2 text-xs text-error">{message.delivery_error}</p>
                )}
              </div>
              {message.state === "queued" && (
                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    aria-label="Move message up"
                    title="Move up"
                    disabled={move.isPending}
                    onClick={() => move.mutate({ messageId: message.id, direction: "up" })}
                    className="min-h-11 min-w-11 text-outline hover:text-on-surface disabled:opacity-50"
                  >
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label="Move message down"
                    title="Move down"
                    disabled={move.isPending}
                    onClick={() => move.mutate({ messageId: message.id, direction: "down" })}
                    className="min-h-11 min-w-11 text-outline hover:text-on-surface disabled:opacity-50"
                  >
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label="Cancel message"
                    title="Cancel"
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate(message.id)}
                    className="min-h-11 min-w-11 text-outline hover:text-error disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
