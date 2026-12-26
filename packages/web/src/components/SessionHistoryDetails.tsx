import { Fragment } from "react";
import { AgentIcon, agentDisplayName } from "@/components/AgentIcon";
import { HelpPopover } from "@/components/HelpPopover";

import { AGENT_STATES, type AgentState } from "@/lib/agent-state";
import {
  type ChatHistoryEntry,
  entryAgent,
  entryCwd,
  sessionModeLabel,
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
    <div
      data-testid="session-history-details"
      className="min-w-0 space-y-1 wrap-anywhere text-xs leading-snug"
    >
      <p className="font-medium">{entry.title}</p>
      <p className="text-muted-foreground">
        {agentDisplayName(entryAgent(entry))} · {AGENT_STATES[state].label}
        {model ? ` · ${model}` : ""}
        {entry.spawned
          ? " · Started by another session"
          : entry.automatic && " · Started automatically"}
      </p>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
        {(
          [
            [
              "Permissions",
              entry.kind === "native" && entry.session.permission_mode
                ? sessionModeLabel(entry.session.permission_mode)
                : null,
            ],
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

export function SessionDetailsHint({
  entry,
  state,
}: {
  entry: ChatHistoryEntry;
  state: AgentState;
}) {
  const agent = entryAgent(entry);
  return (
    <HelpPopover
      label={`${agentDisplayName(agent)} session, ${entry.title}`}
      testId="chat-session-details"
      className="size-8 shrink-0 text-muted-foreground max-lg:size-11 pointer-coarse:size-11"
      icon={
        <AgentIcon
          agent={agent}
          data-testid="chat-session-provider"
          data-provider={agent || "unknown"}
          className="size-4 max-md:size-5"
        />
      }
    >
      <SessionHistoryDetails entry={entry} state={state} />
    </HelpPopover>
  );
}
