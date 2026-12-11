import { githubPullReference } from "@orc/core/github-sync";
import type { Monitor } from "@orc/core/monitors";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { formatRelative } from "@/lib/relative-time";

const queryKeyFor = (sessionId: string) => ["sessions", sessionId, "monitors"];

export function useSessionWatches(sessionId: string) {
  const { data, isError } = useQuery({
    queryKey: queryKeyFor(sessionId),
    queryFn: ({ signal }) => api.monitors.list(sessionId, signal),
    refetchInterval: 15_000,
    retry: false,
  });
  return {
    watches: data?.monitors.filter(({ state }) => state === "active" || state === "paused") ?? [],
    isError,
  };
}

function watchName({ source, label }: Monitor) {
  if (source.kind === "github_pr") {
    const pull = githubPullReference(source.url);
    return pull ? `${pull.repo} #${pull.number}` : source.url;
  }
  if (source.kind === "background_job") return `Command · ${label || source.job_id}`;
  return `Job · ${label || source.run_id}`;
}

export function WatchRow({ watch, sessionId }: { watch: Monitor; sessionId: string }) {
  const client = useQueryClient();
  const queryKey = queryKeyFor(sessionId);
  const clear = useMutation({
    mutationFn: api.monitors.clear,
    onSuccess: async (_, id) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(
        queryKey,
        (current: { monitors: Monitor[] } | undefined) =>
          current && { monitors: current.monitors.filter((watch) => watch.id !== id) },
      );
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
    retry: false,
  });
  const name = watchName(watch);
  const overdue =
    watch.state === "active" &&
    watch.next_check_at !== null &&
    Date.now() > (watch.next_check_at + watch.interval_secs) * 1000;
  const warning = watch.last_error || (overdue ? "Watch update overdue" : null);
  return (
    <li
      className="flex items-center gap-2 border-b border-border py-1 last:border-0"
      data-testid="session-watch"
    >
      <div className="min-w-0 flex-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        <p className="text-[13px] text-foreground">{name}</p>
        <p data-testid="session-watch-state">
          {watch.state === "active" ? "Watching" : "Paused"}
          {" · "}
          {watch.delivery === "queue" ? "Queue" : "Inbox"}
          {watch.last_check_at != null && (
            <> · Last check {formatRelative(watch.last_check_at * 1000)}</>
          )}
        </p>
        {clear.isError ? (
          <p role="alert" className="text-error">
            Could not clear watch. Try again.
          </p>
        ) : warning ? (
          <p data-testid="session-watch-warning" className="text-warning">
            {warning}
          </p>
        ) : null}
      </div>
      <ActionHelp label="Clear watch" description="Stop updates and leave the source unchanged.">
        <button
          type="button"
          aria-label={`Clear watch for ${name}`}
          data-testid="session-watch-clear"
          disabled={clear.isPending}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-high hover:text-foreground focus-visible:outline focus-visible:outline-primary disabled:opacity-50 max-sm:size-11 pointer-coarse:size-11"
          onClick={() => clear.mutate(watch.id)}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </ActionHelp>
    </li>
  );
}
