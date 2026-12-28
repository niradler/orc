import type { ChatThread } from "@orcai/core/chat";
import { displayPath } from "@orcai/core/display-path";
import { githubIssueReference, githubIssueWebUrl } from "@orcai/core/github-sync";
import type { SessionArtifacts } from "@orcai/sdk/types";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import {
  ChevronRight,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitPullRequest,
  Link2,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import { type FormEvent, type ReactNode, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Terminal } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { ImagePreviews } from "@/components/chat-ui/ImagePreviews";
import { flowRunPath, RunProgress } from "@/components/flow/RunProgress";
import { CiStatus, prStateLabel, prStateTone } from "@/components/GithubPullStatus";
import { SessionActions } from "@/components/SessionActions";
import type { SessionContext } from "@/components/SessionHome";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  useWorkspaceByPath,
  workspacePortRange,
  workspaceSetupLabel,
} from "@/components/WorkspaceStatus";
import { useChat } from "@/hooks/useChat";
import { useInventoryPins } from "@/hooks/useInventoryPins";
import type { SessionHomeNav } from "@/hooks/useSessionHome";
import { useSessionArtifacts, useSessionAssociation } from "@/hooks/useSessions";
import { pageCursor, threadCursor } from "@/lib/chat-cursor";
import { fileChangeState } from "@/lib/git-status";
import { scratchpadPath } from "@/lib/scratchpad-routes";
import { pullRequestReviewParams } from "@/lib/session-home";
import { inventory } from "@/lib/session-inventory";
import { useTerminals } from "@/lib/terminals";
import { InspectorPullRequests } from "./InspectorPullRequests";
import { useSessionWatches, WatchRow } from "./InspectorWatches";
import { InventoryOrigin, SessionInventory } from "./SessionInventory";

/** Git status + the branch's GitHub PR, shared by every inspector surface so
 *  the desktop panel and the phone page read (and cache) the same data. */
export function useInspectorGit(git: Terminal | undefined) {
  const status = useQuery({
    queryKey: ["git", git?.id, "status"],
    queryFn: () => api.git.status(git?.id ?? ""),
    enabled: !!git,
  });
  const github = useQuery({
    queryKey: ["git", git?.id, "github", status.data?.branch],
    queryFn: () => api.git.checkoutGithub(git?.id ?? ""),
    enabled: !!git && !!status.data?.root,
    staleTime: 60_000,
  });
  const branch = status.data?.branch;
  const pr = branch
    ? github.data?.items.find(
        (item) =>
          item.kind === "pr" &&
          item.branch === branch &&
          /^https:\/\/github[.]com\//.test(item.url),
      )
    : undefined;
  return { status, github, branch, pr };
}

const inspectorIconAction =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-high hover:text-foreground focus-visible:outline focus-visible:outline-primary disabled:opacity-50 max-sm:size-11 pointer-coarse:size-11";

