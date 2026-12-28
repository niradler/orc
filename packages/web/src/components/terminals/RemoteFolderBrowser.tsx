import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderPlus,
  LoaderCircle,
  Pencil,
  RotateCw,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import {
  type FolderPickerSession,
  folderQuery,
  useFolderPickerSession,
} from "@/hooks/useFolderPickerSession";
import { folderBreadcrumbs, joinFolderPath } from "@/lib/folder-picker-paths";
import { cn } from "@/lib/utils";

interface RemoteFolderBrowserProps {
  initial: string;
  host: string | null;
  onPick: (path: string) => void;
  onClose: () => void;
  session?: FolderPickerSession;
}
const iconButton =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40 sm:size-8 [@media(pointer:coarse)]:size-11";

const ROW_HEIGHT = 44;
const OVERSCAN = 6;
const PAGE_SIZE = 1000;

function showCurrentFolder(nav: HTMLElement | null) {
  if (!nav) return;
  const observer = new ResizeObserver(() => {
    nav.scrollLeft = nav.scrollWidth;
  });
  observer.observe(nav);
  return () => observer.disconnect();
}

export function RemoteFolderBrowser(props: RemoteFolderBrowserProps) {
  return <FolderBrowserSession key={JSON.stringify(props.host)} {...props} />;
}

