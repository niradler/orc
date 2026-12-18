import { nativeChatAgent } from "@orcai/core/chat";
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError, api } from "@/api/client";
import { useChat } from "@/hooks/useChat";
import { useSessionHome } from "@/hooks/useSessionHome";

export function useOpenLiveSession() {
  const { surface, openThread, tabs, selectTab } = useChat();
  const { go } = useSessionHome();
  const navigate = useNavigate();
  return useCallback(
    async (id: string) => {
      const session = await api.sessions.liveOne(id);
      const open = tabs.find(
        (tab) =>
          tab.thread?.sourceId === id ||
          (!!session.session_id && tab.thread?.runtimeId === session.session_id),
      );
      if (open?.thread) {
        selectTab(open.key);
        if (surface === "page") {
          go({ viewId: null, terminalId: null, liveId: null }, { chatThread: open.thread.id });
        }
        return;
      }
      const view = () => {
        if (surface === "page") go({ viewId: id, terminalId: null, liveId: null });
        else navigate(`/chat?sessionLive=${encodeURIComponent(id)}`);
      };
      if (!nativeChatAgent(session.agent)) {
        view();
        return;
      }
      const thread = await api.chat.resume(id).catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 404) return null;
        throw cause;
      });
      if (!thread) {
        view();
        return;
      }
      openThread(thread);
      if (surface === "page") {
        go({ viewId: null, terminalId: null, liveId: null }, { chatThread: thread.id });
      }
    },
    [go, navigate, openThread, selectTab, surface, tabs],
  );
}
