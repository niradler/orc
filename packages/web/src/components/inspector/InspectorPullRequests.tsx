import { GithubPullUrlSchema, githubPullReference } from "@orc/core/github-sync";
import type { LinkedPullStatus } from "@orc/sdk/types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, ExternalLink, FileDiff, RefreshCw, Unlink } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { CiStatus, prStateLabel, prStateTone } from "@/components/GithubPullStatus";
import { PullReviewPanel } from "@/components/terminals/PullReviewPanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SessionHomeNav } from "@/hooks/useSessionHome";
import { useSessionAssociation } from "@/hooks/useSessions";
import { PullWatch, usePullWatches } from "./PullWatch";

const decisionLabel: Record<NonNullable<LinkedPullStatus["decision"]>, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

const actionClass =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-high hover:text-foreground focus-visible:outline focus-visible:outline-primary disabled:opacity-50 max-sm:size-11 pointer-coarse:size-11";

function usePullStatus(sessionId: string, url: string | undefined) {
  const client = useQueryClient();
  const queryKey = useMemo(() => ["sessions", sessionId, "pull-status", url], [sessionId, url]);
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    function handleVisibility() {
      const active = document.visibilityState === "visible";
      setVisible(active);
      if (!active) void client.cancelQueries({ queryKey, exact: true });
    }
    handleVisibility();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [client, queryKey]);
  return useQuery({
    queryKey,
    queryFn: ({ signal }) => api.sessions.pullStatus(sessionId, url ?? "", signal),
    enabled: !!url && visible,
    refetchInterval: ({ state }) =>
      visible && state.data?.state !== "closed" && state.data?.state !== "merged" ? 5_000 : false,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
    retry: false,
  });
}

