import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Copy, ExternalLink, Plus, Square } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const actionClass =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-high hover:text-foreground focus-visible:outline focus-visible:outline-primary disabled:opacity-50 max-sm:size-11 pointer-coarse:size-11";

export function InspectorPorts({ sessionId }: { sessionId: string }) {
  const formId = useId();
  const client = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [port, setPort] = useState("");
  const [ttl, setTtl] = useState("60");
  const [mode, setMode] = useState<"hostname" | "path">();
  const [copyError, setCopyError] = useState("");
  const key = ["port-forwards", sessionId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.proxies.list(sessionId),
    refetchInterval: 5000,
    retry: false,
  });
  const capabilities = query.data?.capabilities;
  const selectedMode = mode ?? (capabilities?.hostname_available ? "hostname" : "path");
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const create = useMutation({
    mutationFn: () =>
      api.proxies.create(sessionId, {
        port: Number(port),
        mode: selectedMode,
        ttl_minutes: Number(ttl),
      }),
    onSuccess: async () => {
      setEditing(false);
      setPort("");
      await refresh();
    },
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.proxies.stop(sessionId, id),
    onSuccess: refresh,
  });

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    create.mutate();
  }

  return (
    <section
      className="w-full border-t border-border py-2 text-left"
      data-testid="inspector-ports"
      aria-label="Ports"
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={`${formId}-body`}
          onClick={() => setExpanded(!expanded)}
          className="flex min-h-8 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-surface-high focus-visible:outline focus-visible:outline-primary max-sm:min-h-11 pointer-coarse:min-h-11"
          data-testid="inspector-ports-toggle"
        >
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={`text-muted-foreground ${expanded ? "rotate-90" : ""}`}
          />
          <span>Ports</span>
        </button>
        <ActionHelp label="Forward a port">
          <button
            type="button"
            className={actionClass}
            aria-label="Forward a port"
            data-testid="inspector-ports-add"
            disabled={!capabilities?.enabled}
            onClick={() => {
              create.reset();
              setTtl(String(Math.min(60, capabilities?.max_ttl_minutes ?? 60)));
              setExpanded(true);
              setEditing(true);
            }}
          >
            <Plus size={14} />
          </button>
        </ActionHelp>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {query.data?.forwards.length ?? 0}
        </span>
        <HelpPopover label="Port forwarding" testId="inspector-ports-help">
          Hostname mode keeps normal app routes and needs wildcard ingress. Path mode requires the
          app's base path and trusts its scripts on the ORC origin. Forwards expire; stopping a
          forward leaves the dev server running.
        </HelpPopover>
      </div>
      {expanded && (
        <div id={`${formId}-body`} className="space-y-2 px-2 pt-2">
          {query.isPending && <p className="text-xs text-muted-foreground">Loading ports…</p>}
          {query.error && (
            <p className="text-xs text-destructive" role="alert">
              {query.error.message}
            </p>
          )}
          {capabilities?.reason && (
            <p className="text-xs text-muted-foreground" data-testid="inspector-ports-disabled">
              {capabilities.reason}{" "}
              <Link
                to="/settings?settingsSection=port-proxy"
                className="underline"
                data-testid="inspector-ports-settings"
              >
                Open settings
              </Link>
            </p>
          )}
          {capabilities?.enabled && query.data?.forwards.length === 0 && !editing && (
            <p className="text-xs text-muted-foreground">No forwarded ports.</p>
          )}
          {editing && (
            <form onSubmit={submit} className="space-y-2" data-testid="inspector-ports-form">
              <label className="block text-xs" htmlFor={`${formId}-port`}>
                Port
                <Input
                  id={`${formId}-port`}
                  className="mt-1 h-9 text-sm max-sm:h-11 max-sm:text-base"
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  data-testid="inspector-ports-port"
                />
              </label>
              <label className="block text-xs" htmlFor={`${formId}-mode`}>
                Routing
                <select
                  id={`${formId}-mode`}
                  className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-sm max-sm:h-11 max-sm:text-base"
                  value={selectedMode}
                  onChange={(event) => setMode(event.target.value as "hostname" | "path")}
                  data-testid="inspector-ports-mode"
                >
                  <option value="hostname" disabled={!capabilities?.hostname_available}>
                    Hostname{!capabilities?.hostname_available ? " — needs wildcard setup" : ""}
                  </option>
                  <option value="path">URL path</option>
                </select>
              </label>
              <label className="block text-xs" htmlFor={`${formId}-ttl`}>
                TTL (minutes)
                <Input
                  id={`${formId}-ttl`}
                  className="mt-1 h-9 text-sm max-sm:h-11 max-sm:text-base"
                  type="number"
                  min={1}
                  max={capabilities?.max_ttl_minutes ?? 60}
                  required
                  value={ttl}
                  onChange={(event) => setTtl(event.target.value)}
                  data-testid="inspector-ports-ttl"
                />
              </label>
              {selectedMode === "path" && (
                <p className="text-xs text-muted-foreground">
                  Requires the app's proxy base path. Trusted apps only.
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    create.isPending ||
                    !capabilities?.enabled ||
                    (selectedMode === "hostname" && !capabilities.hostname_available)
                  }
                  data-testid="inspector-ports-forward"
                >
                  {create.isPending ? "Forwarding…" : "Forward"}
                </Button>
              </div>
            </form>
          )}
          <ul className="space-y-1">
            {query.data?.forwards.map((forward) => (
              <li
                key={forward.id}
                className="flex min-w-0 items-center gap-1"
                data-testid="inspector-port-row"
                data-forward-id={forward.id}
              >
                <div className="min-w-0 flex-1">
                  <a
                    className="text-sm text-primary hover:underline"
                    href={forward.launch_url}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="inspector-port-link"
                  >
                    :{forward.port}
                  </a>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {forward.mode === "hostname" ? "Hostname" : "URL path"}
                  </span>
                  <p className="text-xs text-muted-foreground">
                    Until{" "}
                    {new Date(forward.expires_at * 1000).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </p>
                </div>
                <ActionHelp label="Open preview">
                  <a
                    className={actionClass}
                    href={forward.launch_url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Open preview"
                    data-testid="inspector-port-open"
                  >
                    <ExternalLink size={14} />
                  </a>
                </ActionHelp>
                <ActionHelp label="Copy preview link">
                  <button
                    type="button"
                    className={actionClass}
                    aria-label="Copy preview link"
                    data-testid="inspector-port-copy"
                    onClick={() => {
                      setCopyError("");
                      void navigator.clipboard
                        .writeText(forward.launch_url)
                        .catch(() =>
                          setCopyError(
                            "Could not copy link. Open the preview to copy its address.",
                          ),
                        );
                    }}
                  >
                    <Copy size={14} />
                  </button>
                </ActionHelp>
                <ActionHelp label="Stop forwarding">
                  <button
                    type="button"
                    className={actionClass}
                    disabled={stop.isPending}
                    aria-label="Stop forwarding"
                    data-testid="inspector-port-stop"
                    onClick={() => stop.mutate(forward.id)}
                  >
                    <Square size={14} />
                  </button>
                </ActionHelp>
              </li>
            ))}
          </ul>
          {(create.error || stop.error || copyError) && (
            <p
              role="alert"
              className="text-xs text-destructive"
              data-testid="inspector-ports-error"
            >
              {create.error?.message ?? stop.error?.message ?? copyError}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
