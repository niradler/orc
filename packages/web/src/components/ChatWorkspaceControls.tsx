import type { ChatThread } from "@orcai/core/chat";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  Globe,
  Server,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import {
  ComposerAnchor,
  chipHeading,
  chipOption,
  composerChip,
  composerMenu,
  focusChipOption,
  onChipListKeyDown,
} from "@/components/ComposerChip";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useChat } from "@/hooks/useChat";
import { useProjects } from "@/hooks/useProjects";
import { useSsh } from "@/hooks/useSsh";
import {
  branchChipLabel,
  branchName,
  currentWorktree,
  folderChipLabel,
  pathName,
} from "@/lib/composer-chips";
import { folderHistory, rememberFolder, useFolderHistory } from "@/lib/folder-history";
import { isRemoteHost, orcServerAddress, THIS_SERVER } from "@/lib/host-labels";
import { cn } from "@/lib/utils";

export function ChatWorkspaceControls() {
  const {
    workspace,
    setWorkspace,
    thread,
    streaming,
    activeKey,
    workspacePickerOpen: browse,
    setWorkspacePickerOpen: setBrowse,
    openWorkspacePicker,
    workspacePickerSession,
    projectId,
  } = useChat();
  const { data: ssh } = useSsh();
  const projects = useProjects();
  const project = projects.data?.find(
    (candidate) => candidate.id === projectId && candidate.status !== "archived",
  );
  const projectHost = project?.host === "local" ? null : (project?.host ?? ssh?.host ?? null);
  const projectFolder = projectHost === (ssh?.host ?? null) ? project?.scope : undefined;
  const [folderOpen, setFolderOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchScreen, setBranchScreen] = useState<"run" | "base">("run");
  const [branchFilter, setBranchFilter] = useState("");
  const [error, setError] = useState("");
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const host = workspace?.host === undefined ? (ssh?.host ?? null) : workspace.host;
  const remote = isRemoteHost(host);
  const remoteHosts = useQuery({
    queryKey: ["remote-hosts"],
    queryFn: () => api.remoteHosts.list(),
    enabled: !thread,
    staleTime: 60_000,
    retry: false,
  });
  const remoteTargets = useQueries({
    queries: (remoteHosts.data?.hosts ?? []).map((item) => ({
      queryKey: ["remote-host-targets", item.id],
      queryFn: () => api.remoteHosts.targets(item.id),
      staleTime: 60_000,
      retry: false,
    })),
  });
  const remoteChoices = (remoteHosts.data?.hosts ?? []).flatMap((item, index) => [
    { value: `orc:${item.id}`, label: item.label, detail: "Remote ORC" },
    ...(remoteTargets[index]?.data?.hosts ?? []).map((alias) => ({
      value: `orc:${item.id}/${alias}`,
      label: `${item.label} › ${alias}`,
      detail: "SSH host of the remote ORC",
    })),
  ]);
  const history = useFolderHistory(host);
  const cwd = workspace?.cwd ?? history.last;
  const defaultFolder = useQuery({
    queryKey: ["chat-default-folder", host],
    queryFn: () => api.terminals.browse(undefined, host),
    enabled: !!ssh && !cwd && !thread && !remote,
    staleTime: 60_000,
    retry: false,
  });
  const displayPath = cwd || defaultFolder.data?.path || "~";
  const gitPath = cwd || defaultFolder.data?.path || "";
  const git = useQuery({
    queryKey: ["chat-workspace-git", host, gitPath],
    queryFn: () => api.git.worktrees(gitPath, host),
    enabled: !!ssh && !!gitPath && !thread && !remote,
    staleTime: 30_000,
    retry: false,
  });
  const branches = useQuery({
    queryKey: ["chat-workspace-branches", host, gitPath],
    queryFn: () => api.git.branches(gitPath, host),
    enabled: !!ssh && !!gitPath && !thread && !remote && branchOpen,
    staleTime: 30_000,
    retry: false,
  });
  const copied = copiedPath === displayPath;
  const worktree = workspace?.worktree ?? false;
  const disabled = streaming || !ssh;
  const folderTrigger = useRef<HTMLButtonElement>(null);
  const folderList = useRef<HTMLDivElement>(null);
  const branchList = useRef<HTMLDivElement>(null);
  const baseBack = useRef<HTMLButtonElement>(null);
  const baseOptions = useRef<HTMLDivElement>(null);
  const previousBranchScreen = useRef<"run" | "base">("run");
  const previousConversation = useRef(activeKey);
  useEffect(() => {
    if (previousConversation.current === activeKey) return;
    previousConversation.current = activeKey;
    setFolderOpen(false);
    setBranchOpen(false);
    setBranchScreen("run");
    setBranchFilter("");
    setBrowse(false);
    setPathDraft(null);
    setError("");
  }, [activeKey, setBrowse]);
  useEffect(() => {
    if (!branchOpen) {
      previousBranchScreen.current = "run";
      return;
    }
    if (previousBranchScreen.current === branchScreen) return;
    previousBranchScreen.current = branchScreen;
    if (branchList.current?.contains(document.activeElement)) return;
    if (branchScreen === "base") baseBack.current?.focus();
    else focusChipOption(branchList.current);
  }, [branchOpen, branchScreen]);
  useEffect(() => {
    // No host: a new chat follows the server-wide execution host until the user pins one.
    if (ssh && !workspace && !thread && !streaming && !(projectId && projects.isPending))
      setWorkspace({ cwd: projectFolder || folderHistory(ssh.host).last, worktree: false });
  }, [
    ssh,
    workspace,
    thread,
    streaming,
    setWorkspace,
    projectId,
    projects.isPending,
    projectFolder,
  ]);
  // A running conversation keeps its execution folder; show where it runs and
  // the checkout's branch instead of the new-chat pickers.
  if (thread) return <SessionWorkspace thread={thread} />;

  const hosts = [null, ...new Set([...(ssh?.hosts ?? []), ...(ssh?.host ? [ssh.host] : [])])];
  // A locked or unsupported server refuses another execution host, so do not offer one.
  const hostChoices = ssh?.locked || ssh?.supported === false ? [] : hosts;
  const serverAddress = orcServerAddress();
  const listing = git.data;
  const folderName = cwd ? folderChipLabel(cwd, listing) : pathName(displayPath) || "Home";
  const hostLabel = remoteChoices.find((choice) => choice.value === host)?.label ?? host;
  const folderLabel = host ? `${hostLabel} · ${folderName}` : folderName;
  const location = `${hostLabel ?? THIS_SERVER}: ${displayPath}`;
  const branch = branchName(currentWorktree(listing, gitPath));
  const showBranch = worktree || !!listing?.root || git.isError;
  const base = worktree ? (workspace?.base ?? null) : null;
  const currentBranch = branch ?? branches.data?.current ?? null;
  const defaultBase = branches.data?.default_branch ?? null;
  const customBase = base && base !== currentBranch && base !== defaultBase ? base : null;
  const runFrom = (next: { worktree: boolean; base?: string | null }) => {
    setWorkspace({
      host: workspace?.host,
      cwd,
      worktree: next.worktree,
      ...(next.worktree && next.base ? { base: next.base } : {}),
    });
    setBranchOpen(false);
    setBranchScreen("run");
    setBranchFilter("");
  };
  const closeBranch = (open: boolean) => {
    setBranchOpen(open);
    if (open) return;
    setBranchScreen("run");
    setBranchFilter("");
  };
  const filterText = branchFilter.trim().toLowerCase();
  const branchGroups = [
    { label: "Local", refs: branches.data?.local ?? [] },
    { label: "Remote", refs: branches.data?.remote ?? [] },
  ].map((group) => ({
    ...group,
    refs: filterText
      ? group.refs.filter((ref) => ref.toLowerCase().includes(filterText))
      : group.refs,
  }));

  const choose = (path: string) => {
    setWorkspace({ host: workspace?.host, cwd: path, worktree: worktree && !!path.trim() });
    rememberFolder(host, path);
    setPathDraft(null);
    setError("");
  };
  // Folders are browsed in the shared in-app picker: a native dialog opened by the
  // server can stay behind the dashboard, and it cannot show another host's folders.
  const pick = () => {
    setError("");
    setFolderOpen(false);
    openWorkspacePicker(cwd);
  };
  const applyDraft = () => {
    choose((pathDraft ?? cwd).trim());
    setFolderOpen(false);
  };

  return (
    <fieldset
      data-testid="chat-workspace"
      aria-label="Workspace"
      className="chat-workspace-controls m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
    >
      <Popover open={folderOpen} onOpenChange={setFolderOpen}>
        <ComposerAnchor />
        <PopoverTrigger asChild>
          <button
            type="button"
            ref={folderTrigger}
            data-testid="chat-workspace-folder"
            aria-label={`Workspace folder ${folderLabel}, ${location}`}
            title={location}
            disabled={disabled}
            className={cn(composerChip, "max-w-56")}
          >
            {host ? (
              <Server size={14} aria-hidden="true" className="shrink-0" />
            ) : (
              <Folder size={14} aria-hidden="true" className="shrink-0" />
            )}
            <span
              data-chip-label
              data-testid="chat-workspace-folder-name"
              className="min-w-0 truncate"
            >
              {folderLabel}
            </span>
            <ChevronDown
              data-chip-label
              size={12}
              aria-hidden="true"
              className="shrink-0 opacity-60"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          data-testid="chat-workspace-folder-picker"
          aria-label="Workspace folder"
          {...composerMenu}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusChipOption(folderList.current, false);
          }}
          onKeyDown={onChipListKeyDown}
        >
          <div ref={folderList} className="space-y-1">
            <div className="flex min-w-0 items-start gap-1 px-2 pt-1">
              <button
                type="button"
                aria-label={`Edit folder path: ${displayPath}`}
                title="Edit folder path"
                onClick={() => setPathDraft(pathDraft === null ? cwd : null)}
                aria-expanded={pathDraft !== null}
                data-testid="chat-workspace-full-path"
                className="min-w-0 flex-1 self-center text-left break-all font-mono text-xs text-on-surface-variant"
              >
                {displayPath} <ChevronDown size={12} aria-hidden className="inline" />
              </button>
              <button
                type="button"
                data-chip-option
                data-testid="chat-workspace-copy-path"
                aria-label={copied ? "Folder path copied" : "Copy folder path"}
                title={copied ? "Folder path copied" : "Copy folder path"}
                disabled={!cwd && !defaultFolder.data?.path}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(displayPath);
                    setCopiedPath(displayPath);
                  } catch {
                    setError(
                      "Could not copy the folder path. Select and copy the full path above.",
                    );
                  }
                }}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40 max-sm:size-11 pointer-coarse:size-11"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
            {pathDraft !== null && (
              <form
                className="flex min-w-0 gap-1 border-t border-border px-1 pt-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  applyDraft();
                }}
              >
                <Input
                  data-testid="chat-workspace-cwd"
                  aria-label="Folder path"
                  placeholder="Folder path"
                  maxLength={4096}
                  autoFocus
                  value={pathDraft}
                  disabled={disabled}
                  onChange={(event) => setPathDraft(event.target.value)}
                  className="min-w-0 font-mono text-xs"
                />
                <button
                  type="submit"
                  data-testid="chat-workspace-apply"
                  disabled={disabled}
                  className="inline-flex min-h-8 shrink-0 items-center rounded-md px-2 text-sm hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40 max-sm:min-h-11 pointer-coarse:min-h-11"
                >
                  Apply
                </button>
              </form>
            )}
            {hostChoices.length + remoteChoices.length > 1 && (
              <details key={host ?? "local"}>
                <summary
                  className={cn(chipOption, "cursor-pointer list-none")}
                  data-testid="chat-workspace-host"
                >
                  <Server size={14} aria-hidden />
                  Host
                  <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
                    {hostLabel ?? THIS_SERVER}
                  </span>
                  <ChevronDown size={14} aria-hidden />
                </summary>
                <div
                  role="menu"
                  aria-label="Workspace host"
                  className="max-h-[min(16rem,45dvh)] overflow-y-auto"
                >
                  {hostChoices.length > 0 && <p className={chipHeading}>This server</p>}
                  {hostChoices.map((alias) => (
                    <button
                      type="button"
                      key={alias ?? "local"}
                      role="menuitemradio"
                      data-chip-option
                      data-testid="chat-workspace-host-option"
                      aria-checked={host === alias}
                      disabled={disabled}
                      className={chipOption}
                      onClick={() => {
                        const nextCwd = folderHistory(alias).last;
                        setWorkspace({
                          host: alias,
                          cwd: nextCwd,
                          worktree: worktree && !!nextCwd.trim(),
                        });
                        setPathDraft(null);
                        setError("");
                      }}
                    >
                      {alias ? (
                        <Server size={14} aria-hidden="true" />
                      ) : (
                        <Folder size={14} aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{alias ?? THIS_SERVER}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {alias ? "SSH host" : (serverAddress ?? "This machine")}
                        </span>
                      </span>
                      {host === alias && <Check size={14} aria-hidden="true" />}
                    </button>
                  ))}
                  {remoteChoices.length > 0 && <p className={chipHeading}>Remote ORC servers</p>}
                  {remoteChoices.map((choice) => (
                    <button
                      type="button"
                      key={choice.value}
                      role="menuitemradio"
                      data-chip-option
                      data-testid="chat-workspace-host-option"
                      aria-checked={host === choice.value}
                      disabled={disabled}
                      className={chipOption}
                      onClick={() => {
                        setWorkspace({ host: choice.value, cwd: "", worktree: false });
                        setPathDraft(null);
                        setError("");
                      }}
                    >
                      <Globe size={14} aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{choice.label}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {choice.detail}
                        </span>
                      </span>
                      {host === choice.value && <Check size={14} aria-hidden="true" />}
                    </button>
                  ))}
                </div>
              </details>
            )}
            <div>
              <p className={chipHeading}>Recent folders</p>
              <div data-testid="recent-folders" className="max-h-48 overflow-y-auto">
                {history.recent.map((path) => (
                  <button
                    type="button"
                    key={path}
                    data-chip-option
                    data-testid="chat-workspace-recent-option"
                    aria-current={path === cwd ? "true" : undefined}
                    aria-label={`${pathName(path)}, ${path}`}
                    title={path}
                    disabled={disabled}
                    className={chipOption}
                    onClick={() => {
                      choose(path);
                      setFolderOpen(false);
                    }}
                  >
                    <Folder size={14} aria-hidden="true" className="shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{pathName(path)}</span>
                      <span
                        dir="rtl"
                        className="block truncate text-left text-xs text-muted-foreground"
                      >
                        <bdi dir="ltr">{path}</bdi>
                      </span>
                    </span>
                    {path === cwd && <Check size={14} aria-hidden="true" />}
                  </button>
                ))}
                {!history.recent.length && (
                  <p className="px-2 py-2 text-sm text-muted-foreground">No recent folders</p>
                )}
              </div>
            </div>
            <button
              type="button"
              data-chip-option
              data-testid="chat-workspace-browse"
              disabled={disabled}
              className={chipOption}
              onClick={() => {
                pick();
              }}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span className="flex-1">Browse folders…</span>
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {showBranch && (
        <Popover open={branchOpen} onOpenChange={closeBranch}>
          <ComposerAnchor />
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="chat-workspace-branch"
              data-worktree={worktree ? "true" : "false"}
              aria-label={`Branch: ${branchChipLabel({ branch, base, worktree })}`}
              title={branchChipLabel({ branch, base, worktree })}
              disabled={disabled}
              className={cn(composerChip, "max-w-56")}
            >
              {worktree ? (
                <GitBranchPlus size={14} aria-hidden="true" className="shrink-0" />
              ) : (
                <GitBranch size={14} aria-hidden="true" className="shrink-0" />
              )}
              <span data-chip-label className="min-w-0 truncate">
                {branchChipLabel({ branch, base, worktree })}
              </span>
              <ChevronDown
                data-chip-label
                size={12}
                aria-hidden="true"
                className="shrink-0 opacity-60"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            data-testid="chat-workspace-branch-picker"
            aria-label="Branch"
            {...composerMenu}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              focusChipOption(branchList.current);
            }}
          >
            <div ref={branchList}>
              {branchScreen === "run" ? (
                <div role="menu" aria-label="Where the session runs" onKeyDown={onChipListKeyDown}>
                  <p className={chipHeading}>Run in</p>
                  <button
                    type="button"
                    role="menuitemradio"
                    data-chip-option
                    data-testid="chat-workspace-checkout"
                    aria-checked={!worktree}
                    disabled={disabled}
                    className={chipOption}
                    onClick={() => runFrom({ worktree: false })}
                  >
                    <GitBranch size={14} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        Current checkout{branch ? ` · ${branch}` : ""}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        Work in the folder as it is
                      </span>
                    </span>
                    {!worktree && <Check size={14} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    data-chip-option
                    data-testid="chat-workspace-worktree"
                    aria-checked={worktree && (!base || base === currentBranch)}
                    disabled={disabled || !cwd.trim()}
                    className={chipOption}
                    onClick={() => runFrom({ worktree: true })}
                  >
                    <GitBranchPlus size={14} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        {currentBranch
                          ? `New worktree from ${currentBranch}`
                          : "New worktree from the current branch"}
                      </span>
                    </span>
                    {worktree && (!base || base === currentBranch) && (
                      <Check size={14} aria-hidden="true" />
                    )}
                  </button>
                  {defaultBase && defaultBase !== currentBranch && (
                    <button
                      type="button"
                      role="menuitemradio"
                      data-chip-option
                      data-testid="chat-workspace-default-worktree"
                      aria-checked={worktree && base === defaultBase}
                      disabled={disabled || !cwd.trim()}
                      className={chipOption}
                      onClick={() => runFrom({ worktree: true, base: defaultBase })}
                    >
                      <GitBranchPlus size={14} aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">New worktree from {defaultBase}</span>
                      </span>
                      {worktree && base === defaultBase && <Check size={14} aria-hidden="true" />}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitemradio"
                    data-chip-option
                    data-testid="chat-workspace-base"
                    aria-checked={!!customBase}
                    disabled={disabled || !cwd.trim()}
                    className={chipOption}
                    onClick={() => {
                      setBranchScreen("base");
                      setBranchFilter("");
                    }}
                  >
                    <GitBranch size={14} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        {customBase
                          ? `New worktree from ${customBase}`
                          : "New worktree from another branch"}
                      </span>
                      {!customBase && (
                        <span className="block text-xs text-muted-foreground">
                          Pick a local or remote branch
                        </span>
                      )}
                    </span>
                    {customBase ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={14} aria-hidden="true" className="opacity-60" />
                    )}
                  </button>
                  {git.isError && (
                    <p className="px-2 pt-1 text-xs text-muted-foreground">
                      Git details are unavailable for this folder.
                    </p>
                  )}
                </div>
              ) : (
                <fieldset aria-label="Base branch" className="m-0 min-w-0 border-0 p-0">
                  <div className="flex min-w-0 items-center gap-1">
                    <button
                      type="button"
                      ref={baseBack}
                      data-testid="chat-workspace-base-back"
                      aria-label="Back to run options"
                      onClick={() => {
                        setBranchScreen("run");
                        setBranchFilter("");
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                        event.preventDefault();
                        focusChipOption(baseOptions.current, false);
                      }}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus max-sm:size-11 pointer-coarse:size-11"
                    >
                      <ChevronLeft size={14} aria-hidden="true" />
                    </button>
                    <p className={`${chipHeading} flex-1 py-0`}>Base branch</p>
                  </div>
                  <Input
                    data-testid="chat-workspace-base-filter"
                    aria-label="Filter branches"
                    placeholder="Filter branches"
                    maxLength={255}
                    value={branchFilter}
                    disabled={disabled}
                    onChange={(event) => setBranchFilter(event.target.value)}
                    className="mb-1 min-w-0 text-xs"
                  />
                  <div
                    ref={baseOptions}
                    role="menu"
                    aria-label="Branches"
                    onKeyDown={onChipListKeyDown}
                    className="max-h-[min(16rem,45vh)] space-y-0.5 overflow-y-auto"
                  >
                    {branchGroups.map((group) =>
                      group.refs.length ? (
                        <div key={group.label}>
                          <p className={chipHeading}>{group.label}</p>
                          {group.refs.map((ref) => (
                            <button
                              type="button"
                              key={`${group.label}-${ref}`}
                              role="menuitemradio"
                              data-chip-option
                              data-testid="chat-workspace-base-option"
                              aria-checked={worktree && base === ref}
                              disabled={disabled}
                              className={chipOption}
                              onClick={() => runFrom({ worktree: true, base: ref })}
                            >
                              <GitBranch size={14} aria-hidden="true" className="shrink-0" />
                              <span className="min-w-0 flex-1 truncate">{ref}</span>
                              {worktree && base === ref && <Check size={14} aria-hidden="true" />}
                            </button>
                          ))}
                        </div>
                      ) : null,
                    )}
                    {!branchGroups.some((group) => group.refs.length) && (
                      <p className="px-2 py-2 text-sm text-muted-foreground">
                        {branches.isPending
                          ? "Loading branches…"
                          : branches.isError
                            ? "Branches are unavailable for this folder."
                            : "No branches match."}
                      </p>
                    )}
                  </div>
                </fieldset>
              )}
            </div>
          </PopoverContent>
        </Popover>
      )}
      {error && (
        <div className="basis-full px-2 text-xs">
          <p role="alert" data-testid="chat-workspace-error" className="text-error wrap-break-word">
            {error}
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => openWorkspacePicker(cwd)}
            className="min-h-11 text-on-surface underline"
          >
            Browse folders here
          </button>
        </div>
      )}
      <FolderPickerDialog
        session={workspacePickerSession}
        open={browse}
        onOpenChange={setBrowse}
        host={host}
        hostLabel={host ? (hostLabel ?? undefined) : undefined}
        initial={cwd}
        onPick={choose}
        returnFocusRef={folderTrigger}
      />
    </fieldset>
  );
}

