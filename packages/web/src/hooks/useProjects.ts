import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  type CreateProjectInput,
  type ProjectStatus,
  type UpdateProjectInput,
} from "@/api/client";
import { useInvalidateKb } from "@/hooks/useKnowledge";
import { applyBulkAction } from "@/lib/bulk-actions";

export function useProjects(params?: { status?: string }) {
  return useQuery({
    queryKey: ["projects", params],
    queryFn: () => api.projects.listAll(params),
    select: (data) => data.projects,
  });
}

export function useProject(id: string | null) {
  return useQuery({
    queryKey: ["project", id],
    queryFn: () => api.projects.get(id as string),
    enabled: Boolean(id),
  });
}

export function useProjectSummary(id: string | null) {
  return useQuery({
    queryKey: ["project-summary", id],
    queryFn: () => api.projects.summary(id as string),
    enabled: Boolean(id),
  });
}

export function useCreateProject() {
  const qc = useQueryClient();
  const invalidateKb = useInvalidateKb();
  return useMutation({
    mutationFn: (data: CreateProjectInput) => api.projects.create(data),
    onSuccess: (_, input) => {
      if (input.learnings_enabled) {
        void invalidateKb();
        void qc.invalidateQueries({ queryKey: ["jobs"] });
      }
      return qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });
}

export function useUpdateProject() {
  const qc = useQueryClient();
  const invalidateKb = useInvalidateKb();
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string } & UpdateProjectInput) =>
      api.projects.update(id, data),
    onSuccess: (_, input) => {
      if (input.learnings_enabled !== undefined) {
        void invalidateKb();
        void qc.invalidateQueries({ queryKey: ["jobs"] });
      }
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project"] });
      qc.invalidateQueries({ queryKey: ["project-summary"] });
    },
  });
}

export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ttlDays }: { id: string; ttlDays?: number }) =>
      api.projects.delete(id, ttlDays),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
  });
}

export function useRestoreProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.projects.restore(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project"] });
      qc.invalidateQueries({ queryKey: ["project-summary"] });
    },
  });
}

export function useSetProjectsStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ids,
      status,
      scope,
    }: {
      ids: string[];
      status: ProjectStatus;
      scope: string;
    }) => ({
      ...(await applyBulkAction(ids, (id) => api.projects.update(id, { status }))),
      status,
      scope,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      queryClient.invalidateQueries({ queryKey: ["project"] });
      queryClient.invalidateQueries({ queryKey: ["project-summary"] });
    },
  });
}

export function useProjectComments(id: string | null) {
  return useQuery({
    queryKey: ["project-comments", id],
    queryFn: () => api.projects.listComments(id as string),
    enabled: Boolean(id),
    select: (data) => data.comments,
  });
}

export function useAddProjectComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, content, author }: { id: string; content: string; author?: string }) =>
      api.projects.addComment(id, content, author),
    onSuccess: (_data, vars) => qc.invalidateQueries({ queryKey: ["project-comments", vars.id] }),
  });
}
