import { nativeChatAgent } from "@orcai/core/chat";
import { LoaderCircle, MessageSquare } from "lucide-react";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, type Terminal } from "@/api/client";
import { useChat } from "@/hooks/useChat";

export function ContinueInChat({
  terminal,
  showLabel = false,
  onContinued,
}: {
  terminal: Terminal;
  showLabel?: boolean;
  onContinued?: () => void;
}) {
  const chat = useChat("side");
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!nativeChatAgent(terminal.kind)) return null;
  async function open() {
    if (!terminal.live_session_id) return;
    setPending(true);
    setError("");
    try {
      const thread = await api.chat.resume(terminal.live_session_id);
      chat.openThread(thread);
      const next = new URLSearchParams(params);
      next.delete("session");
      next.set("chat", "open");
      next.set("chatThread", thread.id);
      navigate({ search: next.toString() });
      onContinued?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not continue in chat.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-testid="terminal-continue-chat"
        aria-label="Resume"
        title={
          terminal.live_session_id
            ? "Resume in chat"
            : "Waiting for the agent session to be registered"
        }
        disabled={pending || !terminal.live_session_id}
        onClick={() => void open()}
        className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-sm text-on-surface-variant hover:bg-surface disabled:opacity-40"
      >
        {pending ? (
          <LoaderCircle size={17} aria-hidden className="motion-safe:animate-spin" />
        ) : (
          <MessageSquare size={17} />
        )}
        {showLabel && (pending ? "Resuming…" : "Resume")}
      </button>
      {error && (
        <p
          role="alert"
          className="absolute right-0 top-full z-50 w-64 rounded-md border border-border bg-background p-3 text-sm text-error"
        >
          {error}
        </p>
      )}
    </div>
  );
}
