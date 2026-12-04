import { displayPath } from "@orc/core/display-path";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Terminal } from "@/api/client";
import { CiStatus, prStateLabel, prStateTone } from "@/components/GithubPullStatus";
import { SessionActions } from "@/components/SessionActions";
import type { SessionContext } from "@/components/SessionHome";
import { Button } from "@/components/ui/button";
import {
  useWorkspaceByPath,
  workspacePortRange,
  workspaceSetupLabel,
} from "@/components/WorkspaceStatus";
import type { SessionHomeNav } from "@/hooks/useSessionHome";
import { fileChangeState } from "@/lib/git-status";
import { scratchpadPath } from "@/lib/scratchpad-routes";
import { pullRequestReviewParams } from "@/lib/session-home";
import { useTerminals } from "@/lib/terminals";
import { cn } from "@/lib/utils";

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
        <InspectorArtifacts key={artifactSessionId} sessionId={artifactSessionId} />
      )}
      <OverviewBody context={context} home={home} />
    </>
  );
}

function ArtifactLinks({
  label,
  kind,
  items,
}: {
  label: string;
  kind: string;
  items: { href: string; title: string; githubIssue?: string | null; source?: "orc" | "github" }[];
}) {
  if (items.length === 0) return null;
  const linkClass =
    "flex min-h-8 items-center gap-1.5 break-words rounded-md px-2 py-1 text-[13px] text-primary [overflow-wrap:anywhere] hover:underline max-sm:min-h-11 pointer-coarse:min-h-11";
  const linkTestId = `session-inspector-${kind}-link`;
  return (
    <details className="group" data-testid={`session-inspector-${kind}`}>
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 text-[13px] hover:bg-surface-high focus-visible:outline focus-visible:outline-primary max-sm:min-h-11 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-muted-foreground group-open:rotate-90"
        />
        <span>{label}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{items.length}</span>
      </summary>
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
            {item.githubIssue && (
              <a
                href={item.githubIssue}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${item.title} on GitHub`}
                title="Open issue on GitHub"
                data-testid="session-inspector-task-github-link"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-high hover:text-foreground max-sm:size-11 pointer-coarse:size-11"
              >
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

function InspectorArtifacts({ sessionId }: { sessionId: string }) {
  const { data, error, refetch } = useQuery({
    queryKey: ["sessions", "artifacts", sessionId],
    queryFn: () => api.sessions.artifacts(sessionId),
    refetchInterval: 10_000,
    retry: false,
  });
  if (error && !data) {
    return (
      <div className="flex items-center justify-between gap-2 px-3 text-xs">
        <span role="alert" className="text-error">
          Could not load session links.
        </span>
        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!data || (!data.scratchpads.length && !data.tasks.length)) return null;
  return (
    <nav aria-label="Session links" className="px-3 pt-2" data-testid="session-inspector-artifacts">
      <ArtifactLinks
        label="Scratchpads"
        kind="scratchpads"
        items={data.scratchpads.map(({ id, title }) => ({ href: scratchpadPath(id), title }))}
      />
      <ArtifactLinks
        label="Tasks"
        kind="tasks"
        items={data.tasks.map(({ id, title, github_issue, source }) => ({
          source,
          href: `/tasks/${id}`,
          title,
          githubIssue: github_issue,
        }))}
      />
    </nav>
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
      className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface p-3 text-xs"
    >
      <SessionActions session={session} />
    </section>
  );
}

function OverviewBody({ context, home }: { context: SessionContext; home: SessionHomeNav }) {
  const git = context.gitCheckout;
  const [, setParams] = useSearchParams();
  const { status, github, branch, pr } = useInspectorGit(git);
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
          <OverviewRow label="Host" testId="session-inspector-host">
            {context.host ?? "local"}
          </OverviewRow>
          <OverviewRow label="Folder" testId="session-inspector-folder">
            {folder}
          </OverviewRow>
        </dl>
      </div>
    );
  return (
    <div className="space-y-4 p-3" data-testid="session-inspector-overview">
      <section className="rounded-lg border border-border bg-surface p-3">
        <div className="flex items-start gap-2.5">
          <GitBranch
            size={17}
            className="mt-0.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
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
              className="mt-0.5 truncate text-xs text-muted-foreground"
              title={folder || undefined}
            >
              {folder}
              {context.host ? ` · ${context.host}` : ""}
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="session-inspector-changes"
            onClick={() => home.go({ inspector: "diff" }, { replace: true })}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-surface-highest px-3 text-[13px] hover:bg-surface-high"
          >
            {files.length} {files.length === 1 ? "file" : "files"} changed
            <ChevronRight size={13} aria-hidden="true" className="text-muted-foreground" />
          </button>
          {staged > 0 && <span className="text-xs text-muted-foreground">{staged} staged</span>}
          {conflicts > 0 && <span className="text-xs text-error">{conflicts} conflicts</span>}
        </div>
      </section>
      <section
        className="rounded-lg border border-border bg-surface p-3"
        data-testid="session-inspector-pull-request-card"
      >
        <div className="flex items-start gap-2.5">
          <GitPullRequest
            size={17}
            className="mt-0.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            {github.isPending ? (
              <p className="text-sm text-muted-foreground">Checking pull requests…</p>
            ) : github.error ? (
              <>
                <p role="alert" className="text-sm text-error">
                  Could not check pull requests: {github.error.message}
                </p>
                <button
                  type="button"
                  onClick={() => void github.refetch()}
                  className="mt-2 inline-flex min-h-9 items-center rounded-md border border-control-border px-3 text-[13px] hover:bg-surface"
                >
                  Retry
                </button>
              </>
            ) : pr ? (
              <>
                <p
                  data-testid="session-inspector-pull-request"
                  className="text-[13px] font-medium leading-snug"
                >
                  <span className="font-normal text-muted-foreground">{pr.repo} · </span>#
                  {pr.number} {pr.title}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span
                    data-testid="session-inspector-pr-state"
                    className={cn("text-xs", prStateTone(pr.state))}
                  >
                    {prStateLabel(pr.state)}
                  </span>
                  {pr.ci && <CiStatus ci={pr.ci} />}
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="session-inspector-review-pr"
                    onClick={() =>
                      setParams(
                        (current) =>
                          pullRequestReviewParams(current, {
                            terminalId: git.id,
                            number: pr.number,
                          }),
                        { replace: true },
                      )
                    }
                    className="inline-flex min-h-9 items-center rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground"
                  >
                    Review diff
                  </button>
                  <a
                    data-testid="session-inspector-open-pr"
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-control-border px-3 text-[13px] hover:bg-surface"
                  >
                    Open on GitHub
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                </div>
              </>
            ) : (
              <p
                data-testid="session-inspector-pull-request-status"
                className="text-sm text-muted-foreground"
              >
                {github.data?.unavailable_reason === "no_remote"
                  ? "This checkout has no GitHub origin remote."
                  : github.data?.unavailable_reason === "detached_head"
                    ? "Detached HEAD: select a branch to find its pull request."
                    : github.data?.auth === "none"
                      ? "GitHub authentication is unavailable on this host. Authenticate gh there or configure a GitHub token."
                      : "No open pull request for this branch."}
              </p>
            )}
          </div>
          {!github.isPending && !github.error && (
            <button
              type="button"
              data-testid="session-inspector-pr-refresh"
              aria-label="Refresh pull request"
              title="Refresh pull request"
              disabled={github.isFetching}
              onClick={() => void github.refetch()}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface hover:text-foreground pointer-coarse:size-11"
            >
              <RefreshCw
                size={14}
                aria-hidden="true"
                className={github.isFetching ? "motion-safe:animate-spin" : undefined}
              />
            </button>
          )}
        </div>
      </section>
      <dl className="space-y-3 px-1 text-sm">
        <OverviewRow label="Host" testId="session-inspector-host">
          {context.host ?? "local"}
        </OverviewRow>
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
