import type { SessionAssociation } from "@orcai/core/session-messages";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type TranscriptPage } from "@/api/client";
import type { LivePatch } from "@/lib/resource-events";

/** A child session in one of these states still owes work. */

export function useSessions(params?: { agent?: string; limit?: number }) {
  return useQuery({
    queryKey: ["sessions", params],
    queryFn: () => api.sessions.list({ ...params, limit: params?.limit ?? 50 }),
    select: (data) => data.sessions,
  });
}

export function useLoggedSessions(params: {
  project_id?: string;
  limit: number;
  offset: number;
  order?: "asc" | "desc";
}) {
  return useQuery({
    queryKey: ["sessions", "logged", params],
    queryFn: () => api.sessions.list(params),
    placeholderData: keepPreviousData,
  });
}

export function useSession(id: string) {
  return useQuery({
    queryKey: ["session", id],
    queryFn: () => api.sessions.get(id),
    enabled: Boolean(id),
  });
}

export function useLiveSessions(active: boolean, projectId?: string, includeHidden = false) {
  const params = {
    active,
    limit: 5000,
    ...(includeHidden ? { include_hidden: true } : {}),
    ...(projectId ? { project_id: projectId } : {}),
  };
  const livePatch: LivePatch = {
    limit: params.limit,
    fetch: (ids) => api.sessions.live({ ...params, ids: ids.join(",") }),
  };
  return useQuery({
    queryKey: ["sessions", "live", active, projectId, includeHidden],
    queryFn: () => api.sessions.live(params),
    select: (data) => data.sessions,
    meta: { livePatch },
  });
}

export function useSessionArtifacts(sessionId: string) {
  return useQuery({
    queryKey: ["sessions", "artifacts", sessionId],
    queryFn: () => api.sessions.artifacts(sessionId),
    retry: false,
  });
}

export function useSessionAssociation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, association }: { id: string; association: SessionAssociation }) =>
      api.sessions.associate(id, association),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sessions"] });
      qc.invalidateQueries({ queryKey: ["chat-resume-sessions"] });
    },
  });
}

export function useUpdateLiveSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...patch
    }: {
      id: string;
      display_title?: string | null;
      hidden?: boolean;
      project_id?: string;
    }) => api.sessions.update(id, patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sessions"] });
      qc.invalidateQueries({ queryKey: ["chat-resume-sessions"] });
      qc.invalidateQueries({ queryKey: ["chat-threads"] });
    },
  });
}

export function useSessionSearch(
  q: string,
  agent: string,
  projectId?: string,
  includeHidden = false,
) {
  return useQuery({
    queryKey: ["sessions", "search", q, agent, projectId, includeHidden],
    queryFn: () =>
      api.sessions.search({
        q,
        ...(agent ? { agent } : {}),
        ...(projectId ? { project_id: projectId } : {}),
        ...(includeHidden ? { include_hidden: true } : {}),
        limit: 200,
      }),
    enabled: q.trim().length >= 2,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
}

const TRANSCRIPT_PAGE = 500;

export function useTranscript(id: string | null) {
  return useQuery({
    queryKey: ["sessions", "transcript", id],
    gcTime: 0,
    queryFn: async ({ signal }): Promise<TranscriptPage> => {
      const first = await api.sessions.transcript(id as string, {
        offset: 0,
        limit: TRANSCRIPT_PAGE,
      });
      const turns = [...first.turns];
      while (turns.length < first.total) {
        signal.throwIfAborted();
        const next = await api.sessions.transcript(id as string, {
          offset: turns.length,
          limit: TRANSCRIPT_PAGE,
        });
        if (next.turns.length === 0) break;
        turns.push(...next.turns);
      }
      return { ...first, turns };
    },
    enabled: Boolean(id),
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
}

export function useTaskSessions(taskId: string | null) {
  return useQuery({
    queryKey: ["sessions", "live", "task", taskId],
    queryFn: () =>
      api.sessions.live({
        task_id: taskId as string,
        active: false,
        limit: 100,
      }),
    enabled: Boolean(taskId),
    select: (data) => data.sessions,
  });
}

export function useSessionSubagents(sessionId: string | null, live = false) {
  return useQuery({
    queryKey: ["sessions", "subagents", sessionId],
    queryFn: () => api.sessions.subagents(sessionId as string),
    select: (data) => data.subagents,
    enabled: Boolean(sessionId),
    retry: false,
    // Keep polling while the parent works (a subagent may start at any moment) or
    // any reported subagent still runs; settle to rest once everything is quiet.
    refetchInterval: (query) => {
      const data = query.state.data as { subagents?: { status: string }[] } | undefined;
      // An unexpected payload must settle polling to rest, never crash the view.
      const active = data?.subagents?.some((subagent) => subagent.status === "running");
      return live || active ? 3000 : false;
    },
  });
}

export function useSessionLineage(sessionId: string | null) {
  return useQuery({
    queryKey: ["sessions", "lineage", sessionId],
    queryFn: () => api.sessions.lineage(sessionId as string),
    enabled: Boolean(sessionId),
    retry: false,
  });
}

export function useSessionChildren(sessionId: string | null, live = false) {
  return useQuery({
    queryKey: ["sessions", "children", sessionId],
    queryFn: () => api.sessions.children(sessionId as string),
    select: (data) => data.sessions,
    enabled: Boolean(sessionId),
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data as { sessions?: { status: string }[] } | undefined;
      const active = data?.sessions?.some((session) =>
        ["running", "waiting", "queued"].includes(session.status),
      );
      return live || active ? 3000 : false;
    },
  });
}

export function useSessionMessages(sessionId: string | null) {
  return useQuery({
    queryKey: ["sessions", "messages", sessionId],
    queryFn: () => api.sessions.messages(sessionId as string),
    select: (data) => data.messages,
    enabled: Boolean(sessionId),
    staleTime: 0,
    retry: false,
  });
}

function useSessionMessageAction(sessionId: string | null) {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["sessions", "messages", sessionId] });
}

export function useSendSessionMessage(sessionId: string | null) {
  const refresh = useSessionMessageAction(sessionId);
  return useMutation({
    mutationFn: (body: string) => api.sessions.sendMessage(sessionId as string, body),
    onSuccess: refresh,
  });
}

export function useCancelSessionMessage(sessionId: string | null) {
  const refresh = useSessionMessageAction(sessionId);
  return useMutation({
    mutationFn: (messageId: string) => api.sessions.cancelMessage(messageId),
    onSuccess: refresh,
  });
}

export function useMoveSessionMessage(sessionId: string | null) {
  const refresh = useSessionMessageAction(sessionId);
  return useMutation({
    mutationFn: (input: { messageId: string; direction: "up" | "down" }) =>
      api.sessions.moveMessage(input.messageId, input.direction),
    onSuccess: refresh,
  });
}

export function useDeliverSessionMessage(sessionId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) => api.sessions.deliverMessage(messageId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sessions", "messages", sessionId] });
      void qc.invalidateQueries({ queryKey: ["chat"] });
    },
  });
}
