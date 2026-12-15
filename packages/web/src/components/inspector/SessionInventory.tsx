import type { SessionArtifacts } from "@orcai/sdk/types";
import {
  ArrowLeft,
  ArrowUpRight,
  ChartNoAxesCombined,
  CircleDot,
  ClipboardList,
  GitPullRequest,
  ImageIcon,
  Link2,
  Maximize2,
  NotebookPen,
  Pin,
  Reply,
  Workflow,
} from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChatUiBlock } from "@/components/chat-ui/ChatUiBlock";
import { ImagePreviews } from "@/components/chat-ui/ImagePreviews";
import { Markdown } from "@/components/Markdown";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CHAT_THREAD_PARAM } from "@/hooks/useChat";
import { preference, savePreference } from "@/hooks/useInventoryPins";
import { patchSessionHome } from "@/lib/session-home";
import { groups, type InventoryItem } from "@/lib/session-inventory";
import { InspectorPorts } from "./InspectorPorts";

const icons = {
  "Pinned messages": Pin,
  Visuals: ChartNoAxesCombined,
  Scratchpads: NotebookPen,
  Images: ImageIcon,
  Links: Link2,
  "Pull requests": GitPullRequest,
  Issues: CircleDot,
  Tasks: ClipboardList,
  Flows: Workflow,
};
const action =
  "inline-flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-highest hover:text-foreground max-md:size-11 pointer-coarse:size-11";
const modeKey = "orc:inventory:mode";
const OriginContext = createContext<(key: string) => ReactNode>(() => null);
export function InventoryOrigin({ identity }: { identity: string }) {
  const origin = useContext(OriginContext);
  return origin(identity);
}