function OverviewRow({
  label,
  testId,
  children,
}: {
  label: string;
  testId?: string;
  children: ReactNode;
}) {
  if (!children) return null;
  return (
    <div data-testid={testId ?? `session-inspector-${label.toLowerCase().replace(" ", "-")}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words">{children}</dd>
    </div>
  );
}

/** Inspector Overview, shared by the desktop panel and the phone page: branch
 *  and changed-files card, the branch's PR with CI state, and session details. */
export function InspectorOverview({
  context,
  home,
}: {
  context: SessionContext;
  home: SessionHomeNav;
}) {
  const artifactSessionId = context.artifactSessionId ?? context.sourceId;
  return (
    <>
      {context.sourceId && <InspectorSession sessionId={context.sourceId} />}
      {artifactSessionId && (
        <InspectorWatches key={`watches-${artifactSessionId}`} sessionId={artifactSessionId} />
      )}
      {artifactSessionId && (
        <InspectorArtifacts
          home={home}
          key={artifactSessionId}
          sessionId={artifactSessionId}
          git={context.gitCheckout}
          activeThread={context.artifactThread}
        />
      )}
      <OverviewBody context={context} home={home} />
    </>
  );
}

function ArtifactSection({
  label,
  kind,
  count,
  children,
}: {
  label: string;
  kind: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <details className="group" data-testid={`session-inspector-${kind}`}>
      <summary
        data-testid={`session-inspector-${kind}-toggle`}
        className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 text-[13px] hover:bg-surface-high focus-visible:outline focus-visible:outline-primary max-sm:min-h-11 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-muted-foreground group-open:rotate-90"
        />
        <span>{label}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{count}</span>
      </summary>
      {children}
    </details>
  );
}

function InspectorWatches({ sessionId }: { sessionId: string }) {
  const { watches, isError } = useSessionWatches(sessionId);
  if (!watches.length) return null;
  return (
    <div className="px-3 pt-2">
      <ArtifactSection label="Monitors" kind="watches" count={watches.length}>
        {isError && <p className="pl-6 text-xs text-warning">Showing last known monitors.</p>}
        <ul className="pl-6 pr-2">
          {watches.map((watch) => (
            <WatchRow key={watch.id} watch={watch} sessionId={sessionId} />
          ))}
        </ul>
      </ArtifactSection>
    </div>
  );
}

function ArtifactLinks({
  mentions,
  label,
  kind,
  items,
}: {
  label: string;
  kind: string;
  mentions: ReactNode[];
  items: { href: string; title: string; githubIssue?: string | null; source?: "orc" | "github" }[];
}) {
  if (!items.length && !mentions.length) return null;
  const linkClass =
    "flex min-h-8 items-center gap-1.5 break-words rounded-md px-2 py-1 text-[13px] text-primary [overflow-wrap:anywhere] hover:underline max-sm:min-h-11 pointer-coarse:min-h-11";
  const linkTestId = `session-inspector-${kind}-link`;
  return (
    <ArtifactSection label={label} kind={kind} count={items.length + mentions.length}>
      {mentions.length > 0 && <ul className="ml-3 border-l border-border">{mentions}</ul>}
      <ul className="pl-6">
        {items.map((item) => (
          <li key={item.href} data-task-source={item.source} className="flex items-start">
            <Link to={item.href} className={`${linkClass} min-w-0 flex-1`} data-testid={linkTestId}>
              {item.source && (
                <span
                  className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                  title={item.source === "github" ? "GitHub task" : "ORC task"}
                >
                  {item.source === "github" ? (
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
                    </svg>
                  ) : (
                    <span aria-hidden="true">◈</span>
                  )}
                  <span className="sr-only">
                    {item.source === "github" ? "GitHub task" : "ORC task"}
                  </span>
                </span>
              )}
              <span className="min-w-0">{item.title}</span>
            </Link>
            <InventoryOrigin identity={item.href} />
            {item.githubIssue && (
              <a
                href={item.githubIssue}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${item.title} on GitHub`}
                title="Open issue on GitHub"
                data-testid="session-inspector-task-github-link"
                className={inspectorIconAction}
              >
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </li>
        ))}
      </ul>
    </ArtifactSection>
  );
}

