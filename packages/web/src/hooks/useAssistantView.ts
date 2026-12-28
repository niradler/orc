import { useNavigate } from "react-router-dom";
import { useChat } from "@/hooks/useChat";

// Clearing the URL flag unmounts AssistantPanel before it can reopen over the selection.
export function useLeaveAssistantView() {
  const { surface } = useChat();
  const navigate = useNavigate();
  return () => {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get("assistant");
    const owns = surface === "page" ? mode === "1" : mode === "side";
    if (!owns) return;
    params.delete("assistant");
    params.delete("agentInstance");
    navigate({ search: params.toString(), hash: window.location.hash }, { replace: true });
  };
}
