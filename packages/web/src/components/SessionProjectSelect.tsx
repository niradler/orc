import type { ChatThread } from "@orcai/core/chat";
import { useChat } from "@/hooks/useChat";
import { useProjects } from "@/hooks/useProjects";
import { useUpdateLiveSession } from "@/hooks/useSessions";

export function SessionProjectSelect({ thread }: { thread: ChatThread }) {
  const chat = useChat();
  const { data: projects } = useProjects({ status: "active" });
  const update = useUpdateLiveSession();
  return (
    <div className="space-y-2 text-sm">
      <label htmlFor="chat-session-project">Project</label>
      <select
        id="chat-session-project"
        data-testid="chat-session-project"
        disabled={update.isPending}
        value={thread.projectId ?? ""}
        onChange={(event) => {
          const target = event.target.value;
          update.mutate(
            { id: thread.id, project_id: target },
            { onSuccess: () => chat.setThreadProject(thread.id, target) },
          );
        }}
        className="min-h-8 w-full rounded-md border border-control-border bg-background px-3 text-base sm:text-sm disabled:opacity-50"
      >
        {!thread.projectId && <option value="">No project</option>}
        {projects?.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
      {update.error && (
        <p role="alert" className="text-xs text-error">
          {update.error.message}
        </p>
      )}
    </div>
  );
}
