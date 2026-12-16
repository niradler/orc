import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type FlowSource, type ResumeFlowInput } from "@/api/client";

export function useFlows(params?: { q?: string; source?: FlowSource; project_id?: string }) {
  return useQuery({
    queryKey: ["flows", params],
    queryFn: () => api.flows.list(params),
  });
}

export function useFlow(name: string | null, projectId?: string) {
  return useQuery({
    queryKey: ["flow", name, projectId],
    queryFn: () => api.flows.get(name as string, projectId),
    enabled: Boolean(name),
  });
}

export function useSavedFlows(projectId: string) {
  return useQuery({
    queryKey: ["factory-flows", projectId],
    // "all" lists every project's flows: the API returns them when project_id is omitted.
    queryFn: () => api.factory.flows(projectId === "all" ? undefined : projectId),
    enabled: !!projectId,
    retry: false,
  });
}

export function useTaskFactoryRuns(taskId: string | null) {
  return useQuery({
    queryKey: ["task-factory-runs", taskId],
    queryFn: () => api.factory.taskRuns(taskId as string),
    enabled: Boolean(taskId),
    retry: false,
  });
}

export function useProjectTaskFlowRuns(projectId: string) {
  return useQuery({
    queryKey: ["project-task-flow-runs", projectId],
    queryFn: () => api.flows.taskRuns(projectId),
    enabled: Boolean(projectId),
  });
}

export function useTaskFlow(taskId: string | null, runId?: string) {
  return useQuery({
    queryKey: ["task-flow", taskId, runId],
    queryFn: () => api.tasks.flow(taskId as string, runId),
    enabled: Boolean(taskId),
  });
}

/** Invalidate everything a flow transition can change: the run, the task, its comments. */
function useFlowMutation<TVars extends { taskId: string }, TData>(
  mutationFn: (vars: TVars) => Promise<TData>,
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["task-flow", vars.taskId] });
      qc.invalidateQueries({ queryKey: ["task", vars.taskId] });
      qc.invalidateQueries({ queryKey: ["task-comments", vars.taskId] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["project-task-flow-runs"] });
    },
  });
}

export function useResumeFlow() {
  return useFlowMutation(({ taskId, ...input }: { taskId: string } & ResumeFlowInput) =>
    api.tasks.resumeFlow(taskId, input),
  );
}

export function useHaltFlow() {
  return useFlowMutation(({ taskId, reason }: { taskId: string; reason?: string }) =>
    api.tasks.haltFlow(taskId, reason),
  );
}
