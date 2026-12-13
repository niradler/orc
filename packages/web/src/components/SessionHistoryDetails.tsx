import { agentDisplayName } from "@/components/AgentIcon";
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
function date(value: string | number | null): string {
  if (value === null) return "Not recorded";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? parsed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "Not recorded";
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
        <dt className="text-muted-foreground">Created</dt>
        <dd>{date(created(entry))}</dd>
        <dt className="text-muted-foreground">Active</dt>
        <dd>{date(entry.updatedAt || null)}</dd>
        <dt className="text-muted-foreground">Folder</dt>
        <dd className="font-mono">{entryCwd(entry) ?? "Not recorded"}</dd>
        <dt className="text-muted-foreground">Host</dt>
        <dd>{host || (entry.kind === "archive" ? "Not recorded" : "Local")}</dd>
      </dl>
    </div>
  );
}
