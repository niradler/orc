import type { AssistantSelection } from "@orcai/core/chat";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext } from "react";
import { api } from "@/api/client";
import { useChat } from "@/hooks/useChat";
export const AssistantSessionContext = createContext<AssistantSessions | null>(null);

export function useAssistantSessions(instance: string) {
  const { openThread, streaming } = useChat();
  const client = useQueryClient();
  const select = useMutation({
    mutationFn: (selection: AssistantSelection) =>
      api.agentInstances.selectConversation(instance, selection),
  });
  return {
    instance,
    disabled: streaming || select.isPending,
    error: select.error?.message,
    choose(selection: AssistantSelection, close?: () => void) {
      select.mutate(selection, {
        onSuccess: (next) => {
          client.setQueryData(["sessions", "assistant-thread", instance], next);
          void client.invalidateQueries({ queryKey: ["sessions", "conversations", instance] });
          close?.();
          openThread(next);
        },
      });
    },
  };
}
export type AssistantSessions = ReturnType<typeof useAssistantSessions>;
