import { JSONUIProvider, Renderer, type Spec } from "@json-render/react";
import { parseChatUiSpec } from "@orcai/core/chat-ui";
import { readChatData } from "@orcai/core/scratchpad";
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useScratchpad } from "@/hooks/useScratchpads";
import { ChatUiActionProvider, useChatUiHandlers } from "./actions";
import { ExpandablePanel } from "./ExpandablePanel";
import { VisualContext } from "./HtmlBlock";
import { InvalidChatUi } from "./InvalidChatUi";
import { registry } from "./registry";

function SpecView({ spec }: { spec: Spec }) {
  const handlers = useChatUiHandlers();
  const navigate = useNavigate();
  return (
    <JSONUIProvider
      registry={registry}
      handlers={handlers}
      navigate={navigate}
      initialState={spec.state}
    >
      <Renderer spec={spec} registry={registry} />
    </JSONUIProvider>
  );
}

function LiveView({ source, padId }: { source: string; padId: string }) {
  const { data: pad, isLoading, error } = useScratchpad(padId);
  const data = useMemo(() => {
    if (!pad) return null;
    try {
      return readChatData(pad);
    } catch {
      return null;
    }
  }, [pad]);
  const parsed = useMemo(() => data && parseChatUiSpec(source, data), [data, source]);
  if (isLoading) return <p role="status">Loading visual…</p>;
  if (!pad || error) return <p role="alert">Scratchpad unavailable.</p>;
  if (!data || !parsed?.ok)
    return (
      <p role="alert">
        {parsed && !parsed.ok ? parsed.error : "Expected a JSON doc tagged chat-data."}
      </p>
    );
  const root = parsed.spec.elements[parsed.spec.root];
  return (
    <ExpandablePanel
      title={pad.title}
      testId="chat-ui-live"
      canExpand
      previewHeight={root?.type === "Html" && root.props.height !== "tall" ? "short" : "tall"}
    >
      {(expanded, fullscreen) => (
        <VisualContext.Provider
          value={{ data, expanded, fullscreen: fullscreen && root?.type === "Html" }}
        >
          <SpecView spec={parsed.spec} />
        </VisualContext.Provider>
      )}
    </ExpandablePanel>
  );
}

/** Lazy chunk: validates the spec and renders it with live ORC components. */
export default function ChatUiRenderer({ source }: { source: string }) {
  const parsed = useMemo(() => parseChatUiSpec(source), [source]);
  if (!parsed.ok && !parsed.padId) return <InvalidChatUi source={source} error={parsed.error} />;
  return (
    <div data-testid="chat-ui-block" className="my-2 min-w-0">
      <ChatUiActionProvider>
        {parsed.ok ? (
          <SpecView spec={parsed.spec} />
        ) : (
          parsed.padId && <LiveView key={parsed.padId} source={source} padId={parsed.padId} />
        )}
      </ChatUiActionProvider>
    </div>
  );
}
