import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import { AssistantHistory } from "@/components/AssistantHistory";
import { AssistantSessionContext, useAssistantSessions } from "@/components/AssistantSessions";
import { ChatPanel } from "@/components/ChatPanel";
import { OrcLoader } from "@/components/OrcLoader";
import { Button } from "@/components/ui/button";
import { useLeaveAssistantView } from "@/hooks/useAssistantView";
import { useChat } from "@/hooks/useChat";

export function AssistantPanel({
  instance,
  ...panel
}: Parameters<typeof ChatPanel>[0] & { instance: string }) {
  const { thread, streaming, openThread, draft, setDraft, tabs } = useChat();
  const sessions = useAssistantSessions(instance);
  const leaveAssistant = useLeaveAssistantView();
  const selected = thread?.assistant?.id === instance ? thread : null;
  const location = useLocation();
  const navigate = useNavigate();
  const applied = useRef<string | null>(null);
  useEffect(() => {
    const prompt = location.state?.flowPrompt;
    if (
      !selected ||
      !panel.fullscreen ||
      instance !== "assistant" ||
      typeof prompt !== "string" ||
      applied.current === location.key
    )
      return;
    applied.current = location.key;
    if (!draft.trim()) setDraft(prompt);
    else if (
      draft !== prompt &&
      window.confirm(
        "Append this flow request to your unsent message? Cancel keeps your draft unchanged.",
      )
    )
      setDraft(`${draft}\n\n${prompt}`);
    navigate(location.pathname + location.search, { replace: true, state: null });
  }, [selected, panel.fullscreen, instance, location, draft, setDraft, navigate]);
  const latest = useQuery({
    queryKey: ["sessions", "assistant-thread", instance],
    queryFn:
      instance === "assistant"
        ? api.chat.assistantThread
        : () => api.agentInstances.thread(instance),
    enabled: panel.open,
    retry: false,
  });
  const behind =
    !!selected?.assistant?.handoff &&
    latest.data?.assistant?.previous === selected.id &&
    !streaming;
  const lastSelected = useRef<string | null>(null);
  useEffect(() => {
    if (selected) lastSelected.current = selected.id;
    if (!panel.open || latest.data?.assistant?.id !== instance || (selected && !behind)) return;
    // A cleared selection is a conversation switch out of the Assistant, not an entry.
    if (!selected && lastSelected.current) {
      const previous = tabs.find((tab) => tab.thread?.id === lastSelected.current);
      if (previous && !previous.hidden && previous.thread?.assistant?.id === instance) {
        leaveAssistant();
        return;
      }
    }
    openThread(latest.data);
  }, [behind, instance, latest.data, leaveAssistant, openThread, panel.open, selected, tabs]);

  if (!panel.open) return null;
  if (!selected)
    return (
      <div
        data-testid="assistant-panel"
        className={
          panel.fullscreen
            ? "flex min-h-0 flex-1 items-center justify-center p-4"
            : "flex h-full w-[min(420px,100vw)] items-center justify-center border-l border-border p-4"
        }
      >
        {latest.isError ? (
          <div className="space-y-3">
            {panel.onBackToChat && <Button onClick={panel.onBackToChat}>Back to chat</Button>}
            <p role="alert" className="text-sm text-error">
              {latest.error.message}
            </p>
            <Button type="button" onClick={() => void latest.refetch()}>
              Try again
            </Button>
            <Link
              className="ml-3 underline"
              to={
                instance === "assistant"
                  ? "/settings?settingsSection=assistant"
                  : "/packages/agents"
              }
            >
              {instance === "assistant" ? "Assistant settings" : "Agents"}
            </Link>
          </div>
        ) : (
          <OrcLoader label="Opening Assistant…" />
        )}
      </div>
    );
  return (
    <AssistantSessionContext.Provider value={sessions}>
      <ChatPanel
        {...panel}
        historyStart={
          <AssistantHistory key={selected.id} previous={selected.assistant?.previous} />
        }
      />
    </AssistantSessionContext.Provider>
  );
}
