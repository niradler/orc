import { MoreHorizontal } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { CreateTerminalInput, Terminal } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ErrorState } from "@/components/ErrorState";
import { ResumeActions } from "@/components/ResumeActions";
import { ContinueInChat } from "@/components/terminals/ContinueInChat";
import { NewTerminalMenu, useTerminalLaunchDraft } from "@/components/terminals/NewTerminalMenu";
import { RenameTerminal } from "@/components/terminals/RenameTerminal";
import { TerminalCheckout } from "@/components/terminals/TerminalCheckout";
import { TerminalList } from "@/components/terminals/TerminalList";
import { TerminalSelect } from "@/components/terminals/TerminalSelect";
import { TerminalViewport } from "@/components/terminals/TerminalViewport";
import { TerminalWorkspace } from "@/components/terminals/TerminalWorkspace";
import { WorktreeManager } from "@/components/terminals/WorktreeManager";
import { Button } from "@/components/ui/button";
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { usePanelWidth } from "@/hooks/usePanelWidth";
import { useProjects } from "@/hooks/useProjects";
import { useLiveSessions } from "@/hooks/useSessions";
import { useSsh } from "@/hooks/useSsh";
import { runningTerminalForSession, terminalPath } from "@/lib/terminal-links";
import { terminalStatus } from "@/lib/terminal-presentation";
import { useTerminals } from "@/lib/terminals";
import { workspaceDestination } from "@/lib/workspace-navigation";

const SIDEBAR_DEFAULT = 256;
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 480;

const LINK_CLASS =
  "shrink-0 inline-flex min-h-11 items-center rounded-md font-label text-sm text-primary hover:text-on-surface";

// A terminal that resumed a live session points back to that session and to its linked task.
function SessionLinks({ liveSessionId }: { liveSessionId: string }) {
  const [params] = useSearchParams();
  const project = params.get("project") ?? "all";
  const { data: sessions } = useLiveSessions(false, undefined, true);
  const task = sessions?.find((s) => s.id === liveSessionId)?.task;
  return (
    <div className="shrink-0 flex items-center gap-3">
      <Link
        to={`${workspaceDestination("/chat", project, params.toString())}&sessionLive=${encodeURIComponent(liveSessionId)}`}
        data-testid="terminal-open-session"
        className={LINK_CLASS}
      >
        Session
      </Link>
      {task && (
        <Link
          to={workspaceDestination(`/tasks/${task.id}`, project, params.toString())}
          data-testid="terminal-open-task"
          title={task.title}
          className={LINK_CLASS}
        >
          Task
        </Link>
      )}
    </div>
  );
}

