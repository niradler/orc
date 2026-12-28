import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { groupChatMessages } from "@/lib/chat-message-groups";
import type { useChat } from "./useChat";

export function useInventoryJump(
  viewport: HTMLElement | null,
  revealMessage: (element: HTMLElement) => void,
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
      void loadOlder(id);
      return;
    }
    if (!viewport) return;
    // Older messages reach the assistant runtime after the history state changes.
    // Wait for its DOM commit before consuming the one-shot navigation.
    function consume() {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete("message");
          next.delete("messageThread");
          return next;
        },
        { replace: true },
      );
    }
    const root = viewport;
    const target = displayId ?? id;
    const observer = new MutationObserver(reveal);
    const timer = window.setTimeout(() => {
      observer.disconnect();
      consume();
    }, 5000);
    function reveal() {
      const el = root.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target)}"]`);
      if (!el) return;
      observer.disconnect();
      window.clearTimeout(timer);
      revealMessage(el);
      el.animate(
        [{ backgroundColor: "var(--color-surface-highest)" }, { backgroundColor: "transparent" }],
        { duration: 2000 },
      );
      consume();
    }
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-message-id"],
    });
    const frame = requestAnimationFrame(reveal);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [
    active,
    viewport,
    id,
    messages,
    loadingHistory,
    historyBefore,
    error,
    loadOlder,
    setParams,
    revealMessage,
  ]);
}
