import {
  ArrowUpRight,
  ChevronRight,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  Inbox,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  SquarePen,
  SquareTerminal,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { AgentIcon, agentDisplayName } from "@/components/AgentIcon";
import { CreateProjectDialog } from "@/components/CreateProjectDialog";
import { Highlight } from "@/components/Highlight";
import { SessionActions } from "@/components/SessionActions";
import { SessionDetailsHint, SessionHistoryDetails } from "@/components/SessionHistoryDetails";
import { SessionListControls, SessionListStatus } from "@/components/SessionListControls";
import {
  AutomaticSessionIcon,
  SessionRowContent,
  SessionRunChip,
  SubagentChip,
  sessionRowButtonClass,
  sessionRowClass,
} from "@/components/SessionRowContent";
import { StateBadge } from "@/components/StateBadge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { usePanelWidth } from "@/hooks/usePanelWidth";
import { type SessionHistory, useSessionHistory } from "@/hooks/useSessionHistory";
import type { SessionHomeNav } from "@/hooks/useSessionHome";
import { AGENT_STATES, type AgentState, rollupState } from "@/lib/agent-state";
import {
  type ChatHistoryEntry,
  entryAgent,
  groupByStarter,
  nestedLabel,
  withDescendants,
} from "@/lib/chat-history-list";
import { formatRelative } from "@/lib/relative-time";
import { filterCounts } from "@/lib/session-filter";
import { cn } from "@/lib/utils";

export function ChatSessionPicker({
  enabled = true,
  docked = false,
  rail = false,
  wide = false,
  hideTrigger = false,
  home,
}: {
  enabled?: boolean;
  docked?: boolean;
  rail?: boolean;
  wide?: boolean;
  hideTrigger?: boolean;
  home?: SessionHomeNav;
}) {
  const history = useSessionHistory({ enabled, docked, rail, home });
  const { newSession, open, setOpen, pending, stateOf, isSelected, shown, selectEntry } = history;
  if (rail)
    return (
      <aside
        data-testid="session-rail"
        aria-label="Sessions"
        className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-border py-3"
      >
        <ActionHelp label="Show session list">
          <Button
            variant="ghost"
            size="icon"
            data-testid="session-list-expand"
            aria-label="Show session list"
            onClick={() => home?.go({ listHidden: false })}
          >
            <PanelLeftOpen size={16} />
          </Button>
        </ActionHelp>
        <ActionHelp label="New session">
          <Button
            variant="ghost"
            size="icon"
            data-testid="chat-clear-button"
            aria-label="New session"
            disabled={pending}
            onClick={newSession}
          >
            <SquarePen size={16} />
          </Button>
        </ActionHelp>
        <div className="mt-2 flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto">
          {shown.map((entry) => {
            const state = stateOf(entry);
            const agent = entryAgent(entry);
            const selected = isSelected(entry);
            return (
              <ActionHelp
                key={entry.id}
                label={entry.title}
                description={`${agent || "Unknown provider"} · ${AGENT_STATES[state].label}`}
              >
                <button
                  type="button"
                  data-testid="session-rail-item"
                  data-history-id={entry.id}
                  data-state={state}
                  aria-label={`${entry.title} · ${AGENT_STATES[state].label}`}
                  aria-current={selected ? "true" : undefined}
                  disabled={pending}
                  onClick={() => selectEntry(entry)}
                  className={`relative flex size-10 shrink-0 items-center justify-center rounded-md ${selected ? "bg-surface-highest" : "hover:bg-surface"}`}
                >
                  <ProviderMark agent={agent} />
                  <span className="absolute right-0.5 bottom-0.5">
                    <StateBadge state={state} compact context={agent || undefined} />
                  </span>
                </button>
              </ActionHelp>
            );
          })}
        </div>
      </aside>
    );
  return (
    <SessionHistoryFrame
      docked={docked}
      wide={wide}
      hideTrigger={hideTrigger}
      open={open}
      onOpenChange={setOpen}
      onCollapse={home ? () => home.go({ listHidden: true }) : undefined}
      history={history}
    >
      <SessionListBody history={history} />
    </SessionHistoryFrame>
  );
}

export function SessionListBody({ history }: { history: SessionHistory }) {
  const {
    search,
    loadMore,
    hasMore,
    pending,
    listError,
    section,
    groupExpanded,
    toggleProject,
    refreshingSessions,
    refreshSessions,
    filter,
    stateOf,
    countedStateOf,
    isSelected,
    shown,
    visibleGroups,
    hiddenCount,
    hiddenAttention,
    compactGroups,
    projectFromFolder,
    adoptFolder,
    closeAdopt,
    expandProject,
    loading,
    selectEntry,
    removeEntry,
    newProjectSession,
    selectedArchive,
    sort,
    agentGroups,
  } = history;
  const multiple = section === "recents" && new Set(shown.map((row) => row.projectId)).size > 1;
  const renderRow = (entry: ChatHistoryEntry, parent?: ChatHistoryEntry): ReactNode => (
    <HistoryRow
      key={entry.id}
      entry={entry}
      state={stateOf(entry)}
      pending={pending}
      selected={isSelected(entry)}
      terminal={!!(history.home || entry.kind === "terminal") && !!entry.terminalId}
      project={
        multiple && entry.projectId ? history.projectById.get(entry.projectId)?.name : undefined
      }
      query={search}
      agentFilter={history.agentFilter}
      parentTitle={
        parent && entry.projectId !== undefined && entry.projectId === parent.projectId
          ? parent.title
          : undefined
      }
      onSelect={() => selectEntry(entry)}
      onRemove={() => removeEntry(entry)}
      nested={entry.children?.map((child) => renderRow(child, entry))}
    />
  );
  const renderRows = (rows: readonly ChatHistoryEntry[], limit?: number) =>
    groupByStarter(rows)
      .slice(0, limit)
      .map((item) => {
        if (!("starter" in item)) return renderRow(item);
        const { starter, rows: started } = item;
        const filtering = !!search.trim() || !!history.agentFilter;
        const state = rollupState(started.map(countedStateOf));
        return (
          <SubagentList
            key={`${starter.id}:${filtering}`}
            testId="session-started-group"
            className="pb-0 pl-1"
            defaultOpen={filtering || started.flatMap(withDescendants).some(isSelected)}
            label={`${started.length} ${started.length === 1 ? "session" : "sessions"} started by ${starter.title}`}
            action={
              <>
                {state && <StateBadge state={state} compact />}
                <ActionHelp label={`Open ${starter.title}`}>
                  <Button
                    variant="ghost"
                    size="icon"
                    data-testid="session-started-by"
                    aria-label={`Open ${starter.title}`}
                    className="shrink-0 text-muted-foreground"
                    disabled={pending}
                    onClick={() => history.openStarter(starter)}
                  >
                    <ArrowUpRight size={14} />
                  </Button>
                </ActionHelp>
              </>
            }
          >
            {started.map((entry) => renderRow(entry))}
          </SubagentList>
        );
      });
  return (
    <>
      {selectedArchive ? (
        <ArchiveResumeForm history={history} />
      ) : (
        <div className="min-w-0 space-y-2" {...history.stable.listProps}>
          <SessionListStatus history={history} />
          <div className="min-w-0 space-y-2">
            {section === "projects" && (
              <section
                {...history.groupProps}
                id="session-panel-projects"
                aria-label="Projects"
                data-testid="session-project-list"
                className="space-y-1"
              >
                {visibleGroups.map(({ key, project, label, cwd, rows }) => {
                  const expanded = groupExpanded(key);
                  const limit = history.rowLimit(key);
                  const Icon = project ? Folder : cwd ? FolderOpen : Inbox;
                  return (
                    <ProjectGroup
                      key={key}
                      testId={
                        project
                          ? `session-project-${project.id}`
                          : cwd
                            ? "session-folder-group"
                            : "session-project-unassigned"
                      }
                      name={label}
                      title={cwd ?? undefined}
                      icon={<Icon size={14} className="shrink-0" aria-hidden />}
                      rows={rows}
                      countedStateOf={countedStateOf}
                      expanded={expanded}
                      onToggle={() => toggleProject(key)}
                      onNew={project ? () => newProjectSession(project) : undefined}
                      onAdopt={cwd ? () => projectFromFolder(cwd) : undefined}
                    >
                      {expanded && renderRows(rows, limit)}
                      {expanded && groupByStarter(rows).length > limit && (
                        <Button
                          variant="ghost"
                          data-testid="session-group-more"
                          onClick={() => history.moreRows(key)}
                        >
                          Load older sessions
                        </Button>
                      )}
                      {!rows.length && !loading && (
                        <p className="px-2 py-1.5 text-xs text-muted-foreground">
                          No sessions in this project yet.
                        </p>
                      )}
                    </ProjectGroup>
                  );
                })}
                {hiddenCount > 0 && (
                  <Button
                    variant="ghost"
                    data-testid="session-groups-more"
                    className="h-auto min-h-11 w-full flex-wrap text-xs"
                    onClick={history.showMoreGroups}
                  >
                    Show more ({hiddenCount})
                    {hiddenAttention > 0 && (
                      <span className="text-warning">
                        {hiddenAttention} {hiddenAttention === 1 ? "needs" : "need"} you
                      </span>
                    )}
                  </Button>
                )}
                {compactGroups && (
                  <Button
                    variant="ghost"
                    className="min-h-11 w-full text-xs"
                    data-testid="session-groups-less"
                    onClick={compactGroups}
                  >
                    Show fewer
                  </Button>
                )}
                {!loading && !visibleGroups.length && (
                  <p className="px-2 text-sm text-muted-foreground">
                    {search || filter !== "all" || history.agentFilter
                      ? "No matching sessions."
                      : "No projects yet. Create a project to group its sessions here."}
                  </p>
                )}
              </section>
            )}
            {section === "recents" && (
              <div
                id="session-panel-recents"
                data-testid="chat-session-list"
                className="min-w-0 space-y-1"
              >
                {sort === "agent"
                  ? agentGroups.map((group) => (
                      <div
                        key={group.agent}
                        data-testid={`chat-session-agent-group-${group.agent}`}
                        className="min-w-0"
                      >
                        <p className="flex min-w-0 items-center gap-1.5 px-2 pb-0.5 pt-2 text-xs font-medium text-outline">
                          <ActionHelp label={`${agentDisplayName(group.agent)} sessions`}>
                            <AgentIcon agent={group.agent} className="size-3.5" />
                          </ActionHelp>
                          <span className="min-w-0 truncate">{agentDisplayName(group.agent)}</span>
                          <span className="tabular-nums">{group.rows.length}</span>
                        </p>
                        {renderRows(group.rows)}
                      </div>
                    ))
                  : renderRows(shown)}
              </div>
            )}
          </div>
          {loading && (
            <p role="status" className="px-2 text-xs text-muted-foreground">
              Loading sessions…
            </p>
          )}
          {!loading && section === "recents" && !shown.length && (
            <p className="px-2 text-sm text-muted-foreground">
              {search || filter !== "all" ? "No sessions match." : "No sessions yet."}
            </p>
          )}
          {hasMore && (
            <Button variant="ghost" data-testid="chat-history-more" onClick={loadMore}>
              Load older sessions
            </Button>
          )}
        </div>
      )}
      {listError && (
        <div className="flex flex-wrap items-center gap-2">
          <p
            role="alert"
            data-testid="chat-session-error"
            className="text-sm text-error wrap-break-word"
          >
            {listError}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void refreshSessions()}
            disabled={refreshingSessions}
          >
            Retry
          </Button>
        </div>
      )}
      {adoptFolder && (
        <CreateProjectDialog
          open
          initialName={adoptFolder.name}
          initialScope={adoptFolder.cwd}
          allowFirstTask={false}
          onClose={closeAdopt}
          onCreated={expandProject}
          onFirstTask={expandProject}
        />
      )}
    </>
  );
}

