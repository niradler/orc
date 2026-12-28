import {
  Activity,
  BookOpen,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  Package,
  Settings,
  Terminal,
} from "lucide-react";
import type { ElementType, ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ActionHelp } from "@/components/ActionHelp";
import { HelpPopover } from "@/components/HelpPopover";
import { ProjectPicker } from "@/components/ProjectPicker";
import { Button } from "@/components/ui/button";
import { useHealth } from "@/hooks/useHealth";
import { useSsh } from "@/hooks/useSsh";
import { useTerminals } from "@/lib/terminals";
import { cn } from "@/lib/utils";
import {
  WORKSPACE_SECTIONS,
  workspaceDestination,
  workspaceSection,
} from "@/lib/workspace-navigation";

const icons: Record<string, ElementType> = {
  tasks: CheckSquare,
  knowledge: BookOpen,
  terminals: Terminal,
  activity: Activity,
  chat: MessageSquare,
  library: Package,
  settings: Settings,
};

export function WorkspaceSidebar({
  projectId,
  onProjectChange,
  collapsed,
  onToggle,
  embedded = false,
  onNavigate,
  onSectionNavigate,
}: {
  projectId: string;
  onProjectChange: (id: string) => void;
  collapsed: boolean;
  onToggle?: () => void;
  embedded?: boolean;
  onNavigate?: () => void;
  /** A workspace section was chosen: the desktop shell gives the page the room. */
  onSectionNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { data: health, isError } = useHealth();
  const { data: ssh } = useSsh();
  const host = ssh ? (ssh.host ?? "local") : null;
  const connectionStatus = isError
    ? "Offline"
    : health
      ? `Connected${host ? ` (${host})` : ""}`
      : "Connecting…";
  const { terminals } = useTerminals();
  const running = terminals.filter((terminal) => terminal.status === "running").length;
  const rail = collapsed && !embedded;
  const active = workspaceSection(pathname)?.id;
  const primary: ReactNode[] = [],
    utilities: ReactNode[] = [];
  for (const section of WORKSPACE_SECTIONS) {
    const utility = section.id === "settings" || section.id === "terminals";
    const label =
      section.id === "terminals" && running ? `Terminals (${running} running)` : section.label;
    const Icon = icons[section.id];
    const button = (
      <button
        key={section.id}
        type="button"
        data-testid={`nav-${section.id}`}
        aria-current={active === section.id ? "page" : undefined}
        aria-label={label}
        onClick={() => {
          navigate(workspaceDestination(section.path, projectId, search, pathname));
          onSectionNavigate?.();
          onNavigate?.();
        }}
        className={cn(
          "flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm transition-colors",
          utility &&
            "relative size-9 min-h-9 justify-center px-0 max-lg:size-11 pointer-coarse:size-11",
          rail && "justify-center px-0",
          active === section.id
            ? "bg-surface-highest text-on-surface"
            : "text-outline hover:bg-surface hover:text-on-surface",
        )}
      >
        <Icon className="size-4 shrink-0" />
        {!rail && !utility && <span className="flex-1">{section.label}</span>}
        {section.id === "terminals" && running > 0 && (
          <span className="absolute -top-0.5 right-0 rounded bg-surface px-1 text-[10px] text-primary">
            {running}
          </span>
        )}
      </button>
    );
    (utility ? utilities : primary).push(
      rail || utility ? (
        <ActionHelp key={section.id} label={label}>
          {button}
        </ActionHelp>
      ) : (
        button
      ),
    );
  }
  return (
    <aside
      data-testid="workspace-sidebar"
      className={cn(
        "flex h-full min-h-0 shrink-0 flex-col bg-sidebar px-2 py-3",
        embedded ? "w-full" : "border-r border-border",
        !embedded && (rail ? "w-16" : "w-48"),
      )}
    >
      <ProjectPicker
        projectId={projectId}
        onProjectChange={onProjectChange}
        compact={rail}
        shortcutEnabled={!embedded}
        onNavigate={onNavigate}
      />
      <nav aria-label="Workspace" className="mt-7 flex min-h-0 flex-1 flex-col gap-1 overflow-auto">
        {primary}
      </nav>
      <div
        className={cn(
          "mt-3 flex items-center justify-between border-t border-border pt-2",
          rail && "flex-col gap-1",
        )}
      >
        <HelpPopover
          testId="workspace-connection-status"
          label={`connection status: ${connectionStatus}`}
          side="top"
          icon={
            <span
              className={cn(
                "size-2 rounded-full",
                isError ? "bg-error" : health ? "bg-secondary" : "bg-outline",
              )}
            >
              <span className="sr-only">{connectionStatus}</span>
            </span>
          }
        >
          {connectionStatus}
        </HelpPopover>
        {utilities}
        {!embedded && onToggle && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={rail ? "Expand sidebar" : "Collapse sidebar"}
            className="size-8 shrink-0"
            onClick={onToggle}
          >
            {rail ? <ChevronRight /> : <ChevronLeft />}
          </Button>
        )}
      </div>
    </aside>
  );
}
