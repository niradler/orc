import { Files, GitBranch, Globe, List } from "lucide-react";
import type { InspectorTab } from "@/lib/session-home";
import { cn } from "@/lib/utils";

/** One tab vocabulary for the desktop inspector and the phone inspector page.
 *  Changes combines the working-tree review and the branch's PR review.
 *  Browser is the Electron desktop's only extra tab. */
export const INSPECTOR_TAB_DEFS: {
  id: InspectorTab;
  label: string;
  Icon: typeof GitBranch;
  desktopOnly?: boolean;
}[] = [
  { id: "overview", label: "Overview", Icon: GitBranch },
  { id: "diff", label: "Changes", Icon: List },
  { id: "files", label: "Files", Icon: Files },
  { id: "browser", label: "Browser", Icon: Globe, desktopOnly: true },
];

export function InspectorTabs({
  git,
  linkedReview = false,
  browser = false,
  shown,
  onSelect,
  className,
}: {
  /** Git-backed tabs read the session's folder, terminal or not. */
  git: boolean;
  linkedReview?: boolean;
  /** The Electron desktop app adds the Browser tab. */
  browser?: boolean;
  shown: InspectorTab;
  onSelect: (tab: InspectorTab) => void;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label="Inspector"
      className={cn(
        "flex min-w-0 gap-1",
        shown === "browser" ? "@container/inspector-tabs" : "flex-wrap",
        className,
      )}
    >
      {INSPECTOR_TAB_DEFS.filter((tab) => browser || !tab.desktopOnly).map(
        ({ id, label, Icon }) => {
          const disabled = !git && (id === "files" || (id === "diff" && !linkedReview));
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-label={label}
              title={label}
              data-testid={`session-inspector-tab-${id}`}
              aria-selected={shown === id}
              disabled={disabled}
              onClick={() => {
                if (linkedReview && id === "diff") return;
                onSelect(id);
              }}
              className={cn(
                "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium",
                shown === "browser"
                  ? "min-w-8 justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  : "sm:px-3 sm:text-sm",
                shown === id
                  ? "bg-surface-highest text-on-surface"
                  : "text-outline hover:bg-surface hover:text-on-surface",
                disabled && "opacity-40",
              )}
            >
              <Icon size={14} aria-hidden="true" />
              <span
                className={shown === "browser" ? "@max-[22rem]/inspector-tabs:sr-only" : undefined}
              >
                {label}
              </span>
            </button>
          );
        },
      )}
    </div>
  );
}
