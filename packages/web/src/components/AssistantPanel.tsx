import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { ChatPanel } from "@/components/ChatPanel";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { useChat } from "@/hooks/useChat";

type Props = Parameters<typeof ChatPanel>[0] & {
  projectId: string;
};

export function AssistantPanel({ projectId, ...panel }: Props) {
  const project = projectId === "all" || projectId === "unassigned" ? null : projectId;
  const { thread, openThread } = useChat();
  const queryClient = useQueryClient();
  const selected = thread?.assistant && (thread.projectId ?? null) === project ? thread : null;
  const initial = useQuery({
    queryKey: ["assistant-thread", project],
    queryFn: () => api.chat.assistantThread(project),
    enabled: panel.open && !selected,
    staleTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (!panel.open || selected || !initial.isSuccess || initial.isFetching) return;
    openThread(initial.data, { projectId: project });
  }, [
    initial.data,
    initial.isSuccess,
    initial.isFetching,
    openThread,
    panel.open,
    project,
    selected,
  ]);

  const fresh = useMutation({
    mutationFn: (projectId: string | null) => api.chat.assistantThread(projectId, true),
    onSuccess: async (next, projectId) => {
      const queryKey = ["assistant-thread", projectId];
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData(queryKey, next);
      if (projectId === project) openThread(next, { projectId });
    },
  });
  if (!panel.open) return null;
  if (!selected)
    return (
      <div
        className={
          panel.fullscreen
            ? "flex min-h-0 flex-1 items-center justify-center p-4"
            : "flex h-full w-[min(420px,100vw)] items-center justify-center border-l border-border p-4"
        }
      >
        {initial.isError ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-error">
              {initial.error.message}
            </p>
            <Button type="button" onClick={() => void initial.refetch()}>
              Try again
            </Button>
            <Link className="ml-3 underline" to="/settings?settingsSection=assistant">
              Assistant settings
            </Link>
          </div>
        ) : (
          <OrcLoader label="Opening Assistant…" />
        )}
      </div>
    );
  return (
    <ChatPanel
      {...panel}
      assistantFresh={{
        run: () => fresh.mutate(project),
        pending: fresh.isPending,
        error: fresh.error?.message,
      }}
    />
  );
}
