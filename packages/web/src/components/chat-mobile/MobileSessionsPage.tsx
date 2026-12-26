import { ChevronLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import { SessionListBody } from "@/components/ChatControls";
import { SessionListControls } from "@/components/SessionListControls";
import { useSessionHistory } from "@/hooks/useSessionHistory";
import type { SessionHomeNav } from "@/hooks/useSessionHome";

/** The phone Sessions page: the same history model as the desktop picker, laid
 *  out as a full page with search, state filters and project groups. */
export function MobileSessionsPage({ home }: { home: SessionHomeNav }) {
  const history = useSessionHistory({ home, forceOpen: true });
  const { setOpen } = history;
  const root = useRef<HTMLElement>(null);
  const close = () => setOpen(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus and Escape bind once when the page opens
  useEffect(() => {
    root.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      // Document-level like the shared sheets: Escape closes from any focus,
      // unless a nested control (editor, menu) already consumed it. An open
      // transcript sheet owns Escape first and returns to this list.
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"]')
      )
        setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.querySelector<HTMLElement>('[data-testid="chat-sessions-button"]')?.focus();
    };
  }, []);
  return (
    <section
      ref={root}
      tabIndex={-1}
      data-testid="chat-sessions-dialog"
      data-session-list-wide="true"
      aria-label="Sessions"
      className="absolute inset-0 z-30 flex flex-col bg-background outline-none"
    >
      <header className="flex min-h-12 shrink-0 items-start gap-1 border-b border-border px-2">
        <button
          type="button"
          aria-label="Close"
          onClick={close}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-on-surface-variant hover:bg-surface hover:text-on-surface"
        >
          <ChevronLeft size={20} />
        </button>
        <SessionListControls history={history} />
      </header>
      <div ref={history.scrollerRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-6 pt-2">
        <SessionListBody history={history} />
      </div>
    </section>
  );
}
