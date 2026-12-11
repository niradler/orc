import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { useInvalidateKb } from "@/hooks/useKnowledge";

export function ProjectLearning({ projectId }: { projectId: string }) {
  const cache = useQueryClient();
  const invalidate = useInvalidateKb();
  const queryKey = ["project-learning", projectId];
  const state = useQuery({
    queryKey,
    queryFn: () => api.learning.get(projectId),
  });
  const enabled = state.data?.mode === "autonomous";
  const action = useMutation({
    mutationFn: () =>
      api.learning.update(projectId, {
        mode: enabled ? "none" : "autonomous",
        kb_id: state.data?.kb_id ?? null,
      }),
    onSuccess: (result) => {
      cache.setQueryData(queryKey, result);
      void invalidate();
    },
  });
  const error = state.error ?? action.error;

  return (
    <div className="min-w-0 md:col-span-2">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-sm text-muted-foreground">Automatic learning</span>
        <HelpPopover label="Automatic learning" testId="project-learning-help">
          Save marked findings from this project's existing and future reviewed tasks to Knowledge.
          Start a line with <code>Lesson:</code> before review. Changes apply immediately. Pausing
          keeps saved findings.
        </HelpPopover>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto max-md:h-11"
          data-testid="project-learning-toggle"
          aria-label={enabled ? "Pause automatic learning" : "Enable automatic learning"}
          disabled={!state.data || state.isFetching || action.isPending || state.isError}
          onClick={() => action.mutate()}
        >
          {action.isPending
            ? "Saving…"
            : !state.data
              ? state.isError
                ? "Unavailable"
                : "Loading…"
              : enabled
                ? "Pause"
                : "Enable now"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="break-words text-sm text-error">
          {error.message}
        </p>
      )}
    </div>
  );
}
