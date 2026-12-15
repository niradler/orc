import { type RefObject, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { groupChatMessages } from "@/lib/chat-message-groups";
import type { useChat } from "./useChat";

export function useInventoryJump(
  viewport: RefObject<HTMLElement | null>,
  chat: Pick<
    ReturnType<typeof useChat>,
    "thread" | "messages" | "loadingHistory" | "loadOlder" | "historyBefore" | "error"
  >,
) {
  const [params, setParams] = useSearchParams();
  const id = params.get("message");
  const thread = params.get("messageThread");
  const { messages, loadingHistory, historyBefore, loadOlder, error } = chat;
  const active = chat.thread?.id === thread;
  useEffect(() => {
    if (!id || !active || loadingHistory) return;
    const displayId = groupChatMessages(messages).displayId.get(id);
    if (!displayId && historyBefore !== null && !error) {
      void loadOlder();
      return;
    }
    const frame = requestAnimationFrame(() => {
      const el = viewport.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(displayId ?? id)}"]`,
      );
      if (!el) return;
      el.scrollIntoView({ block: "center" });
      el.animate(
        [{ backgroundColor: "var(--color-surface-highest)" }, { backgroundColor: "transparent" }],
        { duration: 2000 },
      );
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete("message");
          next.delete("messageThread");
          return next;
        },
        { replace: true },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [active, viewport, id, messages, loadingHistory, historyBefore, error, loadOlder, setParams]);
}
