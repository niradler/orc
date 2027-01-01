import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, getApiUrl } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MovesInbox } from "@/components/connect/MovesInbox";
import { HelpPopover } from "@/components/HelpPopover";
import { HostsSettings, ServersSettings } from "@/components/HostsSettings";
import { TeamSettingsPanel } from "@/components/TeamSettings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText, usePeers, useRefreshPeers } from "@/hooks/usePeers";
import { isDesktopShell } from "@/lib/api-hosts";
import { forgetPeerHost, openPeer, viewingPeer } from "@/lib/orc-servers";
import { formatRelative } from "@/lib/relative-time";
import { cn } from "@/lib/utils";

type PeerList = Awaited<ReturnType<typeof api.peers.list>>;
type Peer = PeerList["peers"][number];
type Access = Peer["access"];

const ACCESS: { id: Access; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "chosen", label: "Chosen projects" },
  { id: "everything", label: "Everything" },
];
const touch = "min-h-11 md:min-h-8";

const ago = (seconds: number): string => {
  const age = formatRelative(seconds * 1000);
  return age === "now" ? "just now" : `${age} ago`;
};

function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testId: string;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className="text-sm">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label
            key={option.id}
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm md:min-h-9",
              value === option.id ? "border-focus bg-surface-highest" : "border-border",
            )}
          >
            <input
              type="radio"
              name={testId}
              data-testid={`${testId}-${option.id}`}
              checked={value === option.id}
              onChange={() => onChange(option.id)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function CodePanel({ onClose }: { onClose: () => void }) {
  const refresh = useRefreshPeers();
  const [code, setCode] = useState<{ code: string; expires: number } | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());
  const { data } = usePeers();
  const [before] = useState(() => new Set(data?.peers.map((peer) => peer.id)));
  const added = data?.peers.find((peer) => !before.has(peer.id));
  const left = code ? Math.max(0, Math.ceil((code.expires * 1000 - now) / 60_000)) : 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: one code per opening
  useEffect(() => {
    api.peers.code().then(setCode, (cause: unknown) => setError(errorText(cause)));
    const timer = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, []);

  const used = useRef(false);
  useEffect(() => {
    if (added) used.current = true;
    else if (used.current) onClose();
  }, [added, onClose]);

  function close(): void {
    if (code && !added) void api.peers.cancelCode().catch(() => undefined);
    onClose();
  }

  return (
    <div className="space-y-3 rounded-md border border-border p-4" data-testid="connect-code">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm">
          {added ? (
            <>
              <strong>{added.name}</strong> is connected. Choose below what it can do here.
            </>
          ) : (
            "On the other ORC, open Settings → Connect → Connect an ORC and type this code."
          )}
        </p>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close code"
          className="size-11 shrink-0 md:size-8"
          onClick={close}
        >
          <X className="size-4" />
        </Button>
      </div>
      {!added && code && left > 0 && (
        <>
          <p className="font-mono text-3xl tracking-widest" data-testid="connect-code-value">
            {code.code.slice(0, 4)} {code.code.slice(4)}
          </p>
          <p className="text-xs text-muted-foreground">
            Works once, for {left} more {left === 1 ? "minute" : "minutes"}.
          </p>
        </>
      )}
      {!added && code && left === 0 && (
        <p role="status" className="text-sm">
          This code has ended. Close this and show a new one.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
    </div>
  );
}

function ConnectForm({ onClose }: { onClose: () => void }) {
  const refresh = useRefreshPeers();
  const [by, setBy] = useState<"web" | "ssh">("web");
  const [address, setAddress] = useState("");
  const [ssh, setSsh] = useState("");
  const [port, setPort] = useState("7700");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const plain = /^http:\/\//i.test(address.trim()) && !/^http:\/\/(localhost|127\.)/i.test(address);

  async function connect(): Promise<void> {
    setPending(true);
    setError("");
    try {
      const origin = new URL(getApiUrl(), window.location.href).origin;
      const reachable = !/^https?:\/\/(localhost|127\.|\[::1\])/i.test(origin);
      await api.peers.connect({
        code,
        ...(by === "web"
          ? { url: address, ...(reachable && !isDesktopShell() ? { my_url: origin } : {}) }
          : { ssh, port: Number(port) || 7700 }),
      });
      await refresh();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setPending(false);
    }
  }

  return (
    <form
      className="space-y-4 rounded-md border border-border p-4"
      data-testid="connect-form"
      onSubmit={(event) => {
        event.preventDefault();
        void connect();
      }}
    >
      <Choice
        label="Reach it by"
        testId="connect-by"
        value={by}
        onChange={setBy}
        disabled={pending}
        options={[
          { id: "web", label: "Web address" },
          { id: "ssh", label: "SSH" },
        ]}
      />
      {by === "web" ? (
        <div className="space-y-2">
          <Label htmlFor="connect-url">Web address</Label>
          <Input
            id="connect-url"
            data-testid="connect-url"
            inputMode="url"
            required
            value={address}
            placeholder="https://orc.example.com"
            onChange={(event) => setAddress(event.target.value)}
          />
          {plain && (
            <p role="status" className="text-sm text-tertiary">
              Plain http can be read by others on the network. Use it only at home.
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
          <div className="space-y-2">
            <Label htmlFor="connect-ssh">SSH host</Label>
            <Input
              id="connect-ssh"
              data-testid="connect-ssh"
              required
              value={ssh}
              placeholder="user@server"
              onChange={(event) => setSsh(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="connect-port">ORC port there</Label>
            <Input
              id="connect-port"
              data-testid="connect-port"
              inputMode="numeric"
              value={port}
              onChange={(event) => setPort(event.target.value)}
            />
          </div>
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="connect-code-input">Code shown on the other ORC</Label>
        <Input
          id="connect-code-input"
          data-testid="connect-code-input"
          inputMode="numeric"
          autoComplete="off"
          required
          className="font-mono"
          value={code}
          placeholder="1234 5678"
          onChange={(event) => setCode(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          There: Settings → Connect → Show a code. Works once, for 10 minutes.
        </p>
      </div>
      {error && (
        <p role="alert" data-testid="connect-error" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={touch} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" data-testid="connect-submit" className={touch} disabled={pending}>
          {pending ? "Connecting…" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

function AddressField({ peer }: { peer: Peer }) {
  const refresh = useRefreshPeers();
  const [url, setUrl] = useState(peer.url ?? "");
  const [error, setError] = useState("");
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        setError("");
        api.peers
          .update(peer.id, { url: url.trim() || null })
          .then(refresh, (cause: unknown) => setError(errorText(cause)));
      }}
    >
      <Label htmlFor={`peer-url-${peer.id}`}>Its web address</Label>
      <div className="flex gap-2">
        <Input
          id={`peer-url-${peer.id}`}
          data-testid="peer-url"
          inputMode="url"
          value={url}
          placeholder="Only needed if this ORC should reach it"
          onChange={(event) => setUrl(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={url === (peer.url ?? "")}>
          Save
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
    </form>
  );
}

function Activity({ id }: { id: string }) {
  const { data, error } = useQuery({
    queryKey: ["peer-activity", getApiUrl(), id],
    queryFn: () => api.peers.activity(id),
  });
  if (error) return <p role="alert">{error.message}</p>;
  if (!data) return <p className="text-sm">Loading…</p>;
  if (!data.items.length) return <p className="text-sm">It did nothing here yet.</p>;
  return (
    <ul className="max-h-64 space-y-1 overflow-y-auto text-sm" data-testid="peer-activity-list">
      {data.items.map((item) => (
        <li key={item.id} className="flex gap-3">
          <time
            className="w-16 shrink-0 text-muted-foreground"
            title={new Date(item.at * 1000).toLocaleString()}
          >
            {ago(item.at)}
          </time>
          <span className="min-w-0 wrap-anywhere">
            {item.action}
            {item.note ? `: ${item.note}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

function PeerCard({ peer, projects }: { peer: Peer; projects: PeerList["projects"] }) {
  const refresh = useRefreshPeers();
  const navigate = useNavigate();
  const [more, setMore] = useState(false);
  const [ending, setEnding] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const status = useQuery({
    queryKey: ["peer-status", getApiUrl(), peer.id],
    queryFn: () => api.peers.status(peer.id),
    refetchInterval: 30_000,
  });
  const there = status.data;
  const state = !there
    ? "Checking…"
    : there.online
      ? "Online"
      : there.reachable
        ? "No answer"
        : "It reaches this ORC";

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const setAccess = (access: Access) => void run(() => api.peers.update(peer.id, { access }));

  return (
    <li className="space-y-4 rounded-md border border-border p-4" data-testid={`peer-${peer.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 truncate text-sm font-medium">{peer.name}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden
            className={cn("size-2 rounded-full", there?.online ? "bg-secondary" : "bg-outline")}
          />
          <span data-testid="peer-state">{state}</span>
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {peer.ssh ? `SSH ${peer.ssh.host}` : peer.url}
        </span>
        {there?.access === "everything" && !isDesktopShell() && (
          <Button
            variant="outline"
            size="sm"
            data-testid="peer-open"
            className={cn("ml-auto", touch)}
            onClick={() => {
              openPeer(peer);
              navigate("/");
            }}
          >
            Open
          </Button>
        )}
      </div>
      <Choice
        label="What can it do here?"
        testId={`peer-access-${peer.id}`}
        options={ACCESS}
        value={peer.access}
        disabled={busy}
        onChange={(access) => (access === "everything" ? setConfirmAll(true) : setAccess(access))}
      />
      {peer.access === "chosen" && (
        <fieldset disabled={busy} className="space-y-1" data-testid="peer-projects">
          <legend className="mb-1 text-sm">It can read the tasks of</legend>
          {projects.length === 0 && <p className="text-sm">No projects here yet.</p>}
          {projects.map((project) => (
            <label key={project.id} className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
              <input
                type="checkbox"
                checked={peer.projects.includes(project.id)}
                onChange={(event) =>
                  void run(() =>
                    api.peers.update(peer.id, {
                      projects: event.target.checked
                        ? [...peer.projects, project.id]
                        : peer.projects.filter((id) => id !== project.id),
                    }),
                  )
                }
              />
              {project.name}
            </label>
          ))}
        </fieldset>
      )}
      <p className="text-xs text-muted-foreground">
        {peer.access === "off"
          ? "It cannot read or send anything here."
          : peer.access === "chosen"
            ? "It can also send you items. They wait for your answer."
            : "Everything means full control, like signing in here. For your own machines only."}
        {there?.access === "off" && " On its side, this ORC is Off."}
      </p>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-xs text-muted-foreground">
          {peer.last_used ? `Last used ${ago(peer.last_used)}` : "Not used yet"}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className={touch}
          aria-expanded={more}
          data-testid="peer-activity"
          onClick={() => setMore(!more)}
        >
          {more ? "Hide activity" : "View activity"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={cn("text-error", touch)}
          data-testid="peer-disconnect"
          onClick={() => setEnding(true)}
        >
          Disconnect
        </Button>
      </div>
      {more && (
        <div className="space-y-4 border-t border-border pt-4">
          <Activity id={peer.id} />
          {!peer.ssh && <AddressField peer={peer} />}
        </div>
      )}
      <ConfirmDialog
        open={confirmAll}
        title={`Give ${peer.name} full control?`}
        description="It can do anything you can do here, including run commands and read your private assistant. Choose this only for your own machines."
        confirmLabel="Give full control"
        variant="warning"
        onCancel={() => setConfirmAll(false)}
        onConfirm={() => {
          setConfirmAll(false);
          setAccess("everything");
        }}
      />
      <ConfirmDialog
        open={ending}
        title={`Disconnect ${peer.name}?`}
        description="Access ends at once, both ways. Items still waiting are not delivered. To connect again you need a new code."
        confirmLabel="Disconnect"
        onCancel={() => setEnding(false)}
        onConfirm={() => {
          setEnding(false);
          void run(async () => {
            await api.peers.disconnect(peer.id);
            forgetPeerHost(peer.id);
          });
        }}
      />
    </li>
  );
}

function Peers() {
  const { data, error } = usePeers();
  const [panel, setPanel] = useState<"code" | "form" | null>(null);
  if (viewingPeer())
    return (
      <p className="text-sm text-muted-foreground" data-testid="connect-elsewhere">
        You are looking at another ORC. To change connections, switch back to your own ORC at the
        bottom left.
      </p>
    );
  return (
    <section aria-labelledby="connect-title" data-testid="connect-settings" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="connect-title" className="text-base font-medium">
          Connected ORCs
        </h2>
        <HelpPopover label="connected ORCs" testId="connect-help">
          Your other machines and your teammates' ORCs. Each one starts Off. You choose here what it
          may do on this ORC; its owner chooses what you may do there.
        </HelpPopover>
        <div className="flex flex-wrap gap-2 sm:ml-auto">
          <Button
            variant="outline"
            data-testid="connect-show-code"
            disabled={panel !== null || !data}
            onClick={() => setPanel("code")}
          >
            Show a code
          </Button>
          <Button
            data-testid="connect-add"
            disabled={panel !== null}
            onClick={() => setPanel("form")}
          >
            <Plus className="size-4" />
            Connect an ORC
          </Button>
        </div>
      </div>
      {panel === "code" && <CodePanel onClose={() => setPanel(null)} />}
      {panel === "form" && <ConnectForm onClose={() => setPanel(null)} />}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error.message}
        </p>
      )}
      {data?.peers.length === 0 && panel === null && (
        <p className="text-sm text-muted-foreground" data-testid="connect-empty">
          None yet. Press Show a code on one ORC, then Connect an ORC on the other.
        </p>
      )}
      {!!data?.peers.length && (
        <ul className="space-y-3">
          {data.peers.map((peer) => (
            <PeerCard key={peer.id} peer={peer} projects={data.projects} />
          ))}
        </ul>
      )}
    </section>
  );
}

const OLDER: Record<string, string> = {
  servers: "connect-servers",
  connection: "connect-servers",
  hosts: "connect-hosts",
  execution: "connect-hosts",
  team: "connect-team",
};

/** Other ORCs in one place; `section` is the older tab a link may still name. */
export function ConnectSettings({ section }: { section: string | null }) {
  const target = section ? OLDER[section] : undefined;
  const [older, setOlder] = useState(!!target);
  useEffect(() => {
    if (target) setOlder(true);
  }, [target]);
  useEffect(() => {
    if (older && target) document.getElementById(target)?.scrollIntoView({ block: "start" });
  }, [older, target]);
  return (
    <div className="space-y-8">
      <MovesInbox />
      <Peers />
      <details
        className="group border-t border-border pt-4"
        open={older}
        onToggle={(event) => setOlder(event.currentTarget.open)}
      >
        <summary
          className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-base font-medium"
          data-testid="connect-older"
        >
          <ChevronRight className="size-4 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
          Servers, hosts and team
          <span className="text-xs font-normal text-muted-foreground">Added without a code</span>
        </summary>
        {older && (
          <div className="space-y-8 pt-4">
            <div id="connect-servers">
              <ServersSettings />
            </div>
            <div id="connect-hosts" className="border-t border-border pt-8">
              <HostsSettings expandExecution={section === "execution"} />
            </div>
            <div id="connect-team" className="border-t border-border pt-8">
              <TeamSettingsPanel />
            </div>
          </div>
        )}
      </details>
    </div>
  );
}