function PullRow({
  sessionId,
  url,
  home,
  watches,
}: {
  sessionId: string;
  url: string;
  home: SessionHomeNav;
  watches: ReturnType<typeof usePullWatches>;
}) {
  const status = usePullStatus(sessionId, url);
  const association = useSessionAssociation();
  const pull = githubPullReference(url);
  if (!pull) return null;
  const data = status.data;
  return (
    <li className="border-b border-border py-2 last:border-0" data-testid="session-linked-pr">
      <p className="break-words text-[13px] font-medium [overflow-wrap:anywhere]">
        {pull.repo} #{pull.number}
        {data && <> · {data.title}</>}
      </p>
      {data && (
        <>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span className={prStateTone(data.state)}>{prStateLabel(data.state)}</span>
            <CiStatus ci={data.ci} />
            <span>{data.decision ? decisionLabel[data.decision] : "No review decision"}</span>
          </div>
          <p className="mt-1 break-all font-mono text-xs text-muted-foreground" title={data.head}>
            {data.branch} · {data.head.slice(0, 7)}
          </p>
        </>
      )}
      {status.isPending && <p className="text-xs text-muted-foreground">Checking GitHub…</p>}
      {status.error && (
        <p role="status" className="mt-1 break-words text-xs text-warning">
          {data ? "Showing last known status. " : ""}
          {status.error.message}
        </p>
      )}
      {association.error && (
        <p role="alert" className="text-xs text-error">
          {association.error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center">
        <ActionHelp label="Review pull request">
          <button
            type="button"
            aria-label={`Review pull request #${pull.number}`}
            className={actionClass}
            onClick={() => home.go({ inspector: "diff", linkedPull: pull.url })}
          >
            <FileDiff size={15} aria-hidden="true" />
          </button>
        </ActionHelp>
        <ActionHelp label="Open on GitHub">
          <a
            aria-label={`Open pull request #${pull.number} on GitHub`}
            className={actionClass}
            href={pull.url}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        </ActionHelp>
        <ActionHelp label="Refresh status">
          <button
            type="button"
            aria-label={`Refresh pull request #${pull.number}`}
            className={actionClass}
            disabled={status.isFetching}
            onClick={() => void status.refetch()}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </ActionHelp>
        <ActionHelp label="Detach pull request">
          <button
            type="button"
            aria-label={`Detach pull request #${pull.number}`}
            className={actionClass}
            disabled={association.isPending}
            onClick={() =>
              association.mutate({
                id: sessionId,
                association: { action: "detach", target: { kind: "github_pr", url: pull.url } },
              })
            }
          >
            <Unlink size={14} aria-hidden="true" />
          </button>
        </ActionHelp>
        <PullWatch
          watches={watches}
          url={pull.url}
          closed={data?.state === "closed" || data?.state === "merged"}
        />
      </div>
    </li>
  );
}

export function InspectorPullRequests({
  sessionId,
  canWake,
  pulls,
  home,
}: {
  sessionId: string;
  canWake: boolean;
  pulls: { url: string }[];
  home: SessionHomeNav;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? pulls.length > 0;
  const watches = usePullWatches(sessionId, open && pulls.length > 0, canWake);
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState("");
  const [invalid, setInvalid] = useState(false);
  const association = useSessionAssociation();
  function attach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = GithubPullUrlSchema.safeParse(url);
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    association.mutate(
      { id: sessionId, association: { target: { kind: "github_pr", url: parsed.data } } },
      {
        onSuccess: () => {
          setUrl("");
          setAdding(false);
          setExpanded(true);
        },
      },
    );
  }
  return (
    <section data-testid="session-inspector-linked-prs">
      <button
        type="button"
        data-testid="session-inspector-linked-prs-toggle"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        className="flex w-full min-h-8 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-surface-high focus-visible:outline focus-visible:outline-primary max-sm:min-h-11 pointer-coarse:min-h-11"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={
            open ? "shrink-0 rotate-90 text-muted-foreground" : "shrink-0 text-muted-foreground"
          }
        />
        <span>Pull requests</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{pulls.length}</span>
      </button>
      {open && (
        <div className="pl-6 pr-2">
          {watches.isError && pulls.length > 0 && (
            <div className="flex items-center justify-between text-xs text-warning">
              <span data-testid="pull-watch-unavailable">Watch status unavailable</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-sm:min-h-11 pointer-coarse:min-h-11"
                data-testid="pull-watch-retry"
                disabled={watches.isFetching}
                onClick={() => void watches.refetch()}
              >
                Retry
              </Button>
            </div>
          )}
          {pulls.length > 0 && (
            <ul>
              {pulls.map(({ url }) => (
                <PullRow key={url} sessionId={sessionId} url={url} home={home} watches={watches} />
              ))}
            </ul>
          )}
          {adding ? (
            <form onSubmit={attach} className="flex flex-col gap-2 py-2">
              <Input
                aria-label="GitHub pull request URL"
                className="min-w-0 max-sm:min-h-11 max-sm:text-base"
                type="url"
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setInvalid(false);
                }}
                required
              />
              <div className="flex flex-wrap gap-1">
                <Button
                  type="submit"
                  size="sm"
                  disabled={association.isPending}
                  className="max-sm:min-h-11"
                >
                  Attach
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setAdding(false)}
                  className="max-sm:min-h-11"
                >
                  Cancel
                </Button>
              </div>
              {invalid && (
                <p role="alert" className="text-xs text-error">
                  Enter a GitHub pull request URL.
                </p>
              )}
              {association.error && (
                <p role="alert" className="text-xs text-error">
                  {association.error.message}
                </p>
              )}
            </form>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-sm:min-h-11 pointer-coarse:min-h-11"
              onClick={() => setAdding(true)}
            >
              Attach pull request
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function LinkedPullReview({
  sessionId,
  url,
  home,
}: {
  sessionId: string;
  url: string;
  home: SessionHomeNav;
}) {
  const pull = githubPullReference(url);
  const status = usePullStatus(sessionId, pull?.url);
  return (
    <div className="inspector-host flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center px-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-sm:min-h-11 pointer-coarse:min-h-11"
          onClick={() => home.go({ inspector: "overview" })}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Overview
        </Button>
        {pull && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{pull.repo}</span>
        )}
      </div>
      {pull ? (
        <PullReviewPanel
          active
          linked={{ sessionId, url: pull.url }}
          number={pull.number}
          refreshStatus={() => void status.refetch()}
          {...(status.data && !status.isError ? { checks: status.data } : {})}
        />
      ) : (
        <p role="alert" className="px-3 text-sm text-error">
          Invalid GitHub pull request link.
        </p>
      )}
    </div>
  );
}
