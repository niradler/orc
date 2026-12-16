import { pathLabel } from "@orcai/core/display-path";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Braces,
  Check,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  RefreshCw,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  lazy,
  type MouseEvent,
  type ReactElement,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "react-router-dom";
import { api, type GitStatus, getApiUrl, type Terminal } from "@/api/client";
import { CLIPBOARD_ERROR, copyText } from "@/lib/clipboard";
import { desktopBridge } from "@/lib/desktop-bridge";
import { closeFileTab, type FileTabs, openFileTab, pinFileTab } from "@/lib/file-tabs";
import { fileChangeState } from "@/lib/git-status";
import { INSPECTOR_PANE_ID } from "@/lib/session-home";
import "./FilePanel.css";

const FileEditor = lazy(() =>
  import("./FileEditor").then((module) => ({ default: module.FileEditor })),
);

type FileView = {
  selected: string | null;
  tabs: FileTabs;
  dirtyFiles: Set<string>;
  expanded: Set<string>;
  showIgnored: boolean;
};
const fileViews = new Map<string, FileView>();
const fileAction =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-on-surface-variant hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8 sm:min-w-8";

function fileIcon(name: string): typeof File {
  const extension = name.split(".").pop()?.toLowerCase();
  if (["ts", "tsx", "js", "jsx", "py", "sh", "css", "html", "rs", "go"].includes(extension ?? ""))
    return FileCode2;
  if (["json", "yml", "yaml", "toml", "xml"].includes(extension ?? "")) return Braces;
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "ico"].includes(extension ?? ""))
    return FileImage;
  if (["md", "txt", "log", "csv"].includes(extension ?? "")) return FileText;
  return File;
}

type DirectoryProps = {
  terminalId: string;
  path: string;
  selected: string | null;
  expanded: Set<string>;
  toggle: (path: string) => void;
  select: (path: string) => void;
  pin: (path: string) => void;
  changes: GitStatus["files"];
  showIgnored: boolean;
};

function Directory({
  terminalId,
  path,
  selected,
  expanded,
  toggle,
  select,
  pin,
  changes,
  showIgnored,
}: DirectoryProps): ReactElement {
  const files = useQuery({
    queryKey: ["checkout-files", terminalId, path, showIgnored],
    queryFn: () => api.git.files(terminalId, path, showIgnored),
  });
  return (
    <ul className={path ? "ml-3 border-l border-outline/20 pl-1" : ""}>
      {files.isPending && (
        <li className="px-3 py-2 text-xs text-on-surface-variant">Loading files…</li>
      )}
      {files.error && (
        <li role="alert" className="px-3 py-2 text-xs text-error">
          {files.error.message}
        </li>
      )}
      {files.data?.entries?.length === 0 && (
        <li className="px-3 py-2 text-xs text-on-surface-variant">Empty folder</li>
      )}
      {files.data?.entries?.map((entry) => {
        const open = expanded.has(entry.path);
        const changed = changes.find((file) => file.path === entry.path);
        const change = changed ? fileChangeState(changed) : null;
        let Icon = fileIcon(entry.name);
        if (entry.directory) Icon = open ? FolderOpen : Folder;
        return (
          <li key={entry.path}>
            <button
              type="button"
              data-testid="file-entry"
              data-path={entry.path}
              data-ignored={entry.ignored || undefined}
              aria-expanded={entry.directory ? open : undefined}
              aria-current={!entry.directory && selected === entry.path ? "true" : undefined}
              title={entry.path}
              onClick={() => (entry.directory ? toggle(entry.path) : select(entry.path))}
              onDoubleClick={() => {
                if (!entry.directory) pin(entry.path);
              }}
              className={`flex min-h-11 sm:min-h-8 w-full min-w-0 items-center gap-2 rounded px-2 text-left text-[13px] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus ${selected === entry.path ? "bg-surface-highest text-on-surface" : "hover:bg-surface"} ${entry.ignored ? "opacity-60" : ""}`}
            >
              <span className="flex w-3 shrink-0 items-center">
                {entry.directory && (
                  <ChevronRight
                    size={12}
                    className={`transition-transform ${open ? "rotate-90" : ""}`}
                  />
                )}
              </span>
              <Icon
                size={15}
                className={`shrink-0 ${entry.directory ? "text-on-surface-variant" : "text-on-surface-variant"}`}
              />
              <span className="truncate flex-1">{entry.name}</span>
              {change && (
                <span
                  data-testid="file-change-badge"
                  title={change.label}
                  className={`shrink-0 text-xs ${change.conflict ? "text-error" : "text-warning"}`}
                >
                  {change.conflict ? "U" : changed?.index === "?" ? "?" : change.label.slice(0, 1)}
                </span>
              )}
            </button>
            {entry.directory && open && (
              <Directory
                terminalId={terminalId}
                path={entry.path}
                selected={selected}
                expanded={expanded}
                toggle={toggle}
                select={select}
                pin={pin}
                changes={changes}
                showIgnored={showIgnored}
              />
            )}
          </li>
        );
      })}
      {files.data?.truncated && (
        <li className="px-3 py-2 text-xs text-on-surface-variant">
          Showing the first 500 entries.
        </li>
      )}
    </ul>
  );
}

