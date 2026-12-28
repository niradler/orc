import type { ChatModels } from "@orcai/core/chat";

export const modelCatalogQuery = {
  retry: false,
  staleTime: ({ state }: { state: { data: ChatModels | undefined } }) =>
    state.data?.warning || state.data?.refreshing ? 0 : 120_000,
  refetchInterval: ({ state }: { state: { data: ChatModels | undefined } }) =>
    state.data?.refreshing ? 1_000 : false,
} as const;
