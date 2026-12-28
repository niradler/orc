import type { Scratchpad } from "@orcai/core/scratchpad";
import { lazy, Suspense } from "react";
import { Markdown } from "@/components/Markdown";
import { HtmlBlock, VisualContext } from "./HtmlBlock";

const DiagramPreview = lazy(() => import("./ScratchpadDiagramPreview"));

export function ScratchpadArtifact({
  pad,
  expanded,
  fullscreen = false,
}: {
  pad: Scratchpad;
  expanded: boolean;
  fullscreen?: boolean;
}) {
  if (pad.kind === "html") {
    return (
      <VisualContext.Provider value={{ expanded, fullscreen }}>
        <HtmlBlock html={pad.content} title={`${pad.title} preview`} artifact />
      </VisualContext.Provider>
    );
  }
  if (pad.kind === "diagram") {
    return (
      <Suspense fallback={<p role="status">Loading diagram…</p>}>
        <DiagramPreview
          key={pad.content}
          content={pad.content}
          title={pad.title}
          expanded={expanded}
          fullscreen={fullscreen}
        />
      </Suspense>
    );
  }
  if (fullscreen && pad.kind !== "doc")
    return (
      <div className="min-h-0 flex-1 overflow-auto">
        <Markdown readable>{pad.content}</Markdown>
      </div>
    );
  if (expanded) return <Markdown readable>{pad.content}</Markdown>;
  return <p className="line-clamp-4 whitespace-pre-wrap break-words text-xs">{pad.content}</p>;
}