// Shown for a shared session link when no terminal is running that session.
function NoSessionTerminal({ liveSessionId }: { liveSessionId: string }) {
  const [params] = useSearchParams();
  const { data: sessions, isLoading, error: loadError, refetch } = useLiveSessions(false);
  const session = sessions?.find((s) => s.id === liveSessionId);

  if (isLoading) return <Skeleton className="h-24 w-full max-w-md" />;

  if (loadError) return <ErrorState message={loadError.message} onRetry={() => refetch()} />;

  return (
    <div data-testid="no-session-terminal" className="max-w-md space-y-3 text-center">
      <h2 className="font-headline text-sm text-on-surface">
        {session ? "No terminal is open for this session" : "Session not found"}
      </h2>
      {session && (
        <p className="truncate font-body text-sm text-on-surface-variant">
          {session.name ?? session.summary ?? session.id}
        </p>
      )}
      <div className="flex items-center justify-center gap-3">
        {session && <ResumeActions session={session} />}
        <Link
          to={workspaceDestination("/terminals", params.get("project") ?? "all", params.toString())}
          className={LINK_CLASS}
        >
          All terminals
        </Link>
      </div>
    </div>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex-1 min-h-0 flex items-center justify-center p-6">{children}</div>;
}

export default function Terminals() {
  const { terminalId } = useParams();
  const [params] = useSearchParams();
  const sessionParam = params.get("session");
  const navigate = useNavigate();
  const { terminals, info, isLoading, error, refetch, lastActiveId, connectionOf, create, remove } =
    useTerminals();
  const isDesktop = useBreakpoint("lg");
  const { data: ssh } = useSsh();
  const sidebar = usePanelWidth({
    storageKey: "orc_terminal_sidebar_width",
    initial: SIDEBAR_DEFAULT,
    min: SIDEBAR_MIN,
    max: SIDEBAR_MAX,
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsButtonRef = useRef<HTMLElement | null>(null);
  const [optionsTerminalId, setOptionsTerminalId] = useState<string | null>(null);
  const [launchHost, setLaunchHost] = useState<string | null | undefined>();
  const defaultLaunchHost = launchHost === undefined ? (ssh?.host ?? null) : launchHost;
  const project = useProjects().data?.find(
    (candidate) => candidate.id === params.get("project") && candidate.status !== "archived",
  );
  const projectHost = project?.host === "local" ? null : (project?.host ?? ssh?.host ?? null);
  const launchDraft = useTerminalLaunchDraft(
    defaultLaunchHost,
    menuOpen,
    project?.scope && projectHost === defaultLaunchHost ? project.scope : undefined,
  );
  const handleMenuOpenChange = useCallback((open: boolean) => {
    if (open) setLaunchHost(undefined);
    setMenuOpen(open);
  }, []);
  useEffect(() => {
    if (params.get("new") !== "1") return;
    setLaunchHost(params.has("terminalHost") ? params.get("terminalHost") || null : undefined);
    setMenuOpen(true);
    const next = new URLSearchParams(params);
    next.delete("new");
    next.delete("terminalHost");
    navigate({ search: next.toString() }, { replace: true });
  }, [params, navigate]);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [closing, setClosing] = useState<Terminal | null>(null);
  const [renaming, setRenaming] = useState<Terminal | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleCreate = useCallback(
    async (input: CreateTerminalInput): Promise<boolean> => {
      setCreating(true);
      setCreateError(null);
      try {
        const terminal = await create(input);
        setMenuOpen(false);
        navigate(
          workspaceDestination(
            `/terminals/${terminal.id}`,
            params.get("project") ?? "all",
            params.toString(),
          ),
        );
        return true;
      } catch (e) {
        setCreateError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setCreating(false);
      }
    },
    [create, navigate, params],
  );

  const closeTerminal = useCallback(
    async (terminal: Terminal) => {
      setActionError(null);
      setRemoving(true);
      try {
        await remove(terminal.id);
        setClosing(null);
        if (terminal.id === terminalId) {
          const next = terminals.find((t) => t.id !== terminal.id);
          navigate(
            workspaceDestination(
              next ? `/terminals/${next.id}` : "/terminals",
              params.get("project") ?? "all",
              params.toString(),
            ),
            {
              replace: true,
            },
          );
        }
      } catch (e) {
        setClosing(null);
        setActionError(e instanceof Error ? e.message : String(e));
      } finally {
        setRemoving(false);
      }
    },
    [remove, terminalId, terminals, navigate, params],
  );

  const requestClose = useCallback(
    (terminal: Terminal) => {
      if (terminal.status === "running") setClosing(terminal);
      else void closeTerminal(terminal);
    },
    [closeTerminal],
  );

  const canDuplicate = (terminal: Terminal): boolean =>
    !!info && (terminal.host ? ssh?.supported === true : info.launchers.includes(terminal.kind));
  const startDevServer = async (terminal: Terminal): Promise<void> => {
    if (!terminal.project_id || creating) return;
    setCreating(true);
    setActionError(null);
    try {
      const dev = await create({
        kind: "shell",
        ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
        ...(terminal.host ? { host: terminal.host } : {}),
        project_id: terminal.project_id,
        dev: true,
      });
      setOptionsOpen(false);
      navigate(
        workspaceDestination(
          `/terminals/${dev.id}`,
          params.get("project") ?? "all",
          params.toString(),
        ),
      );
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };
  const duplicateTerminal = async (terminal: Terminal): Promise<void> => {
    if (!canDuplicate(terminal) || creating) return;
    setCreating(true);
    setActionError(null);
    try {
      const duplicate = await create({
        kind: terminal.kind,
        host: terminal.host,
        ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
        name: `${terminal.name.slice(0, 113)} (copy)`,
      });
      const next = new URLSearchParams(params);
      next.delete("session");
      next.delete("file");
      next.set("view", "terminal");
      next.set("paneTerminal", duplicate.id);
      navigate({ pathname: `/terminals/${duplicate.id}`, search: next.toString() });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };

  if (error && !info) {
    return (
      <Centered>
        <div data-testid="terminal-load-error">
          <ErrorState message={error.message} onRetry={refetch} />
        </div>
      </Centered>
    );
  }

  if (isLoading || !info) {
    return (
      <Centered>
        <div
          role="status"
          data-testid="terminal-loading"
          aria-label="Loading terminals"
          className="w-full max-w-md"
        >
          <Skeleton className="h-40 w-full" />
          <span className="sr-only">Loading terminals…</span>
        </div>
      </Centered>
    );
  }

  if (!info.ready) {
    return (
      <Centered>
        <div className="max-w-md space-y-3 text-center">
          <h2 className="font-headline text-sm text-on-surface">Terminals are not available</h2>
          <p className="font-body text-sm text-on-surface-variant">
            {info.reason ?? "The API has not enabled terminals."}
          </p>
          <p className="font-body text-xs text-on-surface-variant">
            Terminals require Bun 1.4.2 or newer and can be turned off with{" "}
            <code className="text-primary">terminals.enabled: false</code>.
          </p>
        </div>
      </Centered>
    );
  }

  // /terminals?session=<id> is the shareable link for a session's terminal.
  if (!terminalId && sessionParam) {
    const match = runningTerminalForSession(terminals, sessionParam);
    if (match)
      return (
        <Navigate to={{ pathname: terminalPath(match.id), search: params.toString() }} replace />
      );
    return (
      <Centered>
        <NoSessionTerminal liveSessionId={sessionParam} />
      </Centered>
    );
  }

  if (!terminalId && terminals.length > 0) {
    const preferred = terminals.find((t) => t.id === lastActiveId) ?? terminals[0];
    return (
      <Navigate
        to={{ pathname: `/terminals/${preferred.id}`, search: params.toString() }}
        replace
      />
    );
  }

  const selected = terminalId ? terminals.find((t) => t.id === terminalId) : undefined;
  const mobileTerminalId = params.get("paneTerminal") ?? terminalId;
  const mobileTerminal = terminals.find((terminal) => terminal.id === mobileTerminalId);
  const optionsTerminal =
    terminals.find((terminal) => terminal.id === optionsTerminalId) ?? mobileTerminal ?? selected;
  const optionsButton = (terminal?: Terminal, label = false) => (
    <Button
      variant="ghost"
      size={label ? "sm" : "icon"}
      data-testid="terminal-options"
      aria-label="Terminal options"
      className={label ? "w-full justify-start" : "min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"}
      onClick={(event) => {
        optionsButtonRef.current =
          event.currentTarget
            .closest("[data-pane-menu]")
            ?.querySelector('[data-testid="pane-actions"]') ?? event.currentTarget;
        setOptionsTerminalId(terminal?.id ?? null);
        setOptionsOpen(true);
      }}
    >
      <MoreHorizontal size={16} />
      {label && "Terminal options"}
    </Button>
  );
  const worktreeManager = (
    <WorktreeManager launchers={info.launchers} host={info.host} onCreate={handleCreate} />
  );
  const newMenu = (
    <NewTerminalMenu
      draft={launchDraft}
      key={defaultLaunchHost ?? "local"}
      open={menuOpen}
      onOpenChange={handleMenuOpenChange}
      launchers={defaultLaunchHost === info.host ? info.launchers : []}
      host={defaultLaunchHost}
      pending={creating}
      error={createError}
      onCreate={handleCreate}
      compact={!isDesktop}
      iconOnly
    />
  );

  return (
    <div className="terminal-workspace-page flex h-full w-full min-h-0 bg-background">
      {isDesktop && (
        <aside
          data-testid="terminal-sidebar"
          style={{ width: sidebar.width }}
          className="relative shrink-0 flex flex-col min-h-0 border-r border-outline-variant bg-background"
        >
          <div className="flex shrink-0 items-center gap-1 px-3 py-1.5">
            <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-on-surface">
              Terminals
            </h2>
            {worktreeManager}
            {newMenu}
          </div>
          <TerminalList
            terminals={terminals}
            activeId={terminalId ?? null}
            onClose={requestClose}
            connectionOf={connectionOf}
            onRename={setRenaming}
            onDuplicate={(terminal) => void duplicateTerminal(terminal)}
            canDuplicate={canDuplicate}
            pending={creating}
          />
          {/* biome-ignore lint/a11y/useSemanticElements: a draggable splitter has no native element */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize terminal list"
            aria-valuenow={sidebar.width}
            aria-valuemin={SIDEBAR_MIN}
            aria-valuemax={SIDEBAR_MAX}
            tabIndex={0}
            data-testid="terminal-sidebar-resize"
            title="Drag to resize, double-click to reset"
            className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none hover:bg-surface-highest focus-visible:bg-focus"
            {...sidebar.handleProps}
          />
        </aside>
      )}
      <section className="flex-1 min-w-0 min-h-0 flex flex-col">
        {!isDesktop && !selected && (
          <div className="shrink-0 flex items-center gap-2 px-2 py-1 border-b border-surface-highest">
            <TerminalSelect
              aria-label="Terminal"
              value={mobileTerminal?.id ?? ""}
              onChange={(event) => {
                const next = new URLSearchParams(params);
                next.delete("file");
                next.delete("session");
                if (next.has("view")) next.set("paneTerminal", event.target.value);
                navigate({
                  pathname: `/terminals/${event.target.value}`,
                  search: next.toString(),
                });
              }}
              disabled={terminals.length === 0}
              className="flex-1 min-w-0 bg-background border border-control-border text-on-surface font-label text-base sm:text-sm min-h-11 px-2 py-2 rounded-md"
            >
              {terminals.length === 0 && <option value="">No terminals</option>}
              {terminals.length > 0 && !mobileTerminal && <option value="">Choose terminal</option>}
              {terminals.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </TerminalSelect>
            <div className="shrink-0">{newMenu}</div>
            {mobileTerminal && <ContinueInChat key={mobileTerminal.id} terminal={mobileTerminal} />}
            {optionsButton(mobileTerminal)}
          </div>
        )}

        {selected ? (
          <>
            {actionError && (
              <p role="alert" className="p-2 text-sm text-error wrap-break-word">
                {actionError}
              </p>
            )}
            <TerminalWorkspace
              selected={selected}
              terminals={terminals}
              renderTerminal={(id) => <TerminalViewport terminalId={id} />}
              renderActions={(_terminal, active) =>
                !isDesktop && active ? <div className="shrink-0">{newMenu}</div> : null
              }
              renderOptions={(terminal) => optionsButton(terminal, true)}
            />
          </>
        ) : (
          <Centered>
            <div className="text-center space-y-3">
              <p className="font-label text-xs text-on-surface-variant">
                {terminalId ? "Terminal not found" : "No terminals yet"}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  terminalId
                    ? navigate(
                        workspaceDestination(
                          "/terminals",
                          params.get("project") ?? "all",
                          params.toString(),
                        ),
                      )
                    : setMenuOpen(true)
                }
                className="font-label text-sm"
              >
                {terminalId ? "Back to terminals" : "Start a terminal"}
              </Button>
            </div>
          </Centered>
        )}
      </section>
      <Sheet open={optionsOpen} onOpenChange={setOptionsOpen}>
        <SheetContent
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            optionsButtonRef.current?.focus();
          }}
        >
          <SheetHeader>
            <SheetTitle>Terminal options</SheetTitle>
          </SheetHeader>
          <SheetBody className="space-y-4">
            {optionsTerminal && (
              <div className="space-y-2 text-sm">
                <p className="wrap-break-word font-medium">{optionsTerminal.name}</p>
                <p className="break-all text-on-surface-variant">{optionsTerminal.cwd}</p>
                <p>{terminalStatus(optionsTerminal, connectionOf(optionsTerminal.id))}</p>
                <ContinueInChat
                  key={optionsTerminal.id}
                  terminal={optionsTerminal}
                  showLabel
                  onContinued={() => {
                    optionsButtonRef.current = null;
                    setOptionsOpen(false);
                  }}
                />
                {optionsTerminal.live_session_id && (
                  <SessionLinks liveSessionId={optionsTerminal.live_session_id} />
                )}
                <TerminalCheckout key={optionsTerminal.id} terminal={optionsTerminal} />
                {optionsTerminal.preview_url && (
                  <a
                    data-testid="terminal-preview"
                    href={optionsTerminal.preview_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center text-sm text-primary underline"
                  >
                    Open preview: {optionsTerminal.preview_url}
                  </a>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    data-testid="terminal-rename"
                    onClick={() => {
                      setOptionsOpen(false);
                      setRenaming(optionsTerminal);
                    }}
                  >
                    Rename
                  </Button>
                  <Button
                    variant="outline"
                    data-testid="terminal-duplicate"
                    disabled={creating || !canDuplicate(optionsTerminal)}
                    onClick={() => {
                      setOptionsOpen(false);
                      void duplicateTerminal(optionsTerminal);
                    }}
                  >
                    Duplicate tab
                  </Button>
                  {optionsTerminal.project_id && !optionsTerminal.dev && (
                    <Button
                      variant="outline"
                      data-testid="terminal-start-dev"
                      disabled={creating}
                      onClick={() => void startDevServer(optionsTerminal)}
                    >
                      {creating ? "Starting…" : "Start dev server"}
                    </Button>
                  )}
                </div>
                <Button
                  variant="outline"
                  data-testid="terminal-close-selected"
                  onClick={() => {
                    setOptionsOpen(false);
                    requestClose(optionsTerminal);
                  }}
                  aria-label={`Close ${optionsTerminal.name}`}
                  className="text-error"
                >
                  Close terminal
                </Button>
              </div>
            )}
            <div className="border-t border-surface-highest pt-3">{worktreeManager}</div>
          </SheetBody>
        </SheetContent>
      </Sheet>
      {renaming && (
        <RenameTerminal key={renaming.id} terminal={renaming} onClose={() => setRenaming(null)} />
      )}
      <ConfirmDialog
        open={closing !== null}
        title="Close terminal"
        description={`"${closing?.name ?? ""}" is still running. Closing it kills the process.`}
        confirmLabel="Close"
        isPending={removing}
        onConfirm={() => closing && void closeTerminal(closing)}
        onCancel={() => setClosing(null)}
      />
    </div>
  );
}
