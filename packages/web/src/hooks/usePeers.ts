import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, getApiUrl } from "@/api/client";

export function usePeers(enabled = true) {
  return useQuery({
    queryKey: ["peers", getApiUrl()],
    queryFn: api.peers.list,
    enabled,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

export function useMoves() {
  return useQuery({
    queryKey: ["peer-moves", getApiUrl()],
    queryFn: api.peers.moves,
    select: (data) => data.items,
    staleTime: 5_000,
    refetchInterval: 15_000,
  });
}

/** Everything waiting for an answer on this ORC. */
export function useWaitingCount(): number {
  return useMoves().data?.filter(isWaiting).length ?? 0;
}

export const isWaiting = (move: { direction: string; state: string }): boolean =>
  move.direction === "in" && move.state === "waiting";

export function useRefreshPeers() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ["peers"] }),
      client.invalidateQueries({ queryKey: ["peer-status"] }),
      client.invalidateQueries({ queryKey: ["peer-moves"] }),
    ]);
}

export const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