function ArchiveResumeForm({ history }: { history: SessionHistory }) {
  const {
    pending,
    select,
    selectedArchive,
    setSelectedArchive,
    repository,
    setRepository,
    branch,
    setBranch,
    commit,
    setCommit,
    subdirectory,
    setSubdirectory,
  } = history;
  if (!selectedArchive) return null;
  return (
    <section className="min-w-0 space-y-3">
      <Button variant="ghost" disabled={pending} onClick={() => setSelectedArchive(null)}>
        Back to sessions
      </Button>
      <h3 className="font-medium wrap-break-word">{selectedArchive.title}</h3>
      <p className="text-sm text-muted-foreground">
        Resume from a pushed repository, branch and exact commit. ORC verifies the checkout and
        imports the native history before opening chat.
      </p>
      {(
        [
          ["repository", "Repository", repository, setRepository],
          ["branch", "Branch", branch, setBranch],
          ["commit", "Pushed commit", commit, setCommit],
          ["subdirectory", "Repository subdirectory", subdirectory, setSubdirectory],
        ] as const
      ).map(([key, title, value, change]) => (
        <label key={key} htmlFor={`chat-archive-${key}`} className="block space-y-2 text-sm">
          {title}
          <Input
            id={`chat-archive-${key}`}
            data-testid={`chat-archive-${key}`}
            value={value}
            onChange={(event) => change(event.target.value)}
            disabled={pending}
          />
        </label>
      ))}
      <Button
        data-testid="chat-archive-prepare"
        disabled={pending || !repository || !branch || !/^[a-f0-9]{40}$/i.test(commit)}
        onClick={() =>
          void select(async () => {
            const handoff = await api.sessions.archiveResume(selectedArchive.id, {
              revision: selectedArchive.revision,
              repository,
              branch,
              commit,
              subdirectory,
            });
            if (handoff.status !== "ready" || !handoff.live_session_id)
              throw new Error(handoff.error || "The imported session is not ready to resume.");
            return api.chat.resume(handoff.live_session_id);
          }, selectedArchive.project_id)
        }
      >
        {pending ? "Preparing…" : "Resume"}
      </Button>
    </section>
  );
}