export function FilePanel({
  terminal,
  active = true,
  paneId,
}: {
  terminal: Terminal;
  active?: boolean;
  paneId: string;
}): ReactElement {
  const viewKey = `${terminal.id}:${paneId}`;
  const reader = paneId === INSPECTOR_PANE_ID;
  const remembered = fileViews.get(viewKey);
  const [params, setParams] = useSearchParams();
  const requestedFile =
    active &&
    params.get("view") === "files" &&
    (params.get("paneTerminal") ?? terminal.id) === terminal.id
      ? params.get("file")
      : null;
  const requestedLine = requestedFile ? Number(params.get("line")) || undefined : undefined;
  const [selected, setSelected] = useState<string | null>(
    requestedFile ?? remembered?.selected ?? null,
  );
  const [tabs, setTabs] = useState<FileTabs>(() => {
    const kept = remembered?.tabs ?? { open: [], preview: null };
    return requestedFile ? openFileTab(kept, requestedFile) : kept;
  });
  const openFiles = tabs.open;
  const [dirtyFiles, setDirtyFiles] = useState<Set<string>>(remembered?.dirtyFiles ?? new Set());
  const [dirty, setDirty] = useState(false);
  const [rootOpen, setRootOpen] = useState(true);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [viewControlsTarget, setViewControlsTarget] = useState<HTMLSpanElement | null>(null);
  const [fileFeedback, setFileFeedback] = useState<{
    path: string;
    message: string;
    error?: boolean;
  }>();
  const [expanded, setExpanded] = useState(remembered?.expanded ?? new Set<string>());
  const [showIgnored, setShowIgnored] = useState(remembered?.showIgnored ?? false);
  useEffect(() => {
    if (!fileFeedback || fileFeedback.error) return;
    const timeout = window.setTimeout(() => setFileFeedback(undefined), 2500);
    return () => window.clearTimeout(timeout);
  }, [fileFeedback]);
  useEffect(() => {
    fileViews.delete(viewKey);
    fileViews.set(viewKey, { selected, tabs, dirtyFiles, expanded, showIgnored });
    while (fileViews.size > 64) {
      const oldest = fileViews.keys().next().value;
      if (oldest === undefined) break;
      fileViews.delete(oldest);
    }
  }, [viewKey, selected, tabs, dirtyFiles, expanded, showIgnored]);
  const followed = useRef<string | null | undefined>(undefined);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    if (!active) {
      followed.current = undefined;
      return;
    }
    if (followed.current === requestedFile) return;
    const first = followed.current === undefined;
    followed.current = requestedFile;
    if (first && requestedFile === null) return;
    if (selectedRef.current !== requestedFile) {
      setSelected(requestedFile);
      setDirty(false);
      setBrowserOpen(false);
    }
    if (requestedFile) {
      setTabs((current) => openFileTab(current, requestedFile));
      const segments = requestedFile.split("/");
      setExpanded(
        (current) =>
          new Set([
            ...current,
            ...segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/")),
          ]),
      );
    }
  }, [requestedFile, active]);
  const tabStrip = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const closeSelected = useRef<(() => void) | null>(null);
  // Ctrl/Cmd+W closes the active file while focus is in this panel. Browsers
  // reserve Ctrl+W for their own tab, so it works in the desktop app.
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (
        event.key.toLowerCase() !== "w" ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        !closeSelected.current
      )
        return;
      event.preventDefault();
      if (!event.repeat) closeSelected.current();
    };
    element.addEventListener("keydown", onKey);
    return () => element.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!selected) return;
    const tab = [
      ...(tabStrip.current?.querySelectorAll<HTMLElement>('[data-testid="file-tab"]') ?? []),
    ].find((element) => element.dataset.path === selected);
    tab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const queryClient = useQueryClient();
  const root = useQuery({
    queryKey: ["checkout-files", terminal.id, ""],
    queryFn: () => api.git.files(terminal.id, ""),
  });
  const preview = useQuery({
    queryKey: ["checkout-files", terminal.id, selected],
    queryFn: () => api.git.files(terminal.id, selected ?? ""),
    enabled: selected !== null,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  const rootPath = root.data?.root ?? terminal.cwd ?? "";
  const git = useQuery({
    queryKey: ["git", terminal.id, "status"],
    queryFn: () => api.git.status(terminal.id),
  });
  const rootName = pathLabel(rootPath) || "Files";
  const file = preview.data;
  const openInEditor = reader ? desktopBridge()?.preview?.externalFile : undefined;
  const localApi = ["127.0.0.1", "localhost", "[::1]"].includes(
    new URL(getApiUrl(), window.location.href).hostname,
  );
  const canOpenInEditor = !!openInEditor && (localApi || !!terminal.host);
  const filePath =
    file && file.entries === null ? `${file.root.replace(/[\\/]$/, "")}/${file.path}` : null;
  const feedback = fileFeedback?.path === filePath ? fileFeedback : undefined;
  async function copyFilePath(): Promise<void> {
    if (!filePath) return;
    const path = /^[a-z]:|^\\\\/i.test(filePath) ? filePath.replace(/\//g, "\\") : filePath;
    const copied = await copyText(path);
    setFileFeedback({
      path: filePath,
      message: copied ? "Path copied" : CLIPBOARD_ERROR,
      error: !copied,
    });
  }
  async function openFileInEditor(): Promise<void> {
    if (!filePath || !openInEditor || !canOpenInEditor) return;
    try {
      await openInEditor(filePath, terminal.host);
    } catch (cause) {
      setFileFeedback({
        path: filePath,
        message: cause instanceof Error ? cause.message : "Could not open file in VS Code",
        error: true,
      });
    }
  }
  function selectFile(path: string | null): void {
    if (path === selected) {
      setBrowserOpen(false);
      return;
    }
    if (
      dirty &&
      !window.confirm("Leave this file with unsaved changes? Your draft will be kept in this page.")
    )
      return;
    setDirty(false);
    if (path) setTabs((current) => openFileTab(current, path));
    setSelected(path);
    setBrowserOpen(false);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("view", "files");
      next.set("paneTerminal", terminal.id);
      if (reader) next.delete("editorMode");
      next.delete("line");
      if (path === null) next.delete("file");
      else next.set("file", path);
      return next;
    });
  }
  function closeFile(path: string): void {
    const unsaved = selected === path ? dirty : dirtyFiles.has(path);
    if (
      unsaved &&
      !window.confirm("Close this file with unsaved changes? Your draft will be kept in this page.")
    )
      return;
    const index = openFiles.indexOf(path);
    const remaining = openFiles.filter((item) => item !== path);
    setTabs((current) => closeFileTab(current, path));
    if (selected !== path) return;
    setDirty(false);
    const nextFile = remaining[Math.max(0, index - 1)] ?? null;
    setSelected(nextFile);
    setBrowserOpen(false);
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (reader) next.delete("editorMode");
      next.delete("line");
      if (nextFile) next.set("file", nextFile);
      else next.delete("file");
      return next;
    });
  }
  function pinFile(path: string): void {
    setTabs((current) => openFileTab(current, path, true));
  }
  // Middle-click closes a tab, as in VS Code; preventing the middle mousedown
  // keeps the browser from starting autoscroll.
  function middleClickClose(path: string) {
    return {
      onMouseDown: (event: MouseEvent) => {
        if (event.button === 1) event.preventDefault();
      },
      onAuxClick: (event: MouseEvent) => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeFile(path);
      },
    };
  }
  closeSelected.current = selected === null ? null : () => closeFile(selected);
  function navigateTree(event: KeyboardEvent<HTMLElement>): void {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const buttons = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-path]"),
    ];
    const index = buttons.indexOf(event.target);
    const path = event.target.dataset.path ?? "";
    const open = event.target.getAttribute("aria-expanded");
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = buttons[index + 1];
    else if (event.key === "ArrowUp") next = buttons[index - 1];
    else if (event.key === "Home") next = buttons[0];
    else if (event.key === "End") next = buttons[buttons.length - 1];
    else if (event.key === "ArrowRight") {
      if (open === "false") event.target.click();
      else if (open === "true") next = buttons[index + 1];
    } else if (event.key === "ArrowLeft") {
      if (open === "true") event.target.click();
      else
        next = buttons.find(
          (button) => button.dataset.path === path.split("/").slice(0, -1).join("/"),
        );
    } else return;
    event.preventDefault();
    next?.focus();
  }
  return (
    <div
      data-testid="file-panel"
      ref={panel}
      data-reader={reader}
      className="file-panel flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden text-sm"
    >
      {(!reader || selected === null || browserOpen) && (
        <header className="flex shrink-0 items-center gap-2 border-b border-surface-highest px-3 py-2">
          <span className="min-w-0 flex-1 text-xs font-medium text-on-surface-variant">
            Explorer
          </span>
          {selected !== null && (
            <button
              type="button"
              data-testid="files-browser-toggle"
              aria-expanded={browserOpen}
              onClick={() => setBrowserOpen(!browserOpen)}
              className={`min-h-11 rounded-md px-2 text-sm text-primary hover:bg-surface ${reader ? "sm:min-h-8" : "md:hidden"}`}
            >
              {browserOpen ? "Show document" : "Browse files"}
            </button>
          )}
          <button
            type="button"
            data-testid="files-show-ignored"
            aria-pressed={showIgnored}
            aria-label="Show ignored files"
            title={
              showIgnored
                ? "Hide ignored files"
                : "Show ignored files (.gitignore, node_modules, caches)"
            }
            onClick={() => setShowIgnored((shown) => !shown)}
            className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 inline-flex items-center justify-center rounded-md p-1 text-on-surface-variant hover:bg-surface hover:text-primary aria-pressed:text-primary"
          >
            {showIgnored ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button
            type="button"
            data-testid="files-collapse"
            aria-label="Collapse all folders"
            title="Collapse all folders"
            disabled={expanded.size === 0}
            onClick={() => setExpanded(new Set())}
            className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 inline-flex items-center justify-center rounded-md p-1 text-on-surface-variant hover:bg-surface hover:text-primary disabled:opacity-30 disabled:hover:bg-transparent"
          >
            <ChevronsDownUp size={14} />
          </button>
          <button
            type="button"
            data-testid="files-refresh"
            aria-label="Refresh files"
            title="Refresh files"
            onClick={() =>
              void queryClient.invalidateQueries({
                queryKey: ["checkout-files", terminal.id],
              })
            }
            className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 inline-flex items-center justify-center rounded-md p-1 text-on-surface-variant hover:bg-surface hover:text-primary"
          >
            <RefreshCw size={14} className={root.isFetching ? "animate-spin" : ""} />
          </button>
        </header>
      )}
      {openFiles.length > (reader && selected !== null ? 1 : 0) && (
        <nav
          ref={tabStrip}
          data-testid="file-tabs"
          aria-label="Open files"
          className="flex shrink-0 min-w-0 overflow-x-auto border-b border-outline-variant bg-background"
        >
          {openFiles.map((path) => (
            <div
              key={path}
              className={`flex shrink-0 items-center border-r border-outline-variant ${path === selected ? "bg-surface" : ""}`}
            >
              <button
                type="button"
                data-testid="file-tab"
                data-path={path}
                aria-current={path === selected ? "page" : undefined}
                title={path}
                data-preview={tabs.preview === path || undefined}
                onClick={() => selectFile(path)}
                onDoubleClick={() => pinFile(path)}
                {...middleClickClose(path)}
                className={`flex items-center gap-2 max-w-56 min-h-11 sm:min-h-9 pl-3 pr-1 text-xs ${path === selected ? "text-on-surface" : "text-on-surface-variant"}`}
              >
                <File size={13} className="shrink-0" />
                <span className={`truncate ${tabs.preview === path ? "italic" : ""}`}>
                  {path.split("/").pop()}
                </span>
                {tabs.preview === path && <span className="sr-only">(preview)</span>}
                {dirtyFiles.has(path) && (
                  <span data-testid="file-tab-dirty" title="Unsaved changes">
                    <span aria-hidden="true">●</span>
                    <span className="sr-only">(unsaved changes)</span>
                  </span>
                )}
              </button>
              <button
                type="button"
                data-testid="file-tab-close"
                aria-label={`Close ${path}`}
                title={`Close ${path}`}
                onClick={() => closeFile(path)}
                {...middleClickClose(path)}
                className="flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-8 items-center justify-center text-on-surface-variant hover:text-on-surface"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </nav>
      )}
      <div
        className="file-panel-body"
        data-preview={selected !== null}
        data-browser-open={browserOpen}
      >
        <nav
          aria-label="Project files"
          data-testid="files-tree"
          onKeyDown={navigateTree}
          className="file-panel-tree overflow-auto p-2"
        >
          <button
            type="button"
            data-testid="files-root"
            data-path=""
            title={rootPath}
            aria-expanded={rootOpen}
            onClick={() => setRootOpen((open) => !open)}
            className="mb-1 flex min-h-11 sm:min-h-8 w-full min-w-0 items-center gap-2 rounded px-2 text-left text-[13px] font-medium hover:bg-surface focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus"
          >
            <ChevronRight
              size={12}
              className={`shrink-0 transition-transform ${rootOpen ? "rotate-90" : ""}`}
            />
            <FolderOpen size={16} className="shrink-0 text-primary" />
            <span className="truncate">{rootName}</span>
          </button>
          {rootOpen && (
            <div className="ml-3 border-l border-outline/20 pl-1">
              <Directory
                terminalId={terminal.id}
                path=""
                selected={selected}
                expanded={expanded}
                select={selectFile}
                pin={pinFile}
                showIgnored={showIgnored}
                toggle={(path) =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  })
                }
                changes={git.data?.files ?? []}
              />
            </div>
          )}
        </nav>
        {selected !== null && (
          <section
            aria-label="File preview"
            className="file-panel-preview flex flex-col"
            onKeyDown={(event) => {
              if (!reader || !filePath || !event.altKey || !event.shiftKey || event.repeat) return;
              if (event.code === "KeyC") {
                event.preventDefault();
                void copyFilePath();
              }
            }}
          >
            <header
              data-testid="file-preview-header"
              className="flex shrink-0 items-center gap-1 border-b border-outline-variant bg-background px-2 py-1"
            >
              {reader && (
                <button
                  type="button"
                  data-testid="file-preview-browse"
                  aria-label={browserOpen ? "Hide files" : "Browse files"}
                  title={browserOpen ? "Hide files" : "Browse files"}
                  aria-expanded={browserOpen}
                  className={fileAction}
                  onClick={() => setBrowserOpen((open) => !open)}
                >
                  <FolderTree size={16} />
                </button>
              )}
              <File size={14} className="shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <p title={selected} className="truncate text-sm font-medium">
                  {selected.split("/").pop()}
                  {dirty && (
                    <span className="ml-2 text-primary" title="Unsaved changes">
                      ●
                    </span>
                  )}
                </p>
                {(!reader || selected.includes("/")) && (
                  <p title={selected} className="truncate text-xs text-on-surface-variant">
                    {reader ? selected.slice(0, selected.lastIndexOf("/")) : selected}
                  </p>
                )}
              </div>
              {reader && <span ref={setViewControlsTarget} className="contents" />}
              {reader && filePath && (
                <button
                  type="button"
                  data-testid="file-copy-path"
                  aria-label="Copy file path"
                  aria-keyshortcuts="Alt+Shift+C"
                  title="Copy file path (Alt+Shift+C)"
                  className={fileAction}
                  onClick={() => void copyFilePath()}
                >
                  {feedback && !feedback.error ? <Check size={16} /> : <Copy size={16} />}
                </button>
              )}
              {reader && filePath && canOpenInEditor && (
                <button
                  type="button"
                  data-testid="file-open-in-editor"
                  aria-label="Open in VS Code"
                  title="Open in VS Code"
                  className={fileAction}
                  onClick={() => void openFileInEditor()}
                >
                  <ExternalLink size={16} />
                </button>
              )}
              <button
                type="button"
                data-testid="file-preview-close"
                aria-label="Close file preview"
                onClick={() => (reader ? closeFile(selected) : selectFile(null))}
                className={fileAction}
              >
                <X size={14} />
              </button>
            </header>
            {feedback?.error ? (
              <p role="alert" className="px-3 py-1 text-xs text-error">
                {feedback.message}
              </p>
            ) : (
              <span role="status" className="sr-only">
                {feedback?.message}
              </span>
            )}
            {preview.isPending && (
              <p className="p-3 text-xs text-on-surface-variant">Loading preview…</p>
            )}
            {preview.error && (
              <p role="alert" className="p-3 text-xs text-error">
                {preview.error.message}
              </p>
            )}
            {preview.data?.binary && (
              <p className="p-3 text-xs text-on-surface-variant">
                Binary file; text preview unavailable.
              </p>
            )}
            {preview.data?.content != null && (
              <Suspense
                fallback={<p className="p-3 text-xs text-on-surface-variant">Loading editor…</p>}
              >
                <FileEditor
                  key={`${terminal.id}:${selected}`}
                  terminalId={terminal.id}
                  path={selected}
                  line={selected === requestedFile ? requestedLine : undefined}
                  content={preview.data.content}
                  readOnly={preview.data.truncated}
                  reader={reader}
                  viewControlsTarget={viewControlsTarget}
                  onDirty={(changed) => {
                    setDirty(changed);
                    if (changed) setTabs((current) => pinFileTab(current, selected));
                    setDirtyFiles((current) => {
                      if (current.has(selected) === changed) return current;
                      const next = new Set(current);
                      if (changed) next.add(selected);
                      else next.delete(selected);
                      return next;
                    });
                  }}
                />
              </Suspense>
            )}
            {preview.data?.truncated && (
              <p className="px-3 py-1 text-xs text-on-surface-variant">
                Preview limited to 200 KB.
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
