import type { ChatThread } from "@orcai/core/chat";
import { useMutation } from "@tanstack/react-query";
import { Clock3 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { subscribeResourceChanges } from "@/lib/resource-events";

export function IssueStartCountdown({
  threadId,
  pending,
  onThread,
  onEdit,
  refresh,
}: {
  threadId: string;
  pending: NonNullable<ChatThread["issueStart"]>;
  onThread: (thread: ChatThread) => void;
  onEdit: (prompt: string) => void;
  refresh: () => Promise<void>;
}) {
  const [now, setNow] = useState(Date.now);
  const deadline = pending.sendAt;
  const action = useMutation({
    mutationFn: (value: "edit" | "send") => api.chat.issueStartAction(threadId, value),
    onSuccess: (thread, value) => {
      onThread(thread);
      if (value === "edit" && thread.issueStart) onEdit(thread.issueStart.prompt);
    },
    onError: () => void refresh(),
  });
  useEffect(() => {
    if (deadline === null) return;
    const update = () => setNow(Date.now());
    update();
    const clock = setInterval(update, 250);
    const wake = setTimeout(() => void refresh(), Math.max(0, deadline - Date.now()) + 300);
    const unsubscribe = subscribeResourceChanges((resources) => {
      if (Date.now() >= deadline && resources.includes("sessions")) void refresh();
    });
    return () => {
      clearInterval(clock);
      clearTimeout(wake);
      unsubscribe();
    };
  }, [deadline, refresh]);
  if (deadline === null) {
    if (!pending.error) return null;
    return (
      <p role="alert" className="mx-auto mb-2 w-full max-w-(--chat-width) text-sm text-error">
        {pending.error}
      </p>
    );
  }
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1_000));
  return (
    <div
      data-testid="issue-start-countdown"
      className="mx-auto mb-2 flex min-w-0 w-full max-w-(--chat-width) flex-wrap items-center gap-x-2 rounded-md border border-border bg-surface/60 px-2 py-1"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-sm tabular-nums">
        <Clock3 size={15} className="shrink-0 text-outline" aria-hidden />
        {seconds > 0 ? `Sending in ${seconds}s` : "Waiting to start…"}
      </span>
      <Button
        variant="secondary"
        size="sm"
        data-testid="issue-start-edit"
        className="max-md:min-h-11"
        disabled={action.isPending}
        onClick={() => action.mutate("edit")}
      >
        Edit
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="issue-start-send"
        className="max-md:min-h-11"
        disabled={action.isPending}
        onClick={() => action.mutate("send")}
      >
        Send now
      </Button>
      {action.error && (
        <p role="alert" className="w-full text-xs text-error">
          {action.error.message}
        </p>
      )}
    </div>
  );
}