function displayTime(time: number) {
  return new Date(time).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
function day(time?: number) {
  if (!time) return "";
  const date = new Date(time);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? "Yesterday" : date.toLocaleDateString();
}

function Preview({ item }: { item: InventoryItem }) {
  if (item.diagram) return <Markdown>{`\`\`\`mermaid\n${item.diagram}\n\`\`\``}</Markdown>;
  if (item.padId || item.source) {
    const source = item.padId
      ? JSON.stringify({
          root: "pad",
          elements: { pad: { type: "Scratchpad", props: { id: item.padId } } },
        })
      : item.source;
    return source ? <ChatUiBlock complete source={source} /> : null;
  }
  return <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{item.text}</p>;
}

function InventoryMore({
  onLoad,
  disabled,
  manual,
  children,
}: {
  onLoad: () => void;
  disabled?: boolean;
  manual?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = ref.current;
    if (!button || disabled || manual) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          observer.disconnect();
          onLoad();
        }
      },
      { rootMargin: "80px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [disabled, manual, onLoad]);
  return (
    <button
      type="button"
      data-testid="inventory-more"
      ref={ref}
      disabled={disabled}
      className="min-h-11 px-2 text-xs"
      onClick={onLoad}
    >
      {children}
    </button>
  );
}

export function SessionInventory({
  sessionId,
  branchRow,
  branchUrl,
  items,
  data,
  threadId,
  children,
  older,
}: {
  items: InventoryItem[];
  data?: SessionArtifacts;
  threadId?: string;
  sessionId: string;
  branchRow: ReactNode;
  branchUrl?: string;
  children: (
    more: (kind: InventoryItem["kind"]) => ReactNode[],
    row: (item: InventoryItem) => ReactNode,
  ) => ReactNode;
  older?: { loading: boolean; failed: boolean; load: () => void };
}) {
  const [mode, setMode] = useState(() =>
    preference(modeKey) === "grouped" ? "grouped" : "recents",
  );
  const grouped = mode === "grouped";
  const branch = items.find(
    (item) => branchUrl && item.href?.toLowerCase() === branchUrl.toLowerCase(),
  );
  useEffect(() => {
    if (grouped && older && !older.loading && !older.failed) older.load();
  }, [grouped, older]);
  const [limit, setLimit] = useState(15);
  const [selection, select] = useState<string>();
  const [fullscreen, expand] = useState(false);
  const [, setParams] = useSearchParams();
  const selected = items.find((item) => item.key === selection);
  function jump(id: string) {
    if (!threadId) return;
    setParams((current) => {
      const next = patchSessionHome(current, {
        terminalId: null,
        liveId: null,
        viewId: null,
        inspector: window.matchMedia("(max-width: 767px)").matches ? null : "overview",
      });
      next.set(CHAT_THREAD_PARAM, threadId);
      next.set("message", id);
      next.set("messageThread", threadId);
      return next;
    });
  }
  function origin(item?: InventoryItem) {
    if (!item) return null;
    const last = item.refs[item.refs.length - 1];
    if (!last) return null;
    return (
      <button
        type="button"
        className={action}
        data-testid="inventory-jump"
        aria-label={`Jump to ${item.title} in chat`}
        title="Jump to chat"
        onClick={() => jump(last.id)}
      >
        <Reply size={16} />
      </button>
    );
  }
  function row(item: InventoryItem) {
    const Icon = icons[item.kind];
    const external = item.href?.startsWith("https:") || item.href?.startsWith("http:");
    const title = (
      <>
        <span className="block truncate font-medium text-[13px]">{item.title}</span>
        <span className="flex items-center gap-1 truncate text-xs text-muted-foreground">
          {external && <ArrowUpRight size={12} />}
          <span className="truncate">{item.subtitle || item.kind}</span>
          {item.time ? <span className="shrink-0"> · {displayTime(item.time)}</span> : null}
        </span>
      </>
    );
    const style = "block min-w-0 flex-1 rounded px-1 py-1 text-left hover:bg-surface-high";
    return (
      <li key={item.key} data-testid="inventory-item" className="relative min-w-0 py-1 pl-6">
        <Icon size={16} className="absolute left-[-8px] top-3 bg-surface text-muted-foreground" />
        <div className="flex min-w-0 items-center gap-0.5">
          {!grouped && item === branch ? (
            <div className="min-w-0 flex-1">{branchRow}</div>
          ) : item.gallery ? (
            <div className={style}>
              {title}
              <ImagePreviews compact sessionId={threadId} {...item.gallery} />
            </div>
          ) : item.diagram || item.source || item.padId || item.text ? (
            <button
              type="button"
              className={style}
              onClick={() => select(item.key)}
              data-testid="inventory-open"
            >
              {title}
              {item.trend && (
                <svg
                  aria-hidden="true"
                  viewBox="0 0 160 30"
                  className="mt-1 h-8 w-full text-primary"
                  preserveAspectRatio="none"
                >
                  <polyline
                    points={item.trend}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
              )}
            </button>
          ) : external ? (
            <a href={item.href} className={style} target="_blank" rel="noreferrer">
              {title}
            </a>
          ) : (
            <Link className={style} to={item.href ?? "/"}>
              {title}
            </Link>
          )}
          {origin(item)}
        </div>
        {item.refs.length > 1 && (
          <details className="px-1 text-xs text-muted-foreground">
            <summary className="cursor-pointer py-1 max-md:py-3">
              {item.refs.length} references
            </summary>
            {item.refs
              .slice()
              .reverse()
              .map((ref) => (
                <button
                  type="button"
                  key={ref.id}
                  className="block min-h-8 w-full text-left hover:text-foreground max-md:min-h-11"
                  onClick={() => jump(ref.id)}
                >
                  {day(ref.time)} · {displayTime(ref.time)}
                </button>
              ))}
          </details>
        )}
      </li>
    );
  }
  if (selected)
    return (
      <div className="min-w-0" data-testid="inventory-detail">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={action}
            aria-label="Back to inventory"
            data-testid="inventory-back"
            onClick={() => select(undefined)}
          >
            <ArrowLeft size={16} />
          </button>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{selected.title}</span>
          {selected.refs.length > 0 && (
            <button
              type="button"
              className={action}
              aria-label="Jump to chat"
              data-testid="inventory-jump"
              onClick={() => jump(selected.refs[selected.refs.length - 1].id)}
            >
              <Reply size={16} />
            </button>
          )}
          <button
            type="button"
            className={action}
            aria-label="View fullscreen"
            data-testid="inventory-fullscreen"
            onClick={() => expand(true)}
          >
            <Maximize2 size={16} />
          </button>
        </div>
        {fullscreen ? (
          <Dialog open onOpenChange={expand}>
            <DialogContent
              data-testid="inventory-dialog"
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                document.getElementById("inventory-fullscreen-title")?.focus();
              }}
              className="flex h-[100dvh] max-h-[100dvh] w-screen max-w-none flex-col overflow-auto rounded-none sm:max-w-none"
            >
              <DialogTitle id="inventory-fullscreen-title" className="outline-none" tabIndex={-1}>
                {selected.title}
              </DialogTitle>
              <Preview item={selected} />
            </DialogContent>
          </Dialog>
        ) : (
          <Preview item={selected} />
        )}
      </div>
    );
  const associated = new Map<string, InventoryItem>();
  if (grouped)
    for (const item of items) {
      if (!item.refs.length) continue;
      associated.set(item.key, item);
      if (item.href) associated.set(item.href, item);
    }
  const recent = items.slice(0, limit);
  return (
    <>
      <div
        className="sticky top-0 z-10 mb-2 flex items-center gap-1 border-b border-border bg-surface"
        data-testid="inventory-modes"
      >
        {(["recents", "grouped", "ports"] as const).map((key, index) => (
          <button
            type="button"
            key={key}
            aria-pressed={mode === key}
            className="min-h-9 border-b-2 border-transparent px-2 text-[13px] text-muted-foreground hover:text-foreground aria-pressed:border-primary aria-pressed:font-medium aria-pressed:text-foreground max-md:min-h-11"
            data-testid={`inventory-${key}`}
            onClick={(event) => {
              event.currentTarget.closest("section")?.scrollIntoView({ block: "start" });
              setMode(key);
              if (key !== "ports") savePreference(modeKey, key);
            }}
          >
            {["Recents", "By type", "Ports"][index]}
          </button>
        ))}
      </div>
      {mode === "ports" ? (
        <InspectorPorts key={sessionId} sessionId={sessionId} />
      ) : grouped ? (
        <>
          {groups.map((kind) => {
            if (data && ["Issues", "Pull requests", "Scratchpads", "Tasks"].includes(kind))
              return null;
            const list = items.filter(
              (i) => i.kind === kind && !i.associated && kind !== "Images" && kind !== "Flows",
            );
            if (!list.length) return null;
            return (
              <details key={kind}>
                <summary className="cursor-pointer px-2 py-2 text-[13px] max-md:py-3">
                  {kind} <span className="float-right text-muted-foreground">{list.length}</span>
                </summary>
                <ul className="ml-3 border-l border-border">{list.map(row)}</ul>
              </details>
            );
          })}
          <OriginContext.Provider value={(key) => origin(associated.get(key))}>
            {children(
              (kind) => items.filter((item) => item.kind === kind && !item.associated).map(row),
              row,
            )}
          </OriginContext.Provider>
          {branchUrl && !branch && branchRow}
        </>
      ) : (
        <>
          {!items.length && !branchUrl && (
            <p className="px-2 py-3 text-xs text-muted-foreground">No recent items</p>
          )}
          <ul className="ml-3 border-l border-border">
            {recent.map((item, index) => {
              const label = day(item.time);
              return (
                <li key={item.key}>
                  {label && (!index || label !== day(recent[index - 1].time)) && (
                    <h3 className="py-1 pl-5 text-xs font-medium text-muted-foreground">{label}</h3>
                  )}
                  <ul>{row(item)}</ul>
                </li>
              );
            })}
          </ul>
          {!branch && branchRow}
          {items.length > limit && (
            <InventoryMore onLoad={() => setLimit((n) => n + 15)}>
              Show more ({items.length - limit})
            </InventoryMore>
          )}
        </>
      )}
      {mode !== "ports" && older && (grouped || items.length <= limit) && (
        <InventoryMore
          manual={grouped || older.failed}
          disabled={older.loading}
          onLoad={older.load}
        >
          {older.failed
            ? "Older items unavailable · Retry"
            : older.loading
              ? "Loading older items…"
              : "Load older items"}
        </InventoryMore>
      )}
    </>
  );
}