function SessionHistoryFrame({
  docked,
  wide,
  hideTrigger = false,
  open,
  onOpenChange,
  onCollapse,
  history,
  children,
}: {
  history: SessionHistory;
  docked: boolean;
  wide: boolean;
  hideTrigger?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCollapse?: () => void;
  children: ReactNode;
}) {
  const { newSession: onNew, pending: newDisabled, attention: pending, compactTrigger } = history;
  const content = history.scrollerRef;
  const sidebar = useRef<HTMLElement>(null);
  const [sidebarMax, setSidebarMax] = useState(640);
  useEffect(() => {
    const parent = sidebar.current?.parentElement;
    if (!docked || !parent) return;
    const observer = new ResizeObserver(([entry]) =>
      setSidebarMax(Math.max(208, Math.min(640, (entry?.contentRect.width ?? 1040) - 360))),
    );
    observer.observe(parent);
    return () => observer.disconnect();
  }, [docked]);
  const sidebarWidth = usePanelWidth({
    storageKey: "orc_chat_history_width",
    initial: 280,
    min: 208,
    max: sidebarMax,
  });
  const trigger = (
    <button
      type="button"
      data-testid="chat-sessions-button"
      aria-label={pending ? `Sessions, ${pending} need attention` : "Sessions, session history"}
      title="Session history"
      className={cn(
        "relative inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-surface",
        compactTrigger && "pointer-coarse:size-11",
      )}
    >
      <History size={16} />
      <span className={compactTrigger ? "sr-only" : undefined}>Sessions</span>
      {pending > 0 && (
        <span
          className={cn(
            "rounded bg-surface px-1 text-warning",
            compactTrigger && "absolute -right-1 -top-1",
          )}
        >
          {pending}
        </span>
      )}
    </button>
  );
  if (docked)
    return (
      <aside
        ref={sidebar}
        data-testid="chat-session-sidebar"
        style={{ width: sidebarWidth.width }}
        className="relative flex min-w-0 shrink-0 flex-col border-r border-border px-3 py-3"
      >
        {/* biome-ignore lint/a11y/useSemanticElements: resizable sidebar requires an interactive separator */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize session history"
          aria-valuenow={sidebarWidth.width}
          aria-valuemin={208}
          aria-valuemax={sidebarMax}
          tabIndex={0}
          data-testid="chat-history-resize"
          title="Drag to resize, use arrow keys, or double-click to reset"
          className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none hover:bg-surface-highest focus-visible:bg-focus"
          {...sidebarWidth.handleProps}
        />

        <div className="mb-2 flex">
          <SessionListControls history={history} docked>
            {onCollapse && (
              <Button
                variant="ghost"
                size="icon"
                data-testid="session-list-collapse"
                aria-label="Collapse session list"
                onClick={onCollapse}
              >
                <PanelLeftClose size={16} />
              </Button>
            )}
          </SessionListControls>
        </div>
        <div ref={content} className="min-h-0 flex-1 overflow-y-auto space-y-4">
          {children}
        </div>
      </aside>
    );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Phones render the Sessions trigger inline in the chat header instead. */}
      {!hideTrigger && (
        <div
          className={cn(
            "absolute left-2 z-10 flex items-center gap-1",
            compactTrigger ? "top-0 h-12 max-lg:h-13 pointer-coarse:h-13" : "top-1",
          )}
        >
          <DialogTrigger asChild>{trigger}</DialogTrigger>
          <Button
            variant="ghost"
            size="icon"
            data-testid="chat-clear-button"
            aria-label="New session"
            className={compactTrigger ? "pointer-coarse:size-11" : undefined}
            disabled={newDisabled}
            onClick={onNew}
          >
            <SquarePen size={16} />
          </Button>
        </div>
      )}
      <DialogContent
        ref={content}
        data-testid="chat-sessions-dialog"
        data-session-list-wide={wide || undefined}
        className={cn(
          "chat-history-drawer left-0 top-[var(--app-top,0px)] flex h-[var(--app-height,100dvh)] max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-4 rounded-none p-4",
          wide ? "w-screen" : "w-[min(340px,calc(100vw-24px))] max-sm:w-screen",
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus();
        }}
      >
        <div className="flex items-center gap-2 pr-8">
          <DialogTitle className="sr-only">Sessions</DialogTitle>
          <SessionListControls history={history} />
        </div>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function ProviderMark({ agent }: { agent: string }) {
  return (
    <ActionHelp label={`${agentDisplayName(agent)} session`}>
      <AgentIcon
        agent={agent}
        data-testid="chat-session-provider"
        data-provider={agent || "unknown"}
        className="size-5 text-muted-foreground"
      />
    </ActionHelp>
  );
}

function ProjectGroup({
  name,
  icon,
  rows,
  countedStateOf,
  expanded,
  onToggle,
  onNew,
  onAdopt,
  title,
  testId,
  children,
}: {
  name: string;
  icon: ReactNode;
  rows: ChatHistoryEntry[];
  countedStateOf: SessionHistory["countedStateOf"];
  expanded: boolean;
  onToggle: () => void;
  onNew?: () => void;
  onAdopt?: () => void;
  title?: string;
  testId: string;
  children: ReactNode;
}) {
  const counts = filterCounts(rows.map(countedStateOf));
  return (
    <div className="group" data-testid={testId}>
      <div className="flex min-w-0 items-center gap-1">
        <Button
          variant="ghost"
          className="min-w-0 flex-1 justify-start gap-1 px-1 [&_svg]:size-3.5"
          aria-expanded={expanded}
          data-testid="session-project-toggle"
          title={title}
          onClick={onToggle}
        >
          <ChevronRight
            size={13}
            aria-hidden
            className={cn("shrink-0 motion-safe:transition-transform", expanded && "rotate-90")}
          />
          {icon}
          <span className="min-w-0 truncate">{name}</span>
          <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
            {rows.length}
          </span>
          {(["needs-you", "working"] as const).map((state) => {
            const Icon = AGENT_STATES[state].Icon;
            return (
              counts[state] > 0 && (
                <span
                  key={state}
                  className={cn("inline-flex items-center gap-1 text-xs", AGENT_STATES[state].tone)}
                >
                  <Icon aria-hidden />
                  <span className="sr-only">{AGENT_STATES[state].label}</span>
                  {counts[state]}
                </span>
              )
            );
          })}
        </Button>
        {onNew && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`New session in ${name}`}
            data-testid="session-project-new"
            className="shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100 pointer-coarse:opacity-100"
            onClick={onNew}
          >
            <Plus size={15} />
          </Button>
        )}
        {onAdopt && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Make project from ${name}`}
            title={`Make project from ${name}`}
            data-testid="session-folder-adopt"
            className="shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100 pointer-coarse:opacity-100"
            onClick={onAdopt}
          >
            <FolderPlus size={15} />
          </Button>
        )}
      </div>
      {expanded && <div className="space-y-1 pl-2">{children}</div>}
    </div>
  );
}

export function HistoryRow({
  entry,
  state,
  pending,
  selected,
  terminal,
  project,
  query = "",
  agentFilter = "",
  parentTitle,
  onSelect,
  onRemove,
  nested,
}: {
  entry: ChatHistoryEntry;
  state: AgentState;
  pending: boolean;
  selected: boolean;
  terminal: boolean;
  project?: string;
  query?: string;
  agentFilter?: string;
  parentTitle?: string;
  onSelect: () => void;
  onRemove: () => Promise<void>;
  nested?: ReactNode[] | undefined;
}) {
  const tab = entry.kind === "local" ? entry.tab : null;
  const open = !!tab && !tab.hidden;
  const [menu, setMenu] = useState(false);
  const agent = entryAgent(entry);
  const live = entry.kind === "native" ? entry.session : null;

  const testId = terminal
    ? "chat-open-terminal"
    : entry.kind === "local"
      ? "chat-session-select"
      : entry.kind === "saved"
        ? "chat-resume-thread"
        : entry.kind === "native"
          ? "chat-resume-live"
          : "chat-resume-archive";
  return (
    <div
      data-testid={tab ? "chat-tab" : "chat-history-row"}
      data-history-id={entry.id}
      data-history-updated={entry.updatedAt}
      data-history-kind={entry.kind}
      data-history-open={open ? "true" : "false"}
      data-active={selected ? "true" : "false"}
      data-state={state}
      className={cn(
        "group min-w-0 rounded-md",
        selected ? "bg-surface-highest" : "hover:bg-surface",
      )}
    >
      <div className={sessionRowClass}>
        <SessionDetailsHint entry={entry} state={state} />

        <button
          type="button"
          data-testid={testId}
          aria-current={selected ? "true" : undefined}
          disabled={pending}
          onClick={onSelect}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenu(true);
          }}
          className={sessionRowButtonClass}
        >
          <SessionRowContent
            agent={agent}
            title={
              query.trim().length >= 2 ? (
                <Highlight text={entry.title} query={query} />
              ) : (
                entry.title
              )
            }
            state={state}
            stateTestId="chat-session-status"
            mode={entry.kind === "native" ? entry.session.permission_mode : null}
            project={project}
            badge={
              entry.subagents || live?.waiting_for || live?.background_work ? (
                <>
                  <SessionRunChip session={live} />
                  <SubagentChip count={entry.subagents} />
                </>
              ) : undefined
            }
            marker={
              <>
                {entry.kind === "native" && entry.session.handoff?.status === "ready" && (
                  <span data-testid="handoff-ready" className="shrink-0 text-xs text-primary">
                    Ready to resume
                  </span>
                )}
                {entry.kind === "native" &&
                  entry.session.send &&
                  entry.session.send.status !== "error" && (
                    <ActionHelp label={`Continue this session on ${entry.session.send.host_label}`}>
                      <span data-testid="session-sent" className="shrink-0 text-xs text-outline">
                        Sent to {entry.session.send.host_label}
                      </span>
                    </ActionHelp>
                  )}
                {(entry.spawned || entry.automatic) && (
                  <AutomaticSessionIcon spawned={entry.spawned} parentTitle={parentTitle} />
                )}
                {terminal && (
                  <ActionHelp label="Terminal open">
                    <span
                      data-testid="chat-session-terminal"
                      className="inline-flex shrink-0 text-muted-foreground"
                    >
                      <SquareTerminal size={13} aria-hidden="true" />
                    </span>
                  </ActionHelp>
                )}
              </>
            }
          />
          <span className="sr-only">
            {agent ? ` · ${agent}` : ""}
            {terminal ? " · Terminal" : ""}
            {tab?.draft ? " · Draft" : ""}
            {entry.kind === "archive" ? " · Import and resume" : ""}
          </span>
          {entry.kind === "saved" && entry.thread.running && (
            <span data-testid="chat-thread-running" className="sr-only">
              Running
            </span>
          )}
        </button>
        <Popover open={menu} onOpenChange={setMenu}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`Actions for ${entry.title}`}
              data-testid="chat-session-actions"
              className="inline-flex size-8 max-lg:size-11 pointer-coarse:size-11 shrink-0 items-center justify-center rounded text-xs text-outline hover:bg-surface-highest hover:text-on-surface"
            >
              <span className="lg:pointer-fine:group-hover/row:hidden lg:pointer-fine:group-focus-within/row:hidden">
                {formatRelative(entry.updatedAt)}
              </span>
              <MoreHorizontal
                size={16}
                className="hidden lg:pointer-fine:group-hover/row:block lg:pointer-fine:group-focus-within/row:block"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-72 space-y-1 wrap-anywhere"
            aria-label="Session actions"
          >
            <SessionHistoryDetails entry={entry} state={state} />
            <div className="mt-2 border-t border-border pt-1 [&_button]:flex [&_button]:w-full [&_button]:min-h-9 [&_button]:justify-start [&_button]:gap-2 [&_button]:rounded-md [&_button]:border-0 [&_button]:px-2 [&_button]:text-[13px] [&_button]:font-normal [&_button]:text-on-surface [&_button:hover]:bg-surface-highest [&_svg]:size-4">
              <Button
                variant="ghost"
                className="w-full justify-start"
                disabled={pending}
                onClick={() => {
                  setMenu(false);
                  onSelect();
                }}
              >
                {terminal ? <SquareTerminal /> : <MessageSquare />}
                {terminal ? "Open terminal" : "Open session"}
              </Button>
              {live && <SessionActions session={live} showArtifacts={false} />}
              {open && tab && (
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  data-testid="chat-tab-close"
                  disabled={pending}
                  onClick={() => {
                    setMenu(false);
                    void onRemove();
                  }}
                >
                  <EyeOff />
                  Hide from sessions
                </Button>
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>
      {entry.snippets?.[0] && (
        <p
          data-testid="chat-session-snippet"
          className="truncate pl-8 pr-2 pb-1 text-xs text-muted-foreground"
          title={entry.snippets[0]}
        >
          <Highlight text={entry.snippets[0]} query={query} />
        </p>
      )}
      {nested?.length && entry.children ? (
        <SubagentList
          key={agentFilter}
          defaultOpen={!!agentFilter}
          label={nestedLabel(entry.children)}
        >
          {nested}
        </SubagentList>
      ) : null}
    </div>
  );
}

export function SubagentList({
  label,
  children,
  testId = "chat-session-subagents",
  defaultOpen = false,
  className,
  action,
}: {
  label: string;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div data-testid={testId} className={cn("pb-1 pl-6", className)}>
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          data-testid={`${testId}-toggle`}
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${label}`}
          onClick={() => setOpen(!open)}
          className="inline-flex min-h-6 min-w-0 items-center text-left gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-surface-highest hover:text-on-surface max-sm:min-h-11 pointer-coarse:min-h-11"
        >
          <ChevronRight
            size={12}
            aria-hidden
            className={cn("shrink-0 motion-safe:transition-transform", open && "rotate-90")}
          />
          <span className="min-w-0 truncate">{label}</span>
        </button>
        {action && <span className="ml-auto flex shrink-0 items-center gap-1">{action}</span>}
      </div>
      {open && <div className="space-y-0.5 border-l border-border pl-1.5">{children}</div>}
    </div>
  );
}