function FolderBrowserSession({
  initial,
  host,
  onPick,
  onClose,
  session,
}: RemoteFolderBrowserProps) {
  const local = useFolderPickerSession(initial);
  const { state, setState } = session ?? local;
  const { request, history, lastGood, selected, editingAddress, address, filter, offset } = state;
  const setSelected = (selected: string | null) =>
    setState((previous) => ({ ...previous, selected }));
  const setAddress = (address: string) => setState((previous) => ({ ...previous, address }));
  const setEditingAddress = (editingAddress: boolean) =>
    setState((previous) => ({ ...previous, editingAddress }));
  const listRef = useRef<HTMLUListElement>(null);
  const [firstRow, setFirstRow] = useState(0);
  const scrollToStart = () => {
    if (listRef.current) listRef.current.scrollTop = 0;
    setFirstRow(0);
  };
  const setRequest = (request: { path: string; historyIndex?: number }) => {
    scrollToStart();
    setState((previous) => ({ ...previous, request, filter: "", offset: 0 }));
  };
  const changeFilter = (filter: string, offset = 0) => {
    scrollToStart();
    setState((previous) => ({ ...previous, filter, offset, selected: null }));
  };
  const queryClient = useQueryClient();
  const base = useQuery(folderQuery(host, request.path));
  const count = base.data?.total ?? base.data?.directories.length ?? 0;
  const paged = count > PAGE_SIZE;
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const createFolder = useMutation({
    mutationFn: ({ parent, name }: { parent: string; name: string }) =>
      api.terminals.createFolder(host, parent, name),
    onSuccess: async (created, { name, parent }) => {
      setNewFolder(null);
      setState((previous) => {
        if (previous.lastGood?.path !== parent || previous.request !== request) return previous;
        const next = { ...previous, offset: 0, filter: "" };
        // A new folder can be outside the first page or hidden from listings.
        if (count >= PAGE_SIZE || name.startsWith("."))
          return {
            ...next,
            request: { path: created.path },
            address: created.path,
            selected: null,
            editingAddress: false,
          };
        return { ...next, selected: name };
      });
      await queryClient.invalidateQueries({ queryKey: ["terminals", "browse", host] });
    },
  });
  const submitNewFolder = () => {
    const name = newFolder?.trim();
    if (!name || !listing || createFolder.isPending) return;
    createFolder.mutate({ parent: listing.path, name });
  };
  const cancelNewFolder = () => {
    setNewFolder(null);
    createFolder.reset();
  };
  const addressRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editingAddress) {
      addressRef.current?.focus();
      addressRef.current?.select();
    }
  }, [editingAddress]);
  const search = paged ? filter.trim() : "";
  const [debounced, setDebounced] = useState(search);
  useEffect(() => {
    if (!search) {
      setDebounced("");
      return;
    }
    const timer = setTimeout(() => setDebounced(search), 200);
    return () => clearTimeout(timer);
  }, [search]);
  const waiting = !!search && search !== debounced;
  const needsPage = paged && (!!search || offset > 0);
  const page = useQuery({
    ...folderQuery(host, request.path, search, offset),
    enabled: needsPage && !waiting && !base.isError,
  });
  const { data, error, isFetching, refetch } = needsPage && !base.isError ? page : base;
  const busy = waiting || isFetching || base.isFetching;
  useEffect(() => {
    if (!data || error || busy) return;
    if (offset > 0 && (!paged || !data.directories.length)) {
      setFirstRow(0);
      if (listRef.current) listRef.current.scrollTop = 0;
      setState((previous) => ({ ...previous, offset: 0, selected: null }));
      return;
    }
    setState((previous) => {
      let history = previous.history;
      if (request.historyIndex !== undefined)
        history = { paths: history.paths, index: request.historyIndex };
      else if (history.paths[history.index] !== data.path) {
        const paths = [...history.paths.slice(0, history.index + 1), data.path];
        history = { paths, index: paths.length - 1 };
      }
      return {
        ...previous,
        lastGood: data,
        address:
          previous.editingAddress && previous.lastGood?.path === data.path
            ? previous.address
            : data.path,
        selected:
          previous.selected && data.directories.includes(previous.selected)
            ? previous.selected
            : null,
        history,
      };
    });
  }, [data, error, busy, request, setState, offset, paged]);
  const listing = data && !error ? data : lastGood;
  const blocked = busy || !!error || !data || createFolder.isPending;
  const names = useMemo(() => {
    const names = listing?.directories ?? [];
    const needle = filter.trim().toLowerCase();
    return !paged && needle ? names.filter((name) => name.toLowerCase().includes(needle)) : names;
  }, [listing, filter, paged]);
  const total = paged ? (listing?.total ?? names.length) : names.length;
  const start = Math.max(0, Math.min(firstRow, names.length - 1) - OVERSCAN);
  const end = Math.min(names.length, firstRow + 10 + OVERSCAN);
  const selectedPath = listing
    ? selected
      ? joinFolderPath(listing.path, selected)
      : listing.path
    : "";
  const navigate = (path: string, historyIndex?: number) => {
    cancelNewFolder();
    setSelected(null);
    setAddress(path);
    setEditingAddress(false);
    setRequest({ path, historyIndex });
  };
  const go = () => {
    cancelNewFolder();
    setSelected(null);
    setRequest({ path: address.trim() });
  };
  const crumbs = folderBreadcrumbs(listing?.path ?? request.path);
  return (
    <div data-testid="remote-folder-browser" className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border p-2">
        <ActionHelp label="Back">
          <button
            type="button"
            data-testid="remote-folder-back"
            aria-label="Back"
            className={iconButton}
            disabled={isFetching || history.index <= 0}
            onClick={() => navigate(history.paths[history.index - 1], history.index - 1)}
          >
            <ArrowLeft size={16} />
          </button>
        </ActionHelp>
        <ActionHelp label="Forward">
          <button
            type="button"
            data-testid="remote-folder-forward"
            aria-label="Forward"
            className={iconButton}
            disabled={isFetching || history.index >= history.paths.length - 1}
            onClick={() => navigate(history.paths[history.index + 1], history.index + 1)}
          >
            <ArrowRight size={16} />
          </button>
        </ActionHelp>
        <ActionHelp label="Parent folder">
          <button
            type="button"
            data-testid="remote-folder-up"
            aria-label="Parent folder"
            className={iconButton}
            disabled={isFetching || !listing?.parent}
            onClick={() => listing?.parent && navigate(listing.parent)}
          >
            <ArrowUp size={16} />
          </button>
        </ActionHelp>
        <ActionHelp label="Refresh folders">
          <button
            type="button"
            data-testid="remote-folder-refresh"
            aria-label="Refresh folders"
            className={iconButton}
            disabled={blocked || newFolder !== null}
            onClick={() => {
              scrollToStart();
              if (offset) changeFilter(filter);
              void queryClient.invalidateQueries({
                queryKey: ["terminals", "browse", host, request.path],
              });
            }}
          >
            <RotateCw size={16} />
          </button>
        </ActionHelp>
        <ActionHelp label="New folder">
          <button
            type="button"
            data-testid="remote-folder-new"
            aria-label="New folder"
            className={iconButton}
            disabled={blocked || newFolder !== null}
            onClick={() => {
              createFolder.reset();
              scrollToStart();
              setNewFolder("");
            }}
          >
            <FolderPlus size={16} />
          </button>
        </ActionHelp>
        <div className="flex min-w-0 flex-1 basis-full items-center rounded-md border border-control-border bg-surface sm:ml-1 sm:basis-auto">
          {editingAddress ? (
            <>
              <input
                ref={addressRef}
                name="folder-address"
                data-testid="remote-folder-address"
                aria-label="Folder address"
                value={address}
                maxLength={4096}
                disabled={isFetching}
                onChange={(event) => setAddress(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    go();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setEditingAddress(false);
                    setAddress(listing?.path ?? request.path);
                  }
                }}
                className="min-h-11 w-full min-w-0 bg-transparent px-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus sm:min-h-8 sm:text-sm"
              />
              <ActionHelp label="Open folder path">
                <button
                  type="button"
                  data-testid="remote-folder-address-go"
                  aria-label="Open folder path"
                  disabled={isFetching}
                  onClick={go}
                  className={iconButton}
                >
                  <ArrowRight size={16} />
                </button>
              </ActionHelp>
            </>
          ) : (
            <>
              <nav
                key={listing?.path}
                ref={showCurrentFolder}
                aria-label="Folder path"
                className="flex min-w-0 flex-1 overflow-x-auto px-1"
              >
                {crumbs.map((crumb, index) => (
                  <div key={crumb.path} className="flex shrink-0 items-center">
                    {index > 0 && <ChevronRight size={12} className="text-muted-foreground" />}
                    <button
                      type="button"
                      data-testid="remote-folder-crumb"
                      title={crumb.path}
                      disabled={isFetching}
                      className="min-h-11 min-w-11 max-w-40 truncate rounded px-1.5 text-xs hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8 sm:min-w-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                      onClick={() => navigate(crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  </div>
                ))}
              </nav>
              <ActionHelp label="Enter folder path">
                <button
                  type="button"
                  data-testid="remote-folder-edit-address"
                  aria-label="Enter folder path"
                  className={iconButton}
                  onClick={() => {
                    setAddress(listing?.path ?? request.path);
                    setEditingAddress(true);
                  }}
                >
                  <Pencil size={14} />
                </button>
              </ActionHelp>
            </>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 text-xs text-muted-foreground">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <Search size={14} className="shrink-0" />
          <input
            type="search"
            name="folder-filter"
            aria-label="Filter folders"
            placeholder="Filter folders"
            data-testid="remote-folder-filter"
            className="min-h-11 min-w-0 flex-1 rounded bg-transparent text-base text-on-surface outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus sm:min-h-9 sm:text-sm"
            value={filter}
            maxLength={255}
            disabled={!base.data || base.isError || newFolder !== null}
            onChange={(event) => changeFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filter) {
                event.preventDefault();
                event.stopPropagation();
                changeFilter("");
              }
              if (event.key === "ArrowDown" && !blocked) {
                event.preventDefault();
                listRef.current?.querySelector("button")?.focus();
              }
            }}
          />
        </label>
        {(total > PAGE_SIZE || offset > 0) && (
          <button
            type="button"
            className={iconButton}
            aria-label="Previous folders"
            data-testid="remote-folder-previous"
            disabled={blocked || !offset}
            onClick={() => changeFilter(filter, offset - PAGE_SIZE)}
          >
            <ChevronLeft size={16} />
          </button>
        )}
        <span aria-live="polite" className="shrink-0 tabular-nums">
          {!busy &&
            !error &&
            data &&
            (total > PAGE_SIZE || offset > 0
              ? `${offset + 1}–${offset + names.length} of ${total}`
              : `${total} ${total === 1 ? "folder" : "folders"}`)}
        </span>
        {(total > PAGE_SIZE || offset > 0) && (
          <button
            type="button"
            className={iconButton}
            aria-label="Next folders"
            data-testid="remote-folder-next"
            disabled={blocked || offset + names.length >= total}
            onClick={() => changeFilter(filter, offset + PAGE_SIZE)}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>
      {busy && (
        <p
          role="status"
          data-testid="remote-folder-loading"
          className="flex shrink-0 items-center gap-2 px-4 py-2 text-xs text-muted-foreground"
        >
          <LoaderCircle size={14} className="animate-spin" />
          Loading folders…
        </p>
      )}
      {error && (
        <div
          data-testid="remote-folder-error"
          className="shrink-0 border-b border-border px-4 py-2 text-sm"
        >
          <p role="alert" className="text-error wrap-break-word">
            {error instanceof Error ? error.message : "Could not load folders."}
          </p>
          <button
            type="button"
            data-testid="remote-folder-retry"
            onClick={() => void refetch()}
            className="inline-flex min-h-11 items-center gap-2 text-xs hover:underline focus-visible:outline-2 focus-visible:outline-focus"
          >
            <RotateCw size={14} />
            Retry
          </button>
        </div>
      )}
      <ul
        ref={listRef}
        data-testid="remote-folder-list"
        aria-label="Folders"
        aria-busy={busy}
        onScroll={(event) => setFirstRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
        className="min-h-32 max-h-[min(40dvh,24rem)] flex-1 overflow-y-auto p-2"
      >
        {newFolder !== null && listing && (
          <li className="flex min-w-0 flex-col gap-1 rounded-md px-2 py-1">
            <div className="flex min-w-0 items-center gap-2">
              <FolderPlus size={18} className="shrink-0 text-warning" />
              <input
                // biome-ignore lint/a11y/noAutofocus: the row exists only to type the new name
                autoFocus
                name="new-folder-name"
                data-testid="remote-folder-new-name"
                aria-label="New folder name"
                placeholder="New folder name"
                value={newFolder}
                maxLength={255}
                disabled={createFolder.isPending}
                onChange={(event) => {
                  createFolder.reset();
                  setNewFolder(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    submitNewFolder();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelNewFolder();
                  }
                }}
                className="min-h-11 min-w-0 flex-1 rounded border border-control-border bg-surface px-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-focus sm:min-h-8 sm:text-sm"
              />
              <button
                type="button"
                data-testid="remote-folder-new-create"
                disabled={!newFolder.trim() || createFolder.isPending}
                onClick={submitNewFolder}
                className="min-h-11 shrink-0 rounded-md bg-primary px-3 text-sm text-primary-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40 sm:min-h-8"
              >
                {createFolder.isPending ? "Creating…" : "Create"}
              </button>
              <button
                type="button"
                data-testid="remote-folder-new-cancel"
                onClick={cancelNewFolder}
                className="min-h-11 shrink-0 rounded-md px-2 text-sm text-muted-foreground hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8"
              >
                Cancel
              </button>
            </div>
            {createFolder.error && (
              <p role="alert" data-testid="remote-folder-new-error" className="text-xs text-error">
                {createFolder.error instanceof Error
                  ? createFolder.error.message
                  : "Could not create the folder."}
              </p>
            )}
          </li>
        )}
        {start > 0 && <li aria-hidden="true" style={{ height: start * ROW_HEIGHT }} />}
        {listing &&
          names.slice(start, end).map((name, index) => (
            <li
              key={name}
              aria-posinset={offset + start + index + 1}
              aria-setsize={total}
              style={{ height: ROW_HEIGHT }}
              className={cn("flex min-w-0 rounded-md", selected === name && "bg-surface-highest")}
            >
              <button
                type="button"
                data-testid="remote-folder-entry"
                aria-pressed={selected === name}
                disabled={blocked}
                title={name}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-surface focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
                onClick={() => setSelected(name)}
                onDoubleClick={() => !blocked && navigate(joinFolderPath(listing.path, name))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    navigate(joinFolderPath(listing.path, name));
                  }
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    const step = event.key === "ArrowDown" ? 1 : -1;
                    const entries = listRef.current?.querySelectorAll<HTMLButtonElement>(
                      '[data-testid="remote-folder-entry"]',
                    );
                    entries?.[Math.max(0, Math.min(entries.length - 1, index + step))]?.focus();
                  }
                }}
              >
                <Folder size={18} className="shrink-0 text-warning" />
                <span data-testid={`remote-folder-name-${name}`} className="truncate">
                  {name}
                </span>
              </button>
              <ActionHelp label={`Open folder ${name}`}>
                <button
                  type="button"
                  data-testid="remote-folder-open"
                  aria-label={`Open folder ${name}`}
                  disabled={blocked}
                  className={cn(iconButton, "mr-0.5 self-center")}
                  onClick={() => navigate(joinFolderPath(listing.path, name))}
                >
                  <ChevronRight size={16} />
                </button>
              </ActionHelp>
            </li>
          ))}
        {end < names.length && (
          <li aria-hidden="true" style={{ height: (names.length - end) * ROW_HEIGHT }} />
        )}
        {listing && !names.length && !blocked && (
          <li className="px-2 py-8 text-center text-sm text-muted-foreground">
            {filter.trim() ? "No matching folders" : "No subfolders"}
          </li>
        )}
      </ul>
      <div className="shrink-0 space-y-2 border-t border-border bg-surface px-4 py-3">
        <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">Folder</span>
          <input
            data-testid="remote-folder-selection"
            aria-label="Selected folder"
            readOnly
            value={selectedPath}
            title={selectedPath}
            className="min-h-11 min-w-0 flex-1 rounded border border-control-border bg-background px-2 text-sm text-on-surface focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8"
          />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            data-testid="remote-folder-cancel"
            onClick={onClose}
            className="min-h-11 rounded-md px-3 text-sm text-muted-foreground hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="remote-folder-pick"
            disabled={blocked || !selectedPath || (!!selected && !names.includes(selected))}
            onClick={() => !blocked && selectedPath && onPick(selectedPath)}
            className="min-h-11 rounded-md bg-primary px-3 text-sm text-primary-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
          >
            Select folder
          </button>
        </div>
      </div>
    </div>
  );
}
