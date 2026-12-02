import { Check, FolderInput } from "lucide-react";
import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useChat } from "@/hooks/useChat";
import { useProjects } from "@/hooks/useProjects";
import { useUpdateLiveSession } from "@/hooks/useSessions";
import type { ChatHistoryEntry } from "@/lib/chat-history-list";

export function SessionProjectMenu({ entry }: { entry: ChatHistoryEntry }) {
  const threadId =
    entry.kind === "saved"
      ? entry.thread.id
      : entry.kind === "local"
        ? (entry.tab.thread?.id ?? null)
        : null;
  const sessionId = entry.kind === "native" ? entry.session.id : threadId;
  const [open, setOpen] = useState(false);
  const chat = useChat();
  const { data: projects } = useProjects({ status: "active" });
  const update = useUpdateLiveSession();
  if (!sessionId) return null;
  const move = (target: string) =>
    update.mutate(
      { id: sessionId, project_id: target },
      {
        onSuccess: () => {
          if (threadId) chat.setThreadProject(threadId, target);
          setOpen(false);
        },
      },
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="session-move-project"
          aria-label={`Move ${entry.title} to a project`}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-surface-highest hover:text-on-surface group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100 max-md:opacity-100 max-sm:size-11 pointer-coarse:size-11"
        >
          <FolderInput size={13} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1" data-testid="session-project-menu">
        <p className="px-2 py-1.5 text-xs text-muted-foreground">Move to project</p>
        {projects?.map((project) => (
          <button
            key={project.id}
            type="button"
            data-testid="session-project-option"
            disabled={update.isPending}
            onClick={() => move(project.id)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-highest disabled:opacity-50"
          >
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            {project.id === entry.projectId && <Check size={13} aria-hidden />}
          </button>
        ))}
        {update.error && (
          <p role="alert" className="px-2 py-1 text-xs text-error">
            {update.error.message}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
