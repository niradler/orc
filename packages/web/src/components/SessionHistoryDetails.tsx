import { Portal } from "@radix-ui/react-tooltip";
import { Info } from "lucide-react";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { agentDisplayName } from "@/components/AgentIcon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { AGENT_STATES, type AgentState } from "@/lib/agent-state";
import {
  type ChatHistoryEntry,
  entryAgent,
  entryCwd,
  sessionModelName,
} from "@/lib/chat-history-list";

function created(entry: ChatHistoryEntry): string | null {
  if (entry.kind === "native" || entry.kind === "terminal")
    return entry.kind === "native" ? entry.session.created_at : entry.terminal.created_at;
  if (entry.kind === "archive") return entry.session.metadata.started_at ?? null;
  if (entry.kind === "local" && !entry.tab.thread && entry.tab.createdAt !== undefined)
    return new Date(entry.tab.createdAt).toISOString();
  return null;
}
function date(value: string | number | null): string | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? parsed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : null;
}
export function SessionHistoryDetails({
  entry,
  state,
}: {
  entry: ChatHistoryEntry;
  state: AgentState;
}) {
  const model = sessionModelName(entry);
  const host =
    entry.kind === "local"
      ? (entry.tab.thread?.host ?? entry.tab.workspace?.host)
      : entry.kind === "saved"
        ? entry.thread.host
        : entry.kind === "archive"
          ? null
          : entry.kind === "native"
            ? entry.session.host
            : entry.terminal.host;
  return (
    <div data-testid="session-history-details" className="min-w-0 space-y-1 text-xs leading-snug">
      <p className="font-medium">{entry.title}</p>
      <p className="text-muted-foreground">
        {agentDisplayName(entryAgent(entry))} · {AGENT_STATES[state].label}
        {model ? ` · ${model}` : ""}
        {entry.automatic && " · Started automatically"}
      </p>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
        {(
          [
            ["Created", date(created(entry))],
            ["Active", date(entry.updatedAt || null)],
            ["Folder", entryCwd(entry)],
            ["Host", host && host !== "local" ? host : null],
          ] as const
        ).map(([label, value]) =>
          value ? (
            <Fragment key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className={label === "Folder" ? "font-mono" : undefined}>{value}</dd>
            </Fragment>
          ) : null,
        )}
      </dl>
    </div>
  );
}

export const tapsDetailsHint = (event: { target: EventTarget; nativeEvent: Event }) => {
  if (
    !(event.target instanceof Element) ||
    !event.target.closest('[data-testid="chat-session-details"]')
  )
    return false;
  const type = (event.nativeEvent as PointerEvent).pointerType;
  return type ? type !== "mouse" : matchMedia("(pointer: coarse)").matches;
};

export function SessionDetailsHint({
  rowFocused,
  children,
}: {
  rowFocused: boolean;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState(false);
  const [pinned, setPinned] = useState(false);
  const dismiss = () => {
    setPinned(false);
    setPreview(false);
  };
  return (
    <TooltipProvider>
      <Tooltip open={pinned || preview || rowFocused} onOpenChange={setPreview} delayDuration={150}>
        <TooltipTrigger asChild>
          <span
            ref={trigger}
            data-testid="chat-session-details"
            className="inline-flex size-4 shrink-0 pointer-coarse:-m-1.5 pointer-coarse:size-7 pointer-coarse:p-1.5 items-center justify-center rounded text-outline opacity-0 hover:text-on-surface group-hover:opacity-100 group-focus-within:opacity-100 data-[state=delayed-open]:opacity-100 data-[state=instant-open]:opacity-100 pointer-coarse:opacity-100 max-md:opacity-100"
            role="presentation"
            onPointerUp={(event) => {
              if (event.pointerType === "mouse") return;
              setPreview(false);
              setPinned((previous) => !previous);
            }}
          >
            <Info size={12} aria-hidden />
          </span>
        </TooltipTrigger>
        <Portal>
          <TooltipContent
            side="bottom"
            align="start"
            collisionPadding={16}
            onEscapeKeyDown={dismiss}
            onPointerDownOutside={(event) => {
              const target = event.detail.originalEvent.target;
              if (target instanceof Node && trigger.current?.contains(target)) return;
              dismiss();
            }}
            className="w-80 max-w-[calc(100vw-2rem)] border-control-border bg-surface-high px-3 py-2.5 text-sm leading-relaxed"
            data-testid="chat-session-details-content"
            onClick={(event) => event.stopPropagation()}
          >
            {children}
          </TooltipContent>
        </Portal>
      </Tooltip>
    </TooltipProvider>
  );
}
