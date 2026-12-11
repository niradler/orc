import type { Monitor, MonitorCreate, MonitorSource } from "@orc/core/monitors";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { formatRelative } from "@/lib/relative-time";

type PullEvent = Extract<MonitorSource, { kind: "github_pr" }>["events"][number];
type Control = Parameters<typeof api.monitors.control>[1];
const labels: Record<PullEvent, string> = {
  checks_failed: "Failed checks",
  review: "Reviews",
  conflict: "Conflicts",
  closed: "Merged or closed",
};
const allEvents = Object.keys(labels) as PullEvent[];
const statusLabels: Record<Monitor["state"], string> = {
  active: "Watching",
  paused: "Paused",
  fired: "Ended",
  expired: "Expired",
  stopped: "Watch",
};
const touch = "max-sm:min-h-11 pointer-coarse:min-h-11";
const key = (sessionId: string) => ["sessions", sessionId, "monitors"];

function eventSummary(event: string, url: string) {
  const prefix = `${url} @ `;
  if (!event.startsWith(prefix)) return event;
  return event.slice(prefix.length).replace(/^([0-9a-f]{7})[0-9a-f]{33} — /i, "$1 · ");
}

export function usePullWatches(sessionId: string, enabled: boolean, canWake: boolean) {
  const { data, isError, isPending, isFetching, refetch } = useQuery({
    queryKey: key(sessionId),
    queryFn: ({ signal }) => api.monitors.list(sessionId, signal),
    enabled,
    refetchInterval: 15_000,
    retry: false,
  });
  return { data, isError, isPending, isFetching, refetch, sessionId, canWake };
}

export function PullWatch({
  watches,
  url,
  closed,
}: {
  watches: ReturnType<typeof usePullWatches>;
  url: string;
  closed: boolean;
}) {
  const { sessionId, canWake } = watches;
  const monitor = watches.data?.monitors.find(
    ({ source }) => source.kind === "github_pr" && source.url === url,
  );
  const active = monitor?.state === "active" || monitor?.state === "paused";
  const [expanded, setExpanded] = useState(false);
  const client = useQueryClient();
  const queryKey = key(sessionId);
  const change = useMutation({
    mutationFn: (input: MonitorCreate | { id: string; action: Control }) =>
      "action" in input ? api.monitors.control(input.id, input.action) : api.monitors.create(input),
    onSuccess: async ({ monitor: updated }) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(
        queryKey,
        (current: { monitors: Monitor[] } | undefined) =>
          current && {
            monitors: [updated, ...current.monitors.filter(({ id }) => id !== updated.id)],
          },
      );
      setExpanded(false);
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
    retry: false,
  });
  if (closed && !monitor) return null;
  const overdue =
    monitor?.state === "active" &&
    monitor.next_check_at !== null &&
    Date.now() > (monitor.next_check_at + monitor.interval_secs) * 1000;
  return (
    <>
      <Button
        data-testid="pull-watch-toggle"
        type="button"
        variant="ghost"
        size="sm"
        className={`ml-auto text-muted-foreground ${touch}`}
        aria-expanded={expanded}
        disabled={watches.isPending || change.isPending || (watches.isError && !monitor)}
        onClick={() => {
          change.reset();
          setExpanded(!expanded);
        }}
      >
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        {monitor ? statusLabels[monitor.state] : "Watch"}
      </Button>
      {active && (monitor.last_error || overdue) && (
        <p
          role="alert"
          data-testid="pull-watch-warning"
          className="w-full text-xs text-warning [overflow-wrap:anywhere]"
        >
          {monitor.last_error || "Watch update overdue"}
        </p>
      )}
      {expanded && (
        <div
          className="w-full space-y-1 py-1 text-xs [overflow-wrap:anywhere]"
          data-testid="pull-watch-settings"
        >
          {monitor && (
            <div className="space-y-1 text-muted-foreground">
              <p data-testid="pull-watch-state">
                {monitor.state === "stopped" && "Stopped · "}
                {monitor.delivery === "wake" ? "Wake session" : "Inbox"}
                {monitor.last_check_at != null && (
                  <> · Last check {formatRelative(monitor.last_check_at * 1000)}</>
                )}
              </p>
              {monitor.last_event && (
                <p title={monitor.last_event} data-testid="pull-watch-event">
                  {eventSummary(monitor.last_event, url)}
                </p>
              )}
              {active && monitor.source.kind === "github_pr" && (
                <p>{monitor.source.events.map((event) => labels[event]).join(" · ")}</p>
              )}
            </div>
          )}
          {active ? (
            <div className="flex items-center gap-1">
              {([monitor.state === "active" ? "pause" : "resume", "stop"] as const).map(
                (action) => (
                  <Button
                    key={action}
                    type="button"
                    data-testid={`pull-watch-${action}`}
                    variant="ghost"
                    size="sm"
                    className={touch}
                    disabled={change.isPending}
                    onClick={() => change.mutate({ id: monitor.id, action })}
                  >
                    {action === "pause" ? "Pause" : action === "resume" ? "Resume" : "Stop"}
                  </Button>
                ),
              )}
            </div>
          ) : (
            !closed &&
            !watches.isError && (
              <WatchOptions
                sessionId={sessionId}
                canWake={canWake}
                url={url}
                pending={change.isPending}
                start={change.mutate}
              />
            )
          )}
          {change.error && (
            <p role="alert" data-testid="pull-watch-error" className="text-error">
              {change.error.message}
            </p>
          )}
        </div>
      )}
    </>
  );
}

function WatchOptions({
  sessionId,
  canWake,
  url,
  pending,
  start,
}: {
  sessionId: string;
  canWake: boolean;
  url: string;
  pending: boolean;
  start: (input: MonitorCreate) => void;
}) {
  const [events, setEvents] = useState(allEvents);
  const [wake, setWake] = useState(false);
  return (
    <fieldset disabled={pending}>
      <legend className="sr-only">Watch pull request</legend>
      <div className="flex items-center text-[13px] font-medium">
        Notify me about
        <HelpPopover label="PR watches" testId="pull-watch-help">
          ORC checks this PR in the background and sends alerts to your inbox by default. The watch
          ends when the PR merges or closes, or when the watch expires.
        </HelpPopover>
      </div>
      <div className="grid grid-cols-2 gap-x-2">
        {allEvents.map((event) => (
          <label key={event} className={`flex min-h-8 cursor-pointer items-center gap-2 ${touch}`}>
            <input
              type="checkbox"
              data-testid={`pull-watch-${event}`}
              checked={events.includes(event)}
              onChange={(e) =>
                setEvents(
                  e.target.checked ? [...events, event] : events.filter((item) => item !== event),
                )
              }
            />
            {labels[event]}
          </label>
        ))}
      </div>
      {canWake && (
        <label className={`flex min-h-8 cursor-pointer items-center gap-2 ${touch}`}>
          <input
            type="checkbox"
            data-testid="pull-watch-wake"
            checked={wake}
            onChange={(e) => setWake(e.target.checked)}
          />
          Wake session on updates
        </label>
      )}
      {canWake && wake && <p className="mb-1 text-warning">Updates can start a new agent turn.</p>}
      <Button
        data-testid="pull-watch-start"
        size="sm"
        className={touch}
        type="button"
        disabled={pending || !events.length}
        onClick={() =>
          start({
            session_id: sessionId,
            source: { kind: "github_pr", url, events },
            delivery: canWake && wake ? "wake" : "notify",
          })
        }
      >
        {pending ? "Starting…" : "Start watch"}
      </Button>
    </fieldset>
  );
}
