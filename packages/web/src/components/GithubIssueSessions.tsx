import { githubIssueReference } from "@orc/core/github-sync";
import { useMutation, useQuery } from "@tanstack/react-query";
import { MessageSquare, MessagesSquare, Settings2 } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiError, api, type IssueSession } from "@/api/client";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { scopedSessionPath } from "@/lib/live-sessions";

const delayKey = "orc.github.issue-start-delay";

function issueStartDelay(): number {
  try {
    const stored = localStorage.getItem(delayKey);
    const delay = Number(stored);
    if (stored !== null && Number.isInteger(delay) && delay >= 0 && delay <= 60) return delay;
  } catch {
    // A browser that blocks storage still uses the default.
  }
  return 10;
}

export function IssueStartPreference() {
  const [delay, setDelay] = useState(issueStartDelay);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Launch settings"
          title="Launch settings"
          className="max-md:size-11"
        >
          <Settings2 size={16} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto px-3 py-2">
        <label className="flex items-center gap-2 text-sm">
          Send after
          <input
            type="number"
            data-testid="github-issue-delay"
            min={0}
            max={60}
            value={delay}
            onChange={(event) => {
              const next = event.target.valueAsNumber;
              if (!Number.isInteger(next) || next < 0 || next > 60) return;
              setDelay(next);
              try {
                localStorage.setItem(delayKey, String(next));
              } catch {
                // The preference remains available until this page closes.
              }
            }}
            className="form-control form-control-single w-18 max-md:min-h-11 max-md:text-base"
          />
          seconds
        </label>
      </PopoverContent>
    </Popover>
  );
}

function startHref(id: string, projectId: string | null, kind: IssueSession["kind"]) {
  const query = new URLSearchParams({ [kind === "chat" ? "chatThread" : "sessionLive"]: id });
  return scopedSessionPath(`/chat?${query}`, projectId);
}

export function GithubIssueSessions({
  url,
  title,
  projectId,
  taskId,
  identity,
  menu,
}: {
  url: string;
  title?: string | undefined;
  projectId?: string | undefined;
  taskId?: string | undefined;
  identity?: ReactNode;
  menu?: ReactNode;
}) {
  const navigate = useNavigate();
  const startButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(!!taskId);
  const [chooseFolder, setChooseFolder] = useState(false);
  const issue = githubIssueReference(url);
  const sessions = useQuery({
    queryKey: ["sessions", "github-issue", issue, projectId],
    queryFn: () => api.chat.issueSessions(url, projectId),
    enabled: !!issue && open,
    staleTime: 15_000,
  });
  const start = useMutation({
    mutationFn: ({ cwd, fresh }: { cwd?: string; fresh?: boolean }) =>
      api.chat.startIssue({
        url,
        title: title?.trim().slice(0, 240) || undefined,
        projectId,
        taskId,
        cwd,
        delaySeconds: issueStartDelay(),
        ...(fresh ? { fresh } : {}),
      }),
    onError: (error, variables) => {
      if (error instanceof ApiError && error.code === "ISSUE_CHECKOUT_REQUIRED" && !variables.cwd)
        setChooseFolder(true);
    },
    onSuccess: (thread) => navigate(startHref(thread.id, thread.projectId ?? null, "chat")),
  });
  if (!issue) return null;
  const active = sessions.data?.sessions.some(({ status }) =>
    ["queued", "working", "needs input", "draft"].includes(status),
  );
  return (
    <div className="min-w-0" data-testid="github-issue-sessions">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1">
        {identity}
        <Button
          ref={startButton}
          type="button"
          variant={identity ? "ghost" : "outline"}
          size="sm"
          className={
            identity
              ? "group px-0 hover:bg-transparent max-md:min-h-11 max-md:min-w-11"
              : "max-md:min-h-11"
          }
          data-testid="github-start-issue"
          aria-label={active ? "Resume issue session" : "Start from issue"}
          disabled={start.isPending}
          onClick={() => start.mutate({})}
        >
          {!identity && <MessageSquare size={14} aria-hidden />}
          <span
            data-testid={identity ? "github-start-label" : undefined}
            className={
              identity
                ? "inline-flex h-7 items-center gap-1 rounded-md border border-control-border px-2 text-xs group-hover:bg-surface-highest group-focus-visible:bg-surface-highest"
                : undefined
            }
          >
            {start.isPending
              ? "Opening…"
              : active
                ? "Resume"
                : identity
                  ? "Start"
                  : "Start from issue"}
            {identity && !start.isPending && <span className="hidden sm:inline">session</span>}
          </span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size={identity ? "icon" : "sm"}
          className="max-md:min-h-11 max-md:min-w-11"
          aria-label="Linked sessions"
          title={identity ? "Linked sessions" : undefined}
          aria-expanded={open}
          data-testid="github-show-sessions"
          onClick={() => setOpen(!open)}
        >
          {identity ? (
            <MessagesSquare size={16} aria-hidden />
          ) : (
            <>Sessions{sessions.data ? ` (${sessions.data.sessions.length})` : ""}</>
          )}
        </Button>
        {menu}
      </div>
      {open && (
        <div
          className={identity ? "ml-7 border-l border-border pl-3 pb-2 text-xs" : "pl-1 text-xs"}
        >
          {sessions.isPending && <p role="status">Loading sessions…</p>}
          {sessions.error && (
            <p role="alert" className="text-error">
              {sessions.error.message}
            </p>
          )}
          {sessions.data?.sessions.length === 0 && (
            <p className="text-outline">No linked sessions yet.</p>
          )}
          {sessions.data && sessions.data.sessions.length > 0 && (
            <ul className="divide-y divide-border">
              {sessions.data.sessions.map((session) => (
                <li key={session.id}>
                  <Link
                    data-testid="github-linked-session"
                    to={startHref(session.id, session.projectId, session.kind)}
                    className="flex min-h-8 items-center gap-2 hover:underline max-md:min-h-11"
                  >
                    <span className="min-w-0 flex-1 truncate">{session.title}</span>
                    <span className="shrink-0 capitalize text-outline">{session.status}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {active && (
            <Button
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              disabled={start.isPending}
              onClick={() => start.mutate({ fresh: true })}
            >
              Start another session
            </Button>
          )}
        </div>
      )}
      {start.error &&
        !(
          start.error instanceof ApiError &&
          start.error.code === "ISSUE_CHECKOUT_REQUIRED" &&
          !start.variables?.cwd
        ) && (
          <p role="alert" className="text-xs text-error">
            {start.error.message}
          </p>
        )}
      {chooseFolder && (
        <FolderPickerDialog
          open
          onOpenChange={setChooseFolder}
          host={null}
          initial=""
          returnFocusRef={startButton}
          onPick={(cwd) =>
            start.mutate({ cwd, ...(start.variables?.fresh ? { fresh: true } : {}) })
          }
        />
      )}
    </div>
  );
}
