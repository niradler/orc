import { useQueries } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Inbox, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionHelp } from "@/components/ActionHelp";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useWaitingCount } from "@/hooks/usePeers";
import { type DesktopConnectionState, desktopBridge } from "@/lib/desktop-bridge";
import {
  checkOrc,
  lastSeen,
  listBrowserOrcs,
  type OrcServer,
  switchApiHost,
} from "@/lib/orc-servers";
import { formatRelative } from "@/lib/relative-time";
import { cn } from "@/lib/utils";

const row =
  "flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-highest focus-visible:bg-surface-highest";

function ago(value: string): string {
  const age = formatRelative(value);
  return age === "now" ? "just now" : `${age} ago`;
}

/** Shows which ORC this window is on and switches the whole app to another one. */
export function OrcMenu({
  status,
  state,
  compact,
  onNavigate,
}: {
  status: string;
  state: "online" | "offline" | "connecting";
  compact: boolean;
  onNavigate?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const waiting = useWaitingCount();
  const bridge = desktopBridge()?.connection;
  const [open, setOpen] = useState(false);
  const [desktop, setDesktop] = useState<DesktopConnectionState | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge.state().then(
      (next) => active && setDesktop(next),
      () => active && open && setError("Could not read the saved ORCs."),
    );
    return () => {
      active = false;
    };
  }, [bridge, open]);

  const remoteWindow = !!desktop && !desktop.editable;
  const servers: OrcServer[] = !bridge
    ? listBrowserOrcs()
    : !desktop
      ? []
      : remoteWindow
        ? [{ id: "remote", label: new URL(desktop.url).host, current: true }]
        : [
            { id: "local", label: "This computer", current: true },
            ...(desktop.servers ?? []).map(({ id, label }) => ({ id, label, current: false })),
          ];
  const current = servers.find((server) => server.current);
  const checks = useQueries({
    queries: servers.map((server) => ({
      queryKey: ["orc-servers", server.id],
      queryFn: () => checkOrc(server, bridge),
      enabled: open,
      refetchInterval: 30_000,
      staleTime: 0,
      retry: false,
    })),
  });

  const close = () => {
    setOpen(false);
    onNavigate?.();
  };

  async function choose(server: OrcServer): Promise<void> {
    if (server.current) {
      setOpen(false);
      return;
    }
    setError("");
    if (!bridge) {
      close();
      navigate("/");
      if (server.host) switchApiHost(server.host);
      return;
    }
    try {
      await bridge.use(server.id);
      close();
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : "Could not switch.";
      if (!text.includes("cancelled")) setError(text);
    }
  }

  function connect(): void {
    close();
    if (remoteWindow) void bridge?.openLocalSettings();
    else navigate("/settings?settingsSection=connect");
  }

  const trigger = (
    <PopoverTrigger asChild>
      <button
        type="button"
        data-testid="workspace-connection-status"
        aria-label={`${current?.label ?? "ORC"}: ${status}. Switch ORC`}
        className={cn(
          "flex min-h-9 items-center gap-2 rounded-lg text-sm text-outline transition-colors hover:bg-surface hover:text-on-surface max-lg:min-h-11 pointer-coarse:min-h-11",
          compact ? "size-9 justify-center max-lg:size-11 pointer-coarse:size-11" : "w-full px-3",
        )}
      >
        <span
          className={cn(
            "size-2 shrink-0 rounded-full",
            state === "offline" ? "bg-error" : state === "online" ? "bg-secondary" : "bg-outline",
          )}
        >
          <span className="sr-only">{status}</span>
        </span>
        {!compact && (
          <>
            <span className="min-w-0 flex-1 truncate text-left">{current?.label}</span>
            {waiting > 0 && (
              <span className="shrink-0 text-xs text-tertiary">{waiting} waiting</span>
            )}
            <ChevronsUpDown aria-hidden className="size-3.5 shrink-0" />
          </>
        )}
      </button>
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {compact ? <ActionHelp label="Switch ORC">{trigger}</ActionHelp> : trigger}
      <PopoverContent
        side="top"
        align="start"
        className="w-72 p-1.5"
        aria-label="ORCs"
        data-testid="workspace-connection-status-content"
      >
        <ul>
          {servers.map((server, index) => {
            const check = checks[index]?.data;
            const seen = lastSeen(server.id);
            const detail = server.current
              ? status.replace(" (local)", "")
              : !check
                ? "Checking…"
                : check.status === "ready"
                  ? "Online"
                  : check.status === "sign_in_required"
                    ? "Sign-in needed"
                    : seen
                      ? `No answer, seen ${ago(seen)}`
                      : "No answer";
            const online = server.current ? state === "online" : check?.status === "ready";
            const signIn = !server.current && check?.status === "sign_in_required";
            return (
              <li key={server.id}>
                <button
                  type="button"
                  className={row}
                  aria-current={server.current ? "true" : undefined}
                  data-testid={`orc-menu-${server.id}`}
                  onClick={() => void choose(server)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      online ? "bg-secondary" : signIn ? "bg-tertiary" : "bg-outline",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{server.label}</span>
                    <span className="block truncate text-xs text-outline">
                      {server.address ? `${detail} · ${server.address}` : detail}
                    </span>
                  </span>
                  {check?.status === "ready" && check.needsYou > 0 && (
                    <span className="shrink-0 text-xs text-tertiary">
                      {check.needsYou} need you
                    </span>
                  )}
                  {server.current && <Check aria-hidden className="size-4 shrink-0" />}
                </button>
              </li>
            );
          })}
        </ul>
        {error && (
          <p role="alert" className="px-2 py-1 text-sm text-error">
            {error}
          </p>
        )}
        <div className="mt-1 border-t border-border pt-1">
          {waiting > 0 && (
            <button
              type="button"
              className={row}
              data-testid="orc-menu-waiting"
              onClick={() => {
                close();
                navigate("/settings?settingsSection=connect");
              }}
            >
              <Inbox aria-hidden className="size-4 shrink-0" />
              Waiting for you · {waiting}
            </button>
          )}
          {remoteWindow && bridge?.menu ? (
            <button
              type="button"
              className={row}
              data-testid="orc-menu-native"
              onClick={() => {
                close();
                void bridge.menu?.();
              }}
            >
              <ChevronsUpDown aria-hidden className="size-4" />
              Switch ORC…
            </button>
          ) : (
            <button type="button" className={row} data-testid="orc-menu-connect" onClick={connect}>
              <Plus aria-hidden className="size-4" />
              {remoteWindow ? "Switch or connect an ORC" : "Connect an ORC"}
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
