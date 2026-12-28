import type { ChatThread } from "@orcai/core/chat";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "@/api/client";

export const chatTailKey = (id: string) => ["chat-tail", id] as const;

export function useChatTailPrefetch() {
  const queryClient = useQueryClient();
  const recent = useQuery({
    queryKey: ["chat-threads", "recent"],
    queryFn: () => api.chat.list(),
    select: (data) =>
      data.threads
        .filter((thread) => !thread.spawnedFrom)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 10),
  });
  useEffect(() => {
    const threads = recent.data;
    if (!threads) return;
    const keep = new Set(threads.map((thread) => thread.id));
    queryClient.removeQueries({
      queryKey: ["chat-tail"],
      predicate: (query) => !keep.has(String(query.queryKey[1])),
    });
    const controller = new AbortController();
    void (async () => {
      for (const thread of threads) {
        if (controller.signal.aborted) return;
        const cached = queryClient.getQueryData<ChatThread>(chatTailKey(thread.id));
        if (cached && cached.updatedAt >= thread.updatedAt) continue;
        await queryClient
          .fetchQuery({
            queryKey: chatTailKey(thread.id),
            queryFn: ({ signal }) => api.chat.get(thread.id, signal),
            staleTime: 0,
            gcTime: Number.POSITIVE_INFINITY,
          })
          .catch(() => undefined);
      }
    })();
    return () => controller.abort();
  }, [recent.data, queryClient]);
}
