import {
  Activity,
  Bot,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  ShieldHalf,
  ShieldMinus,
  ShieldQuestionMark,
} from "lucide-react";
import type { ReactNode } from "react";
import type { LiveSession } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";

import { StateBadge } from "@/components/StateBadge";
import { type AgentState, waitingLabel } from "@/lib/agent-state";
import { sessionModeLabel } from "@/lib/chat-history-list";

export const sessionRowClass = "group/row flex min-w-0 items-center rounded-md";
export const sessionRowButtonClass =
  "flex min-h-9 min-w-0 flex-1 items-center gap-1 rounded-md px-0.5 py-1 text-left disabled:opacity-60 max-sm:min-h-11 pointer-coarse:min-h-11";

export function AutomaticSessionIcon({
  spawned = false,
  parentTitle,
}: {
  spawned?: boolean;
  parentTitle?: string;
}) {
  const label = spawned
    ? "Started by another session"
    : "Started automatically by a job, flow or channel";
  return (
    <ActionHelp label={spawned && parentTitle ? `${label} · ${parentTitle}` : label}>
      <span
        role="img"
        aria-label={spawned ? label : "Automatically started session"}
        data-testid="automatic-session"
        className="inline-flex shrink-0 text-muted-foreground"
      >
        <Bot size={15} aria-hidden="true" />
      </span>
    </ActionHelp>
  );
}

export const MODE_ICONS = {
  default: ShieldQuestionMark,
  acceptEdits: ShieldCheck,
  "workspace-write": ShieldCheck,
  auto: ShieldHalf,
  plan: ShieldEllipsis,
  "read-only": ShieldMinus,
  bypassPermissions: ShieldAlert,
  "danger-full-access": ShieldAlert,
} as const;

function SessionModeIcon({ mode }: { mode: string | null | undefined }): ReactNode {
  if (!mode) return null;
  const scope = mode.split("/").pop() ?? mode;
  const Icon = MODE_ICONS[scope as keyof typeof MODE_ICONS];
  if (Icon !== ShieldAlert) return null;
  const label = sessionModeLabel(mode);
  return (
    <ActionHelp label={label}>
      <span
        role="img"
        aria-label={label}
        data-testid="chat-session-mode"
        data-mode={mode}
        className="inline-flex shrink-0 text-warning"
      >
        <Icon size={12} aria-hidden="true" />
      </span>
    </ActionHelp>
  );
}

export function SubagentChip({ count }: { count: number | undefined }): ReactNode {
  if (!count) return null;
  const label = `${count} ${count === 1 ? "subagent" : "subagents"}`;
  return (
    <ActionHelp label={label}>
      <span
        role="img"
        aria-label={label}
        data-testid="chat-session-subagent-count"
        className="inline-flex shrink-0 items-center gap-0.5 text-xs text-outline"
      >
        <Bot size={11} aria-hidden="true" />
        {count}
      </span>
    </ActionHelp>
  );
}

export function SessionRunChip({
  session,
}: {
  session: Pick<LiveSession, "waiting_for" | "background_work"> | null;
}): ReactNode {
  if (session?.waiting_for) {
    const full = session.waiting_for.tool
      ? `${session.waiting_for.reason} · ${session.waiting_for.tool}`
      : session.waiting_for.reason;
    return (
      <ActionHelp label={full}>
        <span
          data-testid="chat-session-waiting"
          data-label={full}
          className="min-w-0 truncate text-warning"
        >
          {waitingLabel(session.waiting_for)}
        </span>
      </ActionHelp>
    );
  }
  if (!session?.background_work) return null;
  return (
    <ActionHelp label="Background work running">
      <span
        role="img"
        aria-label="Background work running"
        data-testid="chat-session-background"
        className="inline-flex shrink-0 text-progress"
      >
        <Activity size={11} aria-hidden="true" />
      </span>
    </ActionHelp>
  );
}

export function SessionRowContent({
  agent,
  title,
  state,
  stateTestId,
  compact = true,
  marker,
  mode,
  badge,
  project,
}: {
  agent: string;
  title: ReactNode;
  state: AgentState;
  stateTestId: string;
  compact?: boolean;
  marker?: ReactNode;
  mode?: string | null;
  badge?: ReactNode;
  project?: string;
}): ReactNode {
  const stateBadge = (
    <StateBadge
      className={state === "idle" || state === "ended" ? "sr-only" : "size-4"}
      state={state}
      compact={compact}
      context={compact ? agent || undefined : undefined}
      testId={stateTestId}
    />
  );
  return (
    <>
      {badge || project ? (
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px]">{title}</span>
          <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {project && <span className="min-w-0 truncate">{project}</span>}
            {badge}
          </span>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-[13px]">{title}</span>
      )}
      <SessionModeIcon mode={mode} />
      {marker}

      {stateBadge}
    </>
  );
}