/** Workspace identity of an open conversation: where it runs and the branch of
 *  that checkout. A running session keeps its folder, so there is nothing to
 *  pick here; the chips only show and copy it. */
export function SessionWorkspace({
  thread,
  projectName,
  menu,
}: {
  menu?: boolean;
  thread: ChatThread;
  projectName?: string;
}) {
  const { data: ssh } = useSsh();
  const host = thread.host;
  const cwd = thread.cwd;
  const [folderOpen, setFolderOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const git = useQuery({
    queryKey: ["chat-workspace-git", host, cwd],
    queryFn: () => api.git.worktrees(cwd, host),
    enabled: !!ssh && !!cwd,
    staleTime: 30_000,
    retry: false,
  });
  const listing = git.data;
  const folderName = folderChipLabel(cwd, listing);
  const folderLabel = host ? `${host} · ${folderName}` : folderName;
  const location = `${host ?? THIS_SERVER}: ${cwd}`;
  const branch = branchName(currentWorktree(listing, cwd));
  const showBranch = !!listing?.root;
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(cwd);
      setCopied(true);
    } catch {
      /* The full path stays visible for manual copying. */
    }
  };
  const pathDetails = (
    <div className="flex min-w-0 items-start gap-1 px-2 pt-1">
      <span
        data-testid="chat-workspace-full-path"
        className="min-w-0 flex-1 self-center break-all font-mono text-xs text-on-surface-variant"
      >
        {cwd}
      </span>
      <button
        type="button"
        data-testid="chat-workspace-copy-path"
        aria-label={copied ? "Folder path copied" : "Copy folder path"}
        title={copied ? "Folder path copied" : "Copy folder path"}
        onClick={() => void copyPath()}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus max-sm:size-11 pointer-coarse:size-11"
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
  if (projectName)
    return (
      <Popover
        open={folderOpen}
        onOpenChange={(open) => {
          setFolderOpen(open);
          if (!open) setCopied(false);
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="chat-header-workspace"
            aria-label={`Session folder ${projectName}, ${location}`}
            title={location}
            className={
              menu
                ? chipOption
                : "inline-flex min-w-0 items-center justify-center gap-1 rounded px-1 py-0.5 hover:bg-surface-high focus-visible:outline-2 focus-visible:outline-focus"
            }
          >
            {menu && (host ? <Server size={14} aria-hidden /> : <Folder size={14} aria-hidden />)}
            <span
              data-testid={!menu ? "session-project-breadcrumb" : "chat-workspace-folder-name"}
              className="truncate"
            >
              {menu ? "Workspace" : projectName}
            </span>
            <ChevronDown
              size={12}
              className={cn("shrink-0 opacity-60", menu && "ml-auto")}
              aria-hidden
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          data-testid="chat-workspace-folder-picker"
          aria-label="Session folder"
          side="bottom"
          align="start"
          className="w-80 max-w-[calc(100vw-2rem)] p-1.5"
        >
          <p className={chipHeading}>
            {projectName} · {host ?? THIS_SERVER}
          </p>
          {pathDetails}
          {showBranch && (
            <p
              data-testid="chat-workspace-branch-name"
              className="flex items-center gap-2 px-2 py-1 text-xs break-all"
            >
              <GitBranch size={14} className="shrink-0" />
              {branch ?? "Branch not reported for this folder."}
            </p>
          )}
        </PopoverContent>
      </Popover>
    );
  return (
    <fieldset
      data-testid="chat-workspace"
      data-session="true"
      aria-label="Session workspace"
      className="chat-workspace-controls m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
    >
      <Popover
        open={folderOpen}
        onOpenChange={(open) => {
          setFolderOpen(open);
          if (!open) setCopied(false);
        }}
      >
        <ComposerAnchor />
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="chat-workspace-folder"
            aria-label={`Session folder ${folderLabel}, ${location}`}
            title={location}
            className={cn(composerChip, "max-w-56")}
          >
            {host ? (
              <Server size={14} aria-hidden="true" className="shrink-0" />
            ) : (
              <Folder size={14} aria-hidden="true" className="shrink-0" />
            )}
            <span
              data-chip-label
              data-testid="chat-workspace-folder-name"
              className="min-w-0 truncate"
            >
              {folderLabel}
            </span>
            <ChevronDown
              data-chip-label
              size={12}
              aria-hidden="true"
              className="shrink-0 opacity-60"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          data-testid="chat-workspace-folder-picker"
          aria-label="Session folder"
          {...composerMenu}
        >
          {pathDetails}
        </PopoverContent>
      </Popover>
      {showBranch && (
        <Popover open={branchOpen} onOpenChange={setBranchOpen}>
          <ComposerAnchor />
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="chat-workspace-branch"
              data-worktree="false"
              aria-label={`Session branch: ${branch ?? "unavailable"}`}
              title={branch ?? "Branch unavailable"}
              className={cn(composerChip, "max-w-56")}
            >
              <GitBranch size={14} aria-hidden="true" className="shrink-0" />
              <span data-chip-label className="min-w-0 truncate">
                {branch ?? "No branch"}
              </span>
              <ChevronDown
                data-chip-label
                size={12}
                aria-hidden="true"
                className="shrink-0 opacity-60"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            data-testid="chat-workspace-branch-picker"
            aria-label="Session branch"
            {...composerMenu}
          >
            <p className={chipHeading}>Working branch</p>
            <p
              data-testid="chat-workspace-branch-name"
              className="px-2 py-1 font-mono text-xs break-all"
            >
              {branch ?? "Branch not reported for this folder."}
            </p>
          </PopoverContent>
        </Popover>
      )}
    </fieldset>
  );
}
