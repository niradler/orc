import type { AssistantSelection } from "@orc/core/chat";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { History, SquarePen, X } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useChat } from "@/hooks/useChat";
import { cn } from "@/lib/utils";

export function useAssistantSessions(instance: string) {
  const { openThread, streaming, thread } = useChat();
  const client = useQueryClient();
  const select = useMutation({
    mutationFn: (selection: AssistantSelection) =>
      api.agentInstances.selectConversation(instance, selection),
  });
  return {
    instance,
    current: thread?.id,
    disabled: streaming || select.isPending,
    error: select.error?.message,
    choose(selection: AssistantSelection, close?: () => void) {
      select.mutate(selection, {
        onSuccess: (next) => {
          client.setQueryData(["sessions", "assistant-thread", instance], next);
          void client.invalidateQueries({ queryKey: ["sessions", "conversations", instance] });
          close?.();
          openThread(next);
        },
      });
    },
  };
}
export type AssistantSessions = ReturnType<typeof useAssistantSessions>;
const action =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md hover:bg-surface disabled:opacity-40 md:min-h-8 md:min-w-8";

export function NewAssistantSession({
  sessions,
  close,
}: {
  sessions: AssistantSessions;
  close?: () => void;
}) {
  return (
    <button
      type="button"
      className={action}
      title="New session"
      aria-label="New session"
      data-testid="assistant-new-session"
      disabled={sessions.disabled}
      onClick={() => sessions.choose({ action: "new" }, close)}
    >
      <SquarePen size={16} />
    </button>
  );
}

export function AssistantSessionList({
  sessions,
  close,
}: {
  sessions: AssistantSessions;
  close?: () => void;
}) {
  const { instance } = sessions;
  const list = useQuery({
    queryKey: ["sessions", "conversations", instance],
    queryFn: () => api.agentInstances.conversations(instance),
  });
  const label = instance === "assistant" ? "Assistant" : instance;
  return (
    <section
      data-testid="assistant-session-list"
      aria-label={`${label} sessions`}
      className="flex h-full min-h-0 flex-1 flex-col bg-background p-2"
    >
      <header className="flex items-center gap-1 pl-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{label} sessions</h2>
        <NewAssistantSession sessions={sessions} close={close} />
        {close && (
          <button type="button" aria-label="Close sessions" className={action} onClick={close}>
            <X size={16} />
          </button>
        )}
      </header>
      {list.isPending && <p className="p-2 text-sm">Loading sessions…</p>}
      {list.isError && (
        <button type="button" className={action} onClick={() => void list.refetch()}>
          Retry loading sessions
        </button>
      )}
      {list.data?.length === 0 && <p className="p-2 text-sm">No sessions yet</p>}
      <div className="min-h-0 overflow-y-auto">
        {list.data?.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-current={item.id === sessions.current}
            disabled={sessions.disabled}
            data-testid="assistant-session-row"
            className={cn(
              "flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-surface md:min-h-9",
              item.id === sessions.current && "bg-surface-high font-medium",
            )}
            onClick={() => sessions.choose({ action: "resume", threadId: item.id }, close)}
          >
            <span className="min-w-0 flex-1 truncate" title={item.title}>
              {item.title}
            </span>
            <time
              className="shrink-0 text-xs text-muted-foreground"
              title={new Date(item.updatedAt).toLocaleString()}
            >
              {new Date(item.updatedAt).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric",
              })}
            </time>
          </button>
        ))}
      </div>
      {close && sessions.error && (
        <p role="alert" className="text-sm text-error">
          {sessions.error}
        </p>
      )}
    </section>
  );
}

export function AssistantSessionMenu({ sessions }: { sessions: AssistantSessions }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="assistant-sessions-button"
            className={action}
            aria-label="Session history"
            title="Session history"
          >
            <History size={16} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="flex max-h-[70dvh] w-80 flex-col p-0">
          <AssistantSessionList sessions={sessions} close={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
      <NewAssistantSession sessions={sessions} />
    </>
  );
}
