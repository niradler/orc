import type { ChatAssistantHandoff, ChatMessage } from "@orcai/core/chat";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Markdown } from "@/components/Markdown";

export function handoffReplyIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  messages.forEach((message, index) => {
    if (message.role === "assistant" && messages[index - 1]?.automation === "handoff")
      ids.add(message.id);
  });
  return ids;
}

function DividerLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="mx-auto my-3 flex w-full max-w-(--chat-width) items-center gap-2 text-xs text-on-surface-variant"
    >
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-outline-variant" />
      <span className="flex min-w-0 items-center gap-1.5">{children}</span>
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-outline-variant" />
    </div>
  );
}

export function AssistantHandoffPrompt() {
  return <DividerLine testId="assistant-handoff-prompt">Handoff written</DividerLine>;
}

export function AssistantHandoffReply({ content }: { content: string }) {
  return (
    <details
      data-testid="assistant-handoff-reply"
      className="group mx-auto mb-2 w-full max-w-(--chat-width) min-w-0 rounded-md border border-border"
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-2 text-xs text-on-surface-variant max-sm:min-h-11">
        <ChevronRight
          aria-hidden="true"
          size={14}
          className="shrink-0 transition-transform group-open:rotate-90"
        />
        Handoff
      </summary>
      <div className="min-w-0 wrap-break-word px-3 pb-2 text-sm">
        <Markdown chat>{content}</Markdown>
      </div>
    </details>
  );
}

export function AssistantSessionDivider({
  handoff,
}: {
  handoff: ChatAssistantHandoff | undefined;
}) {
  return (
    <DividerLine testId="assistant-session-divider">
      New session · handoff
      {handoff?.status === "degraded" && (
        <span data-testid="assistant-handoff-degraded" className="text-warning">
          · degraded
        </span>
      )}
    </DividerLine>
  );
}
