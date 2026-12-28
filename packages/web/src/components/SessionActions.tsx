import { Eye, EyeOff, Pencil, Send } from "lucide-react";
import { useState } from "react";
import type { LiveSession } from "@/api/client";
import { RenameSession } from "@/components/RenameSession";
import { SendToHost } from "@/components/SendToHost";
import { SessionTaskLink } from "@/components/SessionTaskLink";
import { SessionScratchpads } from "@/components/scratchpad/SessionScratchpads";
import { useUpdateLiveSession } from "@/hooks/useSessions";

const ACTION =
  "inline-flex min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-primary hover:bg-surface-highest disabled:opacity-50";

export function SessionActions({
  session,
  showArtifacts = true,
  actionClass,
}: {
  session: LiveSession;
  showArtifacts?: boolean;
  actionClass?: string;
}) {
  const [renaming, setRenaming] = useState(false);
  const [sending, setSending] = useState(false);
  const update = useUpdateLiveSession();
  return (
    <>
      <SessionTaskLink
        session={session}
        linkTestId="detail-open-task"
        showTasks={showArtifacts}
        actionClass={actionClass}
      />
      <button
        type="button"
        data-testid="rename-session"
        disabled={update.isPending}
        onClick={() => setRenaming(true)}
        className={actionClass ?? ACTION}
      >
        <Pencil size={13} aria-hidden />
        Rename
      </button>
      <button
        type="button"
        data-testid={session.hidden ? "unhide-session" : "hide-session"}
        disabled={update.isPending}
        title={
          session.hidden
            ? "Show this session in the list again"
            : "Keep this session but leave it out of the list"
        }
        onClick={() => update.mutate({ id: session.id, hidden: !session.hidden })}
        className={actionClass ?? ACTION}
      >
        {session.hidden ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
        {session.hidden ? "Show in list" : "Hide from list"}
      </button>
      <button
        type="button"
        data-testid="session-send-to-host"
        title="Move this session to another ORC installation and continue it there"
        onClick={() => setSending(true)}
        className={actionClass ?? ACTION}
      >
        <Send size={13} aria-hidden />
        Send to host…
      </button>
      {session.hidden && (
        <span data-testid="detail-session-hidden" className="text-outline">
          Hidden from list
        </span>
      )}
      {showArtifacts && <SessionScratchpads session={session} />}
      <RenameSession session={session} open={renaming} onClose={() => setRenaming(false)} />
      <SendToHost session={session} open={sending} onClose={() => setSending(false)} />
    </>
  );
}
