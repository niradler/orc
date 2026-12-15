import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { withOrcKit } from "@/lib/orc-kit";
import { useAppearance, useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { isolatedHtml } from "./sandboxed-html";

export const VisualContext = createContext<{
  data?: Record<string, unknown>;
  expanded: boolean;
  fullscreen: boolean;
}>({ expanded: false, fullscreen: false });

/**
 * Inline HTML beside an answer. The sandbox has no `allow-same-origin`, so the
 * frame runs on an opaque origin with no ORC storage, credentials, API or parent
 * access, and the injected CSP blocks scripted requests (fetch, network images,
 * fonts, forms). The frame can still navigate itself to another URL, so its
 * content is untrusted output, and its scripts run on this page's main thread.
 */
export function HtmlBlock({
  html,
  title,
  height = "short",
  artifact = false,
}: {
  html: string;
  title?: string;
  height?: "short" | "tall";
  artifact?: boolean;
}) {
  const { data, expanded, fullscreen } = useContext(VisualContext);
  const port = useRef<MessagePort | null>(null);
  // An iframe can navigate while retaining its WindowProxy. Bind the channel to the injected document.
  const [channelId] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"));
  const latest = useRef(data);
  useLayoutEffect(() => {
    latest.current = data;
    if (data) port.current?.postMessage(data);
  }, [data]);
  const { theme } = useTheme();
  const { darkBackground } = useAppearance();
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    function measure(event: MessageEvent) {
      if (!element || event.source !== element.contentWindow || event.origin !== "null") return;
      if (event.data?.orcDataReady === channelId && event.ports[0] && latest.current) {
        port.current?.close();
        port.current = event.ports[0];
        port.current.postMessage(latest.current);
        return;
      }
      const size = event.data?.orcInlineHeight;
      if (!Number.isSafeInteger(size) || size <= 0) return;
      element.style.setProperty("--inline-height", `${Math.min(size, 4096)}px`);
    }
    window.addEventListener("message", measure);
    return () => {
      port.current?.close();
      port.current = null;
      window.removeEventListener("message", measure);
    };
  }, [channelId]);
  return (
    <iframe
      ref={frame}
      style={{ colorScheme: theme }}
      data-testid={artifact ? "chat-ui-scratchpad-html" : "chat-ui-html"}
      title={title ?? "Inline HTML content"}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      srcDoc={isolatedHtml(
        withOrcKit(html, theme, darkBackground),
        theme,
        data ? channelId : undefined,
      )}
      className={cn(
        "block w-full rounded-md bg-background",
        fullscreen ? "h-full min-h-0" : "h-[var(--inline-height,150px)]",
        !fullscreen &&
          !data &&
          (expanded ? "max-h-[70dvh]" : height === "tall" ? "max-h-[26rem]" : "max-h-60"),
      )}
    />
  );
}