function InspectorIssues({
  sessionId,
  issues,
  mentions,
}: {
  mentions: ReactNode[];
  sessionId: string;
  issues: SessionArtifacts["github_issues"];
}) {
  const mutation = useSessionAssociation();
  const [url, setUrl] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [activeIssue, setActiveIssue] = useState<string | null>(null);
  const reference = githubIssueReference(url);
  const selected = issues.find((issue) => issue.url === activeIssue);
  const detail = useQuery({
    queryKey: ["github", "issue", selected?.url],
    queryFn: () => api.git.githubIssue(selected?.url ?? ""),
    enabled: !!selected,
    staleTime: 60_000,
    retry: false,
  });

  function update(value: string, action: "attach" | "detach"): void {
    mutation.mutate(
      { id: sessionId, association: { target: { kind: "github_issue", url: value }, action } },
      {
        onSuccess: () => {
          if (action === "attach") {
            if (reference) setActiveIssue(githubIssueWebUrl(reference));
            setUrl("");
            setShowForm(false);
          }
        },
      },
    );
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (reference && !mutation.isPending) update(url.trim(), "attach");
  }

  return (
    <ArtifactSection
      label="GitHub issues"
      kind="github-issues"
      count={issues.length + mentions.length}
    >
      {mentions.length > 0 && <ul className="ml-3 border-l border-border">{mentions}</ul>}
      <div className="space-y-1 pl-6 pr-2">
        <ul>
          {issues.map((issue) => (
            <li key={issue.reference}>
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  aria-expanded={selected?.url === issue.url}
                  onClick={() => setActiveIssue(selected?.url === issue.url ? null : issue.url)}
                  className="min-h-8 min-w-0 flex-1 truncate rounded px-2 text-left text-[13px] hover:bg-surface-high max-sm:min-h-11 pointer-coarse:min-h-11"
                  data-testid="session-inspector-github-issue"
                  title={issue.reference}
                >
                  {issue.title ?? issue.reference}
                </button>
                <InventoryOrigin identity={issue.url} />
                <ActionHelp label="Open on GitHub">
                  <a
                    href={issue.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open ${issue.reference} on GitHub`}
                    className={inspectorIconAction}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                </ActionHelp>
              </div>
              {selected?.url === issue.url && (
                <div className="space-y-1 px-2 pb-2 text-xs">
                  <p className="break-words text-muted-foreground">{issue.reference}</p>
                  {detail.isPending && <p role="status">Loading issue…</p>}
                  {detail.data && (
                    <div>
                      {detail.data.title !== issue.title && (
                        <p className="break-words text-sm font-medium">{detail.data.title}</p>
                      )}
                      <p className="text-muted-foreground">
                        {detail.data.state === "open"
                          ? "Open"
                          : detail.data.state_reason === "not_planned"
                            ? "Closed as not planned"
                            : "Closed"}
                      </p>
                    </div>
                  )}
                  {detail.isError && (
                    <p role="status" className="text-muted-foreground">
                      Issue details unavailable.
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {issue.task_id && (
                      <Link
                        to={`/tasks/${encodeURIComponent(issue.task_id)}`}
                        aria-label={`Open ORC task for ${issue.reference}`}
                        className="flex min-h-8 items-center text-primary hover:underline max-sm:min-h-11 pointer-coarse:min-h-11"
                      >
                        Open ORC task
                      </Link>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={mutation.isPending}
                      className="max-sm:min-h-11 pointer-coarse:min-h-11"
                      aria-label={`Detach ${issue.reference}`}
                      onClick={() => update(issue.url, "detach")}
                    >
                      Detach
                    </Button>
                    {detail.isError && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void detail.refetch()}
                        className="max-sm:min-h-11 pointer-coarse:min-h-11"
                      >
                        Retry
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
        {showForm ? (
          <form onSubmit={submit} className="flex flex-wrap items-center gap-1 pb-1">
            <Input
              type="url"
              aria-label="GitHub issue URL"
              name="github-issue-url"
              className="min-w-0 flex-1 max-sm:min-h-11 max-sm:text-base"
              value={url}
              maxLength={200}
              placeholder="GitHub issue URL"
              onChange={(event) => setUrl(event.target.value)}
            />
            <Button
              type="submit"
              size="sm"
              disabled={!reference || mutation.isPending}
              className="max-sm:min-h-11 pointer-coarse:min-h-11"
            >
              Attach
            </Button>
          </form>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowForm(true)}
            className="max-sm:min-h-11 pointer-coarse:min-h-11"
          >
            Attach issue
          </Button>
        )}
        {mutation.error && (
          <p role="alert" className="px-2 text-xs text-error">
            {mutation.error.message}
          </p>
        )}
      </div>
    </ArtifactSection>
  );
}

function InspectorArtifacts({
  home,
  sessionId,
  activeThread,
  git,
}: {
  git?: Terminal;
  sessionId: string;
  home: SessionHomeNav;
  activeThread?: ChatThread | null;
}) {
  const { data, error, refetch } = useSessionArtifacts(sessionId);
  const { pr, status } = useInspectorGit(git);
  const linkedThreadId = data?.chat_thread_id;
  const linkedThread = useQuery({
    queryKey: ["sessions", "artifact-thread", linkedThreadId],
    queryFn: () => api.chat.get(linkedThreadId ?? ""),
    enabled: !activeThread && !!linkedThreadId,
    staleTime: 10_000,
  });
  const thread = activeThread ?? linkedThread.data;
  const chat = useChat();
  const current = !!thread && chat.thread?.id === thread.id;
  const loaded = current ? chat.messages : thread?.messages;
  const before = current ? chat.historyBefore : thread && threadCursor(thread);
  const { pins } = useInventoryPins(thread?.id);
  const missingPins = pins.some((id) => !loaded?.some((message) => message.id === id));
  const history = useInfiniteQuery({
    queryKey: ["sessions", "inventory-history", thread?.id, before, missingPins],
    enabled: false,
    initialPageParam: before ?? 0,
    queryFn: ({ pageParam }) =>
      api.chat.history(thread?.id ?? "", pageParam, missingPins ? undefined : "inventory"),
    getNextPageParam: (page) => pageCursor(page) ?? undefined,
    retry: false,
    gcTime: 60000,
  });
  const messages = useMemo(
    () => [
      ...(history.data?.pages
        .slice()
        .reverse()
        .flatMap((page) => page.messages) ?? []),
      ...(loaded ?? []),
    ],
    [history.data, loaded],
  );
  const older =
    before && (!history.data || history.hasNextPage)
      ? { loading: history.isFetching, failed: history.isError, load: history.fetchNextPage }
      : undefined;
  const items = useMemo(() => inventory(messages, data, pins), [messages, data, pins]);
  const gallery = useMemo(
    () => ({
      images: items.flatMap((item) => item.gallery?.images ?? []).reverse(),
      attachments: items.flatMap((item) => item.gallery?.attachments ?? []).reverse(),
    }),
    [items],
  );
  const runs = data?.flow_runs ?? [];
  const refs = items
    .flatMap((item) => (item.flow && !item.associated ? [{ key: item.key, ref: item.flow }] : []))
    .slice(0, 20);
  const resolved = useQueries({
    queries: refs.map(({ ref }) => ({
      queryKey: ref.taskId ? ["task-flow", ref.taskId, undefined] : ["factory-run", ref.runId],
      queryFn: async () =>
        ref.taskId ? api.tasks.flow(ref.taskId) : api.factory.run(ref.runId ?? ""),
      retry: false,
    })),
  });
  const extra = resolved.flatMap((query) => (query.data ? [query.data] : []));
  const resolvedKeys = new Set(refs.filter((_, i) => resolved[i]?.data).map(({ key }) => key));
  const unresolved = items.filter(
    (item) => item.kind === "Flows" && !item.associated && !resolvedKeys.has(item.key),
  );
  const galleryCount = gallery.images.length + gallery.attachments.length;
  const failed = (error && !data) || linkedThread.isError;

  const issues = data?.github_issues ?? [];
  const explicitIssueUrls = new Set(issues.map(({ reference }) => reference));
  return (
    <section
      aria-label="Session artifacts"
      className="px-3 pt-2"
      data-testid="session-inspector-artifacts"
    >
      {failed ? (
        <div className="flex items-center justify-between gap-2 px-3 text-xs">
          <span role="alert" className="text-error">
            Could not load session artifacts.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void (linkedThread.isError ? linkedThread.refetch() : refetch())}
          >
            Retry
          </Button>
        </div>
      ) : null}
      <SessionInventory
        key={thread?.id}
        threadId={thread?.id}
        items={items}
        data={data}
        sessionId={sessionId}
        branchUrl={pr?.url}
        branchRow={git && status.data?.root ? <BranchPull git={git} sessionId={sessionId} /> : null}
        older={older}
      >
        {(more, row) => (
          <>
            {(runs.length > 0 || extra.length > 0 || unresolved.length > 0) && (
              <ArtifactSection
                label="Flow runs"
                kind="flows"
                count={runs.length + extra.length + unresolved.length}
              >
                {unresolved.length > 0 && (
                  <ul className="ml-3 border-l border-border">{unresolved.map(row)}</ul>
                )}
                {runs.map((run) => (
                  <div className="flex items-center" key={run.id}>
                    <Link
                      to={flowRunPath(run.id, run.task_id)}
                      className="flex min-w-0 flex-1 min-h-9 items-center gap-2 rounded px-2 text-xs hover:bg-surface-high max-sm:min-h-11"
                    >
                      <span className="min-w-0 flex-1 py-1">
                        <span className="block font-medium [overflow-wrap:anywhere]">
                          {run.name}
                        </span>
                        <span className="block text-muted-foreground">{run.status}</span>
                      </span>
                      <span className="shrink-0 font-mono">{run.id}</span>
                    </Link>
                    <InventoryOrigin
                      identity={run.task_id ? `flow:task:${run.task_id}` : `flow:run:${run.id}`}
                    />
                  </div>
                ))}
                {extra.map((run) => (
                  <RunProgress key={run.id} run={run} row />
                ))}
              </ArtifactSection>
            )}
            {data && (
              <>
                <ArtifactLinks
                  label="Scratchpads"
                  mentions={more("Scratchpads")}
                  kind="scratchpads"
                  items={data.scratchpads.map(({ id, title }) => ({
                    href: scratchpadPath(id),
                    title,
                  }))}
                />
                <ArtifactLinks
                  label="Tasks"
                  mentions={more("Tasks")}
                  kind="tasks"
                  items={data.tasks.map(({ id, title, github_issue, source }) => ({
                    source,
                    href: `/tasks/${id}`,
                    title,
                    githubIssue:
                      github_issue &&
                      !explicitIssueUrls.has(githubIssueReference(github_issue) ?? "")
                        ? github_issue
                        : null,
                  }))}
                />
                <InspectorIssues sessionId={sessionId} issues={issues} mentions={more("Issues")} />
                <InspectorPullRequests
                  key={sessionId}
                  sessionId={sessionId}
                  pulls={data.github_pulls ?? []}
                  mentions={more("Pull requests")}
                  home={home}
                />
              </>
            )}
            {galleryCount > 0 && (
              <ArtifactSection label="Images" kind="images" count={galleryCount}>
                <div className="pl-6 pr-2">
                  <ImagePreviews key={thread?.id} sessionId={thread?.id} {...gallery} compact />
                </div>
              </ArtifactSection>
            )}
          </>
        )}
      </SessionInventory>
    </section>
  );
}

function InspectorSession({ sessionId }: { sessionId: string }) {
  const { data: session } = useQuery({
    queryKey: ["sessions", "live-one", sessionId],
    queryFn: () => api.sessions.liveOne(sessionId),
    retry: false,
  });
  if (!session) return null;
  return (
    <section
      data-testid="session-inspector-session"
      aria-label="Session"
      className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs"
    >
      <SessionActions session={session} showArtifacts={false} />
    </section>
  );
}

function OverviewBody({ context, home }: { context: SessionContext; home: SessionHomeNav }) {
  const git = context.gitCheckout;
  const { status, branch } = useInspectorGit(git);
  const files = status.data?.files ?? [];
  const staged = files.filter((file) => fileChangeState(file).staged).length;
  const conflicts = files.filter((file) => fileChangeState(file).conflict).length;
  const folder = displayPath(context.cwd);
  const { data: workspace } = useWorkspaceByPath(context.cwd);
  const ports = workspace ? workspacePortRange(workspace) : null;
  const terminals = useTerminals();
  if (!git)
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
        <SquareTerminal size={22} className="text-muted-foreground" aria-hidden="true" />
        {terminals.error ? (
          <>
            <p
              role="alert"
              data-testid="session-inspector-terminals-error"
              className="text-sm text-error"
            >
              Could not load terminals: {terminals.error.message}
            </p>
            <Button
              variant="outline"
              data-testid="session-inspector-terminals-retry"
              onClick={() => void terminals.refetch()}
            >
              Retry
            </Button>
          </>
        ) : (
          <p data-testid="session-inspector-git-empty" className="text-sm text-muted-foreground">
            {terminals.isLoading
              ? "Loading session details…"
              : context.cwd
                ? "No terminal is running in this folder."
                : "No folder is available for this session."}
          </p>
        )}

        <dl className="mt-4 w-full space-y-3 text-left text-sm">
          <OverviewRow label="Folder" testId="session-inspector-folder">
            {folder}
          </OverviewRow>
        </dl>
      </div>
    );
  if (!status.data?.root && !status.error && !workspace) return null;
  return (
    <div className="px-3 py-2" data-testid="session-inspector-overview">
      <section className="flex min-h-11 items-start gap-2 border-t border-border px-2 py-2">
        <GitBranch size={14} className="mt-1 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p
            data-testid="session-inspector-branch"
            className="truncate font-mono text-[13px] font-medium"
            title={branch ?? undefined}
          >
            {status.isPending ? "Loading branch…" : (branch ?? "Detached HEAD")}
          </p>
          <p
            data-testid="session-inspector-folder"
            className="truncate text-xs text-muted-foreground"
            title={folder || undefined}
          >
            {folder}
            {context.host ? ` · ${context.host}` : ""}
          </p>
          {(staged > 0 || conflicts > 0) && (
            <div className="mt-1 flex flex-wrap gap-x-2 text-xs">
              {staged > 0 && <span className="text-muted-foreground">{staged} staged</span>}
              {conflicts > 0 && <span className="text-error">{conflicts} conflicts</span>}
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="session-inspector-changes"
          aria-label={`Review ${files.length} changed ${files.length === 1 ? "file" : "files"}`}
          onClick={() => home.go({ inspector: "diff" }, { replace: true })}
          className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-surface-high hover:text-foreground focus-visible:outline focus-visible:outline-primary max-sm:min-h-11 pointer-coarse:min-h-11"
        >
          {files.length} {files.length === 1 ? "file" : "files"}
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </section>

      <dl className="space-y-2 border-t border-border px-2 pt-2 text-sm">
        <OverviewRow label="Workspace ports">{ports}</OverviewRow>
        <OverviewRow label="Workspace setup">
          {workspace ? workspaceSetupLabel(workspace) : null}
        </OverviewRow>
        <OverviewRow label="Preview">
          {workspace?.preview_url && (
            <a
              className="text-primary hover:underline"
              href={workspace.preview_url}
              target="_blank"
              rel="noreferrer"
            >
              Open preview
            </a>
          )}
        </OverviewRow>
      </dl>
    </div>
  );
}

function BranchPull({ git, sessionId }: { git: Terminal; sessionId: string }) {
  const { github, pr } = useInspectorGit(git);
  const association = useSessionAssociation();
  const [, setParams] = useSearchParams();
  return (
    <>
      {association.error && (
        <p role="alert" className="text-xs text-error">
          {association.error.message}
        </p>
      )}
      <section
        className="flex min-h-11 items-start gap-2 border-t border-border px-2 py-2"
        data-testid="session-inspector-pull-request-card"
      >
        <GitPullRequest
          size={14}
          className="mt-1 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          {github.isPending ? (
            <p className="text-[13px] text-muted-foreground">Checking pull requests…</p>
          ) : github.error ? (
            <p role="alert" className="text-[13px] text-error">
              Could not check pull requests: {github.error.message}
            </p>
          ) : pr ? (
            <>
              <p
                data-testid="session-inspector-pull-request"
                className="text-[13px] font-medium leading-snug"
              >
                #{pr.number} {pr.title}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="min-w-0 truncate" title={pr.repo}>
                  {pr.repo}
                </span>
                <span data-testid="session-inspector-pr-state" className={prStateTone(pr.state)}>
                  {prStateLabel(pr.state)}
                </span>
                {pr.ci && <CiStatus ci={pr.ci} />}
              </div>
            </>
          ) : (
            <p
              data-testid="session-inspector-pull-request-status"
              className="text-[13px] text-muted-foreground"
            >
              {github.data?.unavailable_reason === "no_remote"
                ? "This checkout has no GitHub origin remote."
                : github.data?.unavailable_reason === "detached_head"
                  ? "Detached HEAD: select a branch to find its pull request."
                  : github.data?.auth === "none"
                    ? "GitHub authentication is unavailable on this host. Authenticate gh there or configure a GitHub token."
                    : github.data?.errors.length
                      ? "GitHub could not check this branch. Check repository access and retry."
                      : "No open pull request for this branch."}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center">
          {pr && (
            <>
              {sessionId && (
                <ActionHelp label="Attach branch pull request to session">
                  <button
                    type="button"
                    aria-label="Attach branch pull request to session"
                    data-testid="session-inspector-attach-branch-pr"
                    onClick={() =>
                      association.mutate({
                        id: sessionId,
                        association: { target: { kind: "github_pr", url: pr.url } },
                      })
                    }
                    disabled={association.isPending}
                    className={inspectorIconAction}
                  >
                    <Link2 size={15} aria-hidden="true" />
                  </button>
                </ActionHelp>
              )}
              <ActionHelp label="Review diff">
                <button
                  type="button"
                  aria-label="Review diff"
                  data-testid="session-inspector-review-pr"
                  onClick={() =>
                    setParams(
                      (current) =>
                        pullRequestReviewParams(current, { terminalId: git.id, number: pr.number }),
                      { replace: true },
                    )
                  }
                  className={inspectorIconAction}
                >
                  <FileDiff size={15} aria-hidden="true" />
                </button>
              </ActionHelp>
              <ActionHelp label="Open on GitHub">
                <a
                  aria-label="Open on GitHub"
                  data-testid="session-inspector-open-pr"
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className={inspectorIconAction}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                </a>
              </ActionHelp>
            </>
          )}
          {!github.isPending && (
            <ActionHelp label={github.error ? "Retry pull request lookup" : "Refresh pull request"}>
              <button
                type="button"
                data-testid="session-inspector-pr-refresh"
                aria-label={github.error ? "Retry pull request lookup" : "Refresh pull request"}
                disabled={github.isFetching}
                onClick={() => void github.refetch()}
                className={inspectorIconAction}
              >
                <RefreshCw
                  size={14}
                  aria-hidden="true"
                  className={github.isFetching ? "motion-safe:animate-spin" : undefined}
                />
              </button>
            </ActionHelp>
          )}
        </div>
      </section>
    </>
  );
}
