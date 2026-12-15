import { useLayoutEffect, useRef } from "react";
import { withOrcKit } from "@/lib/orc-kit";
import { useAppearance, useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { isolatedHtml } from "./sandboxed-html";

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
}: {
  html: string;
  title?: string;
  height?: "short" | "tall";
}) {
  const { theme } = useTheme();
  const { darkBackground } = useAppearance();
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    function measure(event: MessageEvent) {
      if (!element || event.source !== element.contentWindow || event.origin !== "null") return;
      const size = event.data?.orcInlineHeight;
      if (!Number.isSafeInteger(size) || size <= 0) return;
      element.style.height = `${Math.min(size, 2048)}px`;
    }
    window.addEventListener("message", measure);
    return () => window.removeEventListener("message", measure);
  }, []);
  return (
    <iframe
      ref={frame}
      style={{ colorScheme: theme }}
      data-testid="chat-ui-html"
      title={title ?? "Inline HTML content"}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      srcDoc={isolatedHtml(withOrcKit(html, theme, darkBackground), theme)}
      className={cn(
        "block w-full rounded-md bg-background",
        height === "tall" ? "max-h-[26rem]" : "max-h-60",
      )}
    />
  );
}
