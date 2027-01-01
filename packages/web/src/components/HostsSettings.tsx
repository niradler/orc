import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, Plus, Save, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type RemoteHost, type RemoteHostDraft } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { SshHostSettings } from "@/components/SshHostSettings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSsh } from "@/hooks/useSsh";
import { API_ACCESS_CHANGED } from "@/lib/api-credentials";
import {
  type ApiHost,
  type ApiHostDraft,
  type ApiHostHeader,
  apiHostError,
  apiHostWarning,
  CURRENT_HOST,
  CURRENT_HOST_ID,
  deleteApiHost,
  hostHeaders,
  listApiHosts,
  readActiveHostId,
  readApiUrl,
  rememberApiHostSwitch,
  sameApiUrl,
  saveApiHost,
  writeActiveHostId,
  writeApiUrl,
} from "@/lib/api-hosts";
import { isSecretKey } from "@/lib/connection-source";
import {
  type DesktopConnectionState,
  type DesktopServer,
  type DesktopServerDraft,
  desktopBridge,
} from "@/lib/desktop-bridge";
import { defaultServerAddress, orcServerAddress, THIS_SERVER } from "@/lib/host-labels";
import { switchApiHost } from "@/lib/orc-servers";
import { cn } from "@/lib/utils";

const inputClass = "bg-surface-highest border-outline-variant text-on-surface font-body text-sm";

/** The ORC servers this app can open: saved in the browser, or in the desktop app's data folder. */
export function ServersSettings() {
  return (
    <section aria-labelledby="servers-title" data-testid="servers-settings">
      <div className="mb-4 flex items-center gap-1">
        <h2 id="servers-title" className="hidden text-base font-medium md:block">
          Servers
        </h2>
        <HelpPopover label="servers" testId="servers-help">
          The ORC servers this app can open. Tokens and headers are saved on this client and only
          sent to the address they were saved for.
        </HelpPopover>
      </div>
      {desktopBridge()?.connection ? <DesktopHosts /> : <BrowserHosts />}
    </section>
  );
}

/** Where the connected ORC server runs agents, terminals and git. */
export function HostsSettings({ expandExecution = false }: { expandExecution?: boolean }) {
  return (
    <section aria-labelledby="hosts-title" data-testid="hosts-settings">
      <div className="mb-4 flex items-center gap-1">
        <h2 id="hosts-title" className="hidden text-base font-medium md:block">
          Hosts
        </h2>
        <HelpPopover label="hosts" testId="hosts-help">
          Where the connected server runs agents, terminals and jobs: its own machine, a host from
          its <code className="text-primary">~/.ssh/config</code>, or a remote ORC server. Remote
          hosts and tokens are saved in the server's{" "}
          <code className="text-primary">~/.orc/config.json</code>.
        </HelpPopover>
      </div>
      <ul className="divide-y divide-border border-y border-border">
        <ExecutionHostRow openOn={expandExecution} />
        <RemoteHostRows />
      </ul>
    </section>
  );
}

function RemoteHostRows() {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["remote-hosts"],
    queryFn: () => api.remoteHosts.list(),
    staleTime: 60_000,
  });
  const [draft, setDraft] = useState<RemoteHostDraft | null>(null);
  const [deleting, setDeleting] = useState<RemoteHost | null>(null);
  const [status, setStatus] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const hosts = data?.hosts ?? [];
  const editing = draft?.id ? hosts.find((host) => host.id === draft.id) : undefined;

  const refresh = (next: { hosts: RemoteHost[] }) => {
    queryClient.setQueryData(["remote-hosts"], next);
    void queryClient.invalidateQueries({ queryKey: ["remote-host-targets"] });
  };
  const test = async (host: RemoteHost) => {
    setStatus((current) => ({ ...current, [host.id]: "Testing…" }));
    const result = await api.remoteHosts.test(host.id).catch((cause: unknown) => ({
      ok: false,
      version: null,
      error: cause instanceof Error ? cause.message : String(cause),
    }));
    setStatus((current) => ({
      ...current,
      [host.id]: result.ok
        ? `Connected to ORC ${result.version ?? ""}`.trim()
        : (result.error ?? "Failed"),
    }));
  };
  const save = async () => {
    if (!draft) return;
    setPending(true);
    setError("");
    try {
      const headers = draft.headers?.filter((header) => header.name.trim() || header.value.trim());
      refresh(await api.remoteHosts.save({ ...draft, headers }));
      setDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {hosts.map((host) => (
        <li
          key={host.id}
          data-testid={`remote-host-${host.id}`}
          className="flex min-h-12 flex-wrap items-center gap-2 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="shrink-0 font-mono text-xs">
                ORC
              </Badge>
              <span className="truncate text-sm font-medium">{host.label}</span>
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {status[host.id] ??
                `${host.url}${host.has_token ? " · token saved" : ""}${
                  host.header_names.length > 0
                    ? ` · ${host.header_names.length} ${host.header_names.length === 1 ? "header" : "headers"}`
                    : ""
                }`}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            data-testid={`remote-host-test-${host.id}`}
            className="min-h-11 md:min-h-8"
            onClick={() => void test(host)}
          >
            Test
          </Button>
          <Button
            variant="ghost"
            size="sm"
            data-testid={`remote-host-edit-${host.id}`}
            className="min-h-11 md:min-h-8"
            onClick={() => {
              setError("");
              setDraft({
                id: host.id,
                label: host.label,
                url: host.url,
                token: "",
                headers: host.header_names.map((name) => ({ name, value: "" })),
              });
            }}
          >
            Edit
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Delete ${host.label}`}
            data-testid={`remote-host-delete-${host.id}`}
            className="size-11 md:size-8"
            onClick={() => setDeleting(host)}
          >
            <Trash2 className="size-4" />
          </Button>
        </li>
      ))}
      <li className="py-2">
        <Button
          variant="outline"
          data-testid="remote-host-add"
          disabled={draft !== null}
          onClick={() => {
            setError("");
            setDraft({ label: "", url: "", token: "", headers: [] });
          }}
        >
          <Plus className="size-4" />
          Add remote ORC
        </Button>
      </li>
      {draft && (
        <li className="py-4" data-testid="remote-host-editor">
          <div className="space-y-4 rounded-md border border-border p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium">
                {draft.id ? "Edit remote ORC" : "Add remote ORC"}
              </h3>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close remote ORC editor"
                className="size-11 md:size-8"
                onClick={() => setDraft(null)}
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="space-y-2">
              <Label htmlFor="remote-host-name">Name</Label>
              <Input
                id="remote-host-name"
                data-testid="remote-host-name"
                value={draft.label}
                placeholder="Devbox"
                onChange={(event) => setDraft({ ...draft, label: event.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="remote-host-url">ORC address</Label>
              <Input
                id="remote-host-url"
                data-testid="remote-host-url"
                inputMode="url"
                value={draft.url}
                placeholder="https://orc.example.com"
                onChange={(event) => setDraft({ ...draft, url: event.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="remote-host-token">Access token</Label>
              <TokenField
                id="remote-host-token"
                testId="remote-host-token"
                value={draft.token ?? ""}
                placeholder={
                  editing?.has_token
                    ? "Saved token; leave blank to keep"
                    : "Token from its Security settings"
                }
                onChange={(token) => setDraft({ ...draft, token })}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-1">
                <Label>Headers</Label>
                <HelpPopover label="remote host headers" testId="remote-host-headers-help">
                  Extra headers for a reverse proxy. Saved on this server and never shown again:
                  blank keeps a saved value, deleting the row removes it. Authorization comes from
                  the access token.
                </HelpPopover>
              </div>
              <HeaderFields
                headers={draft.headers ?? []}
                onChange={(headers) => setDraft({ ...draft, headers })}
                savedNames={editing?.header_names}
              />
            </div>
            <Button data-testid="remote-host-save" disabled={pending} onClick={() => void save()}>
              <Save className="size-4" />
              {pending ? "Saving…" : "Save"}
            </Button>
            {error && (
              <p role="alert" data-testid="remote-host-error" className="text-sm text-error">
                {error}
              </p>
            )}
          </div>
        </li>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete remote ORC"
        description={`Remove ${deleting?.label ?? "this host"} and its saved token from this server?`}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          const target = deleting;
          setDeleting(null);
          if (target) void api.remoteHosts.remove(target.id).then(refresh);
        }}
      />
    </>
  );
}

/** The connected server's own machine and its SSH aliases: the hosts work can actually run on. */
function ExecutionHostRow({ openOn = false }: { openOn?: boolean }) {
  const { data: ssh, error } = useSsh();
  const [open, setOpen] = useState(openOn);
  // Panels stay mounted, so a later legacy deep link still has to open the editor.
  useEffect(() => {
    if (openOn) setOpen(true);
  }, [openOn]);
  const alias = ssh?.host ?? null;
  const address = orcServerAddress();
  const title = alias ?? THIS_SERVER;
  const subtitle = error
    ? error.message
    : ssh === undefined
      ? "Loading execution host…"
      : alias
        ? "SSH alias from ~/.ssh/config on this ORC server"
        : `Runs work on this ORC server${address ? ` (${address})` : ""}, not in the browser`;

  return (
    <li data-testid="host-row-ssh" className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {alias && (
              <Badge variant="outline" className="shrink-0 font-mono text-xs">
                SSH
              </Badge>
            )}
            <span className="truncate text-sm font-medium">{title}</span>
          </div>
          <div className={cn("truncate text-xs", error ? "text-error" : "text-muted-foreground")}>
            {subtitle}
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-testid="ssh-host-change"
          aria-expanded={open}
          aria-controls="execution-host-editor"
          onClick={() => setOpen((current) => !current)}
        >
          {open ? "Close" : "Change"}
        </Button>
      </div>
      {open && (
        <div id="execution-host-editor" className="mt-3">
          <SshHostSettings />
        </div>
      )}
    </li>
  );
}

const message = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** The desktop app's saved servers live in its data folder; the main process owns their tokens. */
function DesktopHosts() {
  const bridge = desktopBridge()?.connection;
  const [state, setState] = useState<DesktopConnectionState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<DesktopServerDraft | null>(null);
  const [deleting, setDeleting] = useState<DesktopServer | null>(null);
  const [pending, setPending] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [tested, setTested] = useState("");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry bumps attempt to re-read the bridge.
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    bridge
      .state()
      .then((next) => {
        if (!active) return;
        setState(next);
        setLoadError("");
      })
      .catch((cause) => active && setLoadError(message(cause)));
    return () => {
      active = false;
    };
  }, [bridge, attempt]);

  if (!bridge) return null;

  const resetMessages = () => {
    setError("");
    setFeedback("");
    setTested("");
  };

  const run = async (action: () => Promise<DesktopConnectionState>, done?: string) => {
    setPending(true);
    resetMessages();
    try {
      setState(await action());
      if (done) setFeedback(done);
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      setPending(false);
    }
  };

  if (!state)
    return (
      <div data-testid="desktop-hosts">
        <ul className="divide-y divide-border border-y border-border">
          <li
            data-testid="host-row-api"
            className="flex min-h-12 flex-wrap items-center gap-2 py-3"
          >
            <span
              className={cn("flex-1 text-sm", loadError ? "text-error" : "text-muted-foreground")}
            >
              {loadError || "Loading server…"}
            </span>
            {loadError && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="desktop-connection-retry"
                onClick={() => setAttempt((current) => current + 1)}
              >
                Retry
              </Button>
            )}
          </li>
        </ul>
      </div>
    );

  if (!state.editable)
    return (
      <div data-testid="desktop-hosts">
        <ul className="divide-y divide-border border-y border-border">
          <li
            data-testid="host-row-api"
            className="flex min-h-12 flex-wrap items-center gap-2 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium">Remote ORC server</span>
                <Badge variant="secondary">Active</Badge>
              </div>
              <div className="truncate text-xs text-muted-foreground">{state.url}</div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              data-testid="desktop-connection-local"
              onClick={() => void bridge.openLocalSettings()}
            >
              Manage servers
            </Button>
          </li>
        </ul>
      </div>
    );

  const servers = state.servers ?? [];
  const activeId = state.active ?? null;
  const edit = (server?: DesktopServer) => {
    resetMessages();
    setDraft(
      server
        ? {
            id: server.id,
            label: server.label,
            url: server.url,
            token: "",
            clear_token: false,
            headers: server.headers.map((header) => ({ ...header })),
          }
        : { label: "", url: "", token: "", clear_token: false, headers: [] },
    );
  };
  const editing = draft?.id ? servers.find((server) => server.id === draft.id) : undefined;

  const testDraft = async (candidate: DesktopServerDraft) => {
    if (!candidate.url.trim()) {
      setError("Enter the server URL.");
      return;
    }
    setPending(true);
    resetMessages();
    try {
      const result = await bridge.test(candidate);
      setTested(
        result.status === "ready"
          ? `Connected to ORC ${result.version}.`
          : `Reached ORC ${result.version}. Sign in on its dashboard, or add a token.`,
      );
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
    }
  };

  const saveDraft = async (candidate: DesktopServerDraft) => {
    if (!candidate.url.trim()) {
      setError("Enter the server URL.");
      return;
    }
    const saved = await run(
      () => bridge.save(candidate),
      candidate.id ? "Server saved." : "Server saved. Opening…",
    );
    if (saved) setDraft(null);
  };

  const row = (id: string | null, label: string, detail: string, server?: DesktopServer) => {
    const isActive = id === activeId;
    const key = id ?? "local";
    return (
      <li
        key={key}
        data-testid={`desktop-host-${key}`}
        className="flex min-h-12 flex-wrap items-center gap-2 py-3"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium">{label}</span>
            {isActive && <Badge variant="secondary">Active</Badge>}
          </div>
          <div className="truncate text-xs text-muted-foreground">{detail}</div>
        </div>
        {(id !== null || !isActive) && (
          <Button
            variant="ghost"
            size="sm"
            data-testid={`desktop-host-use-${key}`}
            className="min-h-11 md:min-h-8"
            disabled={pending}
            onClick={() => {
              setSwitching(key);
              void run(() => bridge.use(id)).finally(() => setSwitching(null));
            }}
          >
            {switching === key ? "Switching…" : isActive ? "Open" : "Use"}
          </Button>
        )}
        {server && (
          <>
            <Button
              variant="ghost"
              size="sm"
              data-testid={`desktop-host-edit-${key}`}
              className="min-h-11 md:min-h-8"
              onClick={() => edit(server)}
            >
              Edit
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Delete ${label}`}
              data-testid={`desktop-host-delete-${key}`}
              className="size-11 md:size-8"
              onClick={() => setDeleting(server)}
            >
              <Trash2 className="size-4" />
            </Button>
          </>
        )}
      </li>
    );
  };

  return (
    <div data-testid="desktop-hosts">
      <ul className="divide-y divide-border border-y border-border">
        {row(null, THIS_SERVER, "The installation this app started")}
        {servers.map((server) =>
          row(
            server.id,
            server.label,
            `${server.url}${server.has_token ? " · token saved" : ""}${
              server.headers.length > 0
                ? ` · ${server.headers.length} ${server.headers.length === 1 ? "header" : "headers"}`
                : ""
            }`,
            server,
          ),
        )}
        <li className="py-2">
          <Button
            variant="outline"
            data-testid="desktop-host-add"
            disabled={draft !== null}
            onClick={() => edit()}
          >
            <Plus className="size-4" />
            Add server
          </Button>
        </li>
        {draft && (
          <li className="py-4" data-testid="desktop-host-editor">
            <div className="space-y-4 rounded-md border border-border p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{draft.id ? "Edit server" : "Add server"}</h3>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close server editor"
                  className="size-11 md:size-8"
                  onClick={() => {
                    setDraft(null);
                    resetMessages();
                  }}
                >
                  <X className="size-4" />
                </Button>
              </div>
              <div className="space-y-2">
                <Label htmlFor="desktop-host-name">Name</Label>
                <Input
                  id="desktop-host-name"
                  data-testid="desktop-host-name"
                  value={draft.label}
                  placeholder="Work ORC"
                  onChange={(event) => setDraft({ ...draft, label: event.target.value })}
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="desktop-host-url">Server URL</Label>
                  <HelpPopover label="server URL" testId="desktop-host-url-help">
                    The remote ORC dashboard address. The app opens it in this window and sends the
                    token and headers only to that address.
                  </HelpPopover>
                </div>
                <Input
                  id="desktop-host-url"
                  data-testid="desktop-host-url"
                  inputMode="url"
                  value={draft.url}
                  placeholder="https://orc.example.com"
                  onChange={(event) => {
                    setDraft({ ...draft, url: event.target.value });
                    resetMessages();
                  }}
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="desktop-host-token">Access token</Label>
                  <HelpPopover label="server access token" testId="desktop-host-token-help">
                    Optional. A revocable token from the server's Security settings signs the window
                    in. It is stored in this app's data folder, never shown to the page.
                  </HelpPopover>
                </div>
                <TokenField
                  id="desktop-host-token"
                  testId="desktop-host-token"
                  value={draft.token}
                  placeholder={
                    editing?.has_token
                      ? "Saved token; leave blank to keep"
                      : "Optional revocable token"
                  }
                  onChange={(token) =>
                    setDraft({ ...draft, token, clear_token: token ? false : draft.clear_token })
                  }
                />
                {editing?.has_token && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      data-testid="desktop-host-clear-token"
                      checked={draft.clear_token}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          clear_token: event.target.checked,
                          token: event.target.checked ? "" : draft.token,
                        })
                      }
                    />
                    Remove the saved token and use sign-in
                  </label>
                )}
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label>Headers</Label>
                  <HelpPopover label="server headers" testId="desktop-host-headers-help">
                    Extra request headers for a reverse proxy, for example Cloudflare Access. They
                    are sent only to this server's address. Authorization comes from the token.
                  </HelpPopover>
                </div>
                <HeaderFields
                  headers={draft.headers}
                  onChange={(headers) => setDraft({ ...draft, headers })}
                  savedNames={editing?.headers.map((header) => header.name)}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  data-testid="desktop-host-test"
                  disabled={pending}
                  onClick={() => void testDraft(draft)}
                >
                  {pending ? "Working…" : "Test connection"}
                </Button>
                <Button
                  data-testid="desktop-host-save"
                  disabled={pending}
                  onClick={() => void saveDraft(draft)}
                >
                  <Save className="size-4" />
                  {draft.id ? "Save changes" : "Save and use"}
                </Button>
              </div>
              {tested && (
                <p
                  role="status"
                  data-testid="desktop-host-test-result"
                  className="text-sm text-muted-foreground"
                >
                  {tested}
                </p>
              )}
              {error && (
                <p role="alert" data-testid="desktop-host-error" className="text-sm text-error">
                  {error}
                </p>
              )}
            </div>
          </li>
        )}
        {feedback && !draft && (
          <li
            role="status"
            data-testid="desktop-host-feedback"
            className="py-2 text-sm text-secondary"
          >
            {feedback}
          </li>
        )}
        {error && !draft && (
          <li role="alert" data-testid="desktop-host-error" className="py-2 text-sm text-error">
            {error}
          </li>
        )}
      </ul>
      <ConfirmDialog
        open={deleting !== null}
        title="Delete server"
        description={`Remove ${deleting?.label ?? "this server"} from this app? Its token and headers are deleted too.`}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          const target = deleting;
          setDeleting(null);
          if (target) void run(() => bridge.remove(target.id), `${target.label} was removed.`);
        }}
      />
    </div>
  );
}

function BrowserHosts() {
  const [hosts, setHosts] = useState<ApiHost[]>(listApiHosts);
  const [activeUrl, setActiveUrl] = useState(readApiUrl);
  const [activeId, setActiveId] = useState<string | null>(readActiveHostId);
  const [draft, setDraft] = useState<ApiHostDraft | null>(null);
  const [deleting, setDeleting] = useState<ApiHost | null>(null);
  const [testing, setTesting] = useState(false);
  const testAttempt = useRef(0);
  const [tested, setTested] = useState("");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  const refresh = () => {
    setHosts(listApiHosts());
    setActiveUrl(readApiUrl());
    setActiveId(readActiveHostId());
  };

  const resetMessages = () => {
    setError("");
    setFeedback("");
    setTested("");
  };

  const activeHost =
    hosts.find((host) => host.id === activeId) ??
    hosts.find((host) => sameApiUrl(host.url, activeUrl));
  const unsaved = !activeHost && !sameApiUrl(activeUrl, CURRENT_HOST.url);
  const active = (host: ApiHost) =>
    activeHost ? host.id === activeHost.id : sameApiUrl(host.url, activeUrl);

  function switchToHost(host: ApiHost): void {
    setActiveUrl(host.url);
    setActiveId(host.id);
    switchApiHost(host);
  }

  async function testHost(candidate: ApiHostDraft): Promise<void> {
    const invalid = apiHostError(candidate);
    if (invalid) {
      setError(invalid);
      return;
    }
    const attempt = ++testAttempt.current;
    const stillEditing = () => attempt === testAttempt.current;
    setTesting(true);
    setError("");
    setTested("");
    try {
      const url = candidate.url.trim().replace(/\/+$/, "");
      // Saved credentials belong to the saved address until the edit is committed.
      const saved = candidate.id ? hosts.find((host) => host.id === candidate.id) : undefined;
      const addressChanged = saved ? !sameApiUrl(saved.url, candidate.url) : false;
      const response = await fetch(`${url}/settings`, {
        credentials: "include",
        cache: "no-store",
        headers: addressChanged ? {} : hostHeaders(candidate),
        signal: AbortSignal.timeout(10_000),
      });
      if (!stillEditing()) return;
      if (response.status === 401) {
        setTested(
          addressChanged
            ? "Reached the server. Save the new address to send its token there, or add one."
            : "Reached the server. Add a valid access token, or sign in on its dashboard and test again.",
        );
      } else if (!response.ok) {
        setTested(`The server answered HTTP ${response.status}.`);
      } else {
        setTested("Connected. This server accepts requests.");
      }
    } catch {
      if (stillEditing())
        setError("Could not reach that server. Check the URL, the network and allowed origins.");
    } finally {
      if (stillEditing()) setTesting(false);
    }
  }

  function saveDraft(): void {
    if (!draft) return;
    const invalid = apiHostError(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    try {
      const saved = saveApiHost(draft);
      const wasNew = !draft.id;
      const wasActive = !wasNew && activeHost?.id === saved.id;
      const urlChanged = wasActive && activeHost ? !sameApiUrl(activeHost.url, saved.url) : false;
      setDraft(null);
      refresh();
      resetMessages();
      if (wasNew) {
        switchToHost(saved);
        return;
      }
      if (wasActive) {
        // Only a new address needs the gate to re-check; new credentials reach the next request.
        if (urlChanged) {
          rememberApiHostSwitch();
          writeApiUrl(saved.url);
          setActiveUrl(saved.url);
          window.dispatchEvent(new Event(API_ACCESS_CHANGED));
        }
        return;
      }
      setFeedback("Server saved.");
    } catch {
      setError("The server could not be saved in this browser.");
    }
  }

  function removeHost(host: ApiHost): void {
    const wasActive = active(host);
    setDeleting(null);
    if (!deleteApiHost(host.id)) {
      setError("The server could not be removed from this browser.");
      return;
    }
    refresh();
    resetMessages();
    if (wasActive) {
      writeApiUrl(CURRENT_HOST.url);
      writeActiveHostId(CURRENT_HOST_ID);
      window.dispatchEvent(new Event(API_ACCESS_CHANGED));
      return;
    }
    setFeedback(`${host.label} was removed.`);
  }

  const edit = (host?: ApiHost) => {
    resetMessages();
    testAttempt.current += 1;
    setTesting(false);
    setDraft(
      host
        ? { ...host, headers: host.headers.map((header) => ({ ...header })) }
        : { label: "", url: "", token: "", headers: [] },
    );
  };

  return (
    <div data-testid="browser-hosts">
      <ul className="divide-y divide-border border-y border-border">
        {unsaved && (
          <li
            data-testid="api-host-unsaved"
            className="flex min-h-12 flex-wrap items-center gap-2 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium">Current connection</span>
                <Badge variant="outline">Not saved</Badge>
              </div>
              <div className="truncate text-xs text-muted-foreground">{activeUrl}</div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              data-testid="api-host-save-current"
              className="min-h-11 md:min-h-8"
              onClick={() =>
                edit({ ...CURRENT_HOST, id: "", label: "Saved server", url: activeUrl })
              }
            >
              Save
            </Button>
          </li>
        )}
        {hosts.map((host) => {
          const isActive = active(host);
          const address =
            host.id === CURRENT_HOST_ID ? (defaultServerAddress() ?? host.url) : host.url;
          return (
            <li
              key={host.id}
              data-testid={`api-host-${host.id}`}
              className="flex min-h-12 flex-wrap items-center gap-2 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{host.label}</span>
                  {isActive && <Badge variant="secondary">Active</Badge>}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {address}
                  {host.token || host.headers.length
                    ? host.rememberCredentials
                      ? " · credentials remembered"
                      : " · credentials in this tab"
                    : ""}
                  {host.headers.length > 0
                    ? ` · ${host.headers.length} ${host.headers.length === 1 ? "header" : "headers"}`
                    : ""}
                </div>
              </div>
              {!isActive && (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`api-host-use-${host.id}`}
                  className="min-h-11 md:min-h-8"
                  onClick={() => switchToHost(host)}
                >
                  Use
                </Button>
              )}
              {host.id !== CURRENT_HOST_ID && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={`api-host-edit-${host.id}`}
                    className="min-h-11 md:min-h-8"
                    onClick={() => edit(host)}
                  >
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${host.label}`}
                    data-testid={`api-host-delete-${host.id}`}
                    className="size-11 md:size-8"
                    onClick={() => setDeleting(host)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </>
              )}
            </li>
          );
        })}
        <li className="py-2">
          <Button
            variant="outline"
            data-testid="api-host-add"
            disabled={draft !== null}
            onClick={() => edit()}
          >
            <Plus className="size-4" />
            Add server
          </Button>
        </li>
        {draft && (
          <li className="py-4" data-testid="api-host-editor">
            <div className="space-y-4 rounded-md border border-border p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{draft.id ? "Edit server" : "Add server"}</h3>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close server editor"
                  className="size-11 md:size-8"
                  onClick={() => {
                    testAttempt.current += 1;
                    setTesting(false);
                    setDraft(null);
                    resetMessages();
                  }}
                >
                  <X className="size-4" />
                </Button>
              </div>
              <div className="space-y-2">
                <Label htmlFor="api-host-name">Name</Label>
                <Input
                  id="api-host-name"
                  data-testid="api-host-name"
                  value={draft.label}
                  placeholder="Work ORC"
                  onChange={(event) => {
                    setDraft({ ...draft, label: event.target.value });
                    resetMessages();
                  }}
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="api-host-url">Server URL</Label>
                  <HelpPopover label="server URL" testId="api-host-url-help">
                    <code>/api</code> follows this dashboard. A remote server needs HTTPS and this
                    dashboard's origin in its Security allowed origins. Its token and headers go
                    only to this address, so a mistyped address cannot receive them before you save.
                  </HelpPopover>
                </div>
                <Input
                  id="api-host-url"
                  data-testid="api-host-url"
                  inputMode="url"
                  value={draft.url}
                  placeholder="/api or https://orc.example.com/api"
                  onChange={(event) => {
                    setDraft({ ...draft, url: event.target.value });
                    resetMessages();
                  }}
                />
                {apiHostWarning(draft) && (
                  <p data-testid="api-host-warning" className="text-xs text-tertiary">
                    {apiHostWarning(draft)}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="api-host-token">Access token</Label>
                  <HelpPopover label="server access token" testId="api-host-token-help">
                    Optional. Create a revocable token in the server's Security settings and it is
                    sent as a Bearer token. Leave blank to use the normal sign-in cookie.
                  </HelpPopover>
                </div>
                <TokenField
                  id="api-host-token"
                  testId="api-host-token"
                  value={draft.token}
                  placeholder="Optional revocable token"
                  onChange={(token) => {
                    setDraft({ ...draft, token });
                    resetMessages();
                  }}
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label>Headers</Label>
                  <HelpPopover label="server headers" testId="api-host-headers-help">
                    Extra headers for a reverse proxy such as Cloudflare Access. They are sent only
                    to this address. Authorization, Cookie and Content-Type are set by the
                    dashboard; use the token field for a bearer token.
                  </HelpPopover>
                </div>
                <HeaderFields
                  headers={draft.headers}
                  onChange={(headers) => {
                    setDraft({ ...draft, headers });
                    resetMessages();
                  }}
                />
              </div>
              <div className="flex items-center gap-1">
                <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                  <input
                    type="checkbox"
                    data-testid="api-host-remember-credentials"
                    checked={draft.rememberCredentials ?? false}
                    onChange={(event) => {
                      setDraft({ ...draft, rememberCredentials: event.target.checked });
                      resetMessages();
                    }}
                  />
                  Remember credentials in this browser
                </label>
                <HelpPopover
                  label="remember server credentials"
                  testId="api-host-remember-credentials-help"
                >
                  Keeps this server's token and headers across tabs and browser restarts. Scripts on
                  this dashboard's origin can read them. Leave off to keep credentials for this tab.
                </HelpPopover>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  data-testid="api-host-test"
                  disabled={testing}
                  onClick={() => void testHost(draft)}
                >
                  {testing ? "Testing…" : "Test connection"}
                </Button>
                <Button data-testid="api-host-save" disabled={testing} onClick={saveDraft}>
                  <Save className="size-4" />
                  {draft.id ? "Save changes" : "Save and use"}
                </Button>
              </div>
              {tested && (
                <p
                  role="status"
                  data-testid="api-host-test-result"
                  className="text-sm text-muted-foreground"
                >
                  {tested}
                </p>
              )}
              {error && (
                <p role="alert" data-testid="api-host-error" className="text-sm text-error">
                  {error}
                </p>
              )}
            </div>
          </li>
        )}
        {feedback && !draft && (
          <li role="status" data-testid="api-host-feedback" className="py-2 text-sm text-secondary">
            {feedback}
          </li>
        )}
        {error && !draft && (
          <li role="alert" className="py-2 text-sm text-error">
            {error}
          </li>
        )}
      </ul>

      <ConfirmDialog
        open={deleting !== null}
        title="Delete server"
        description={`Remove ${deleting?.label ?? "this server"} from this browser? Its token and headers are deleted too.${
          deleting && active(deleting)
            ? " This dashboard goes back to the local ORC server, and that server needs its own sign-in or token."
            : ""
        }`}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && removeHost(deleting)}
      />
    </div>
  );
}

function TokenField({
  id,
  testId,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  testId: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <Input
        id={id}
        data-testid={testId}
        type={revealed ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className={`${inputClass} font-mono`}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={revealed ? "Hide access token" : "Show access token"}
        aria-pressed={revealed}
        onClick={() => setRevealed((current) => !current)}
      >
        {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </Button>
    </div>
  );
}

function HeaderFields({
  headers,
  onChange,
  savedNames,
}: {
  headers: ApiHostHeader[];
  onChange: (headers: ApiHostHeader[]) => void;
  savedNames?: string[];
}) {
  const update = (index: number, patch: Partial<ApiHostHeader>) =>
    onChange(headers.map((header, i) => (i === index ? { ...header, ...patch } : header)));
  const valuePlaceholder = (header: ApiHostHeader) =>
    !header.value && savedNames?.includes(header.name)
      ? "Saved value; leave blank to keep"
      : "Value";
  return (
    <div className="space-y-2">
      {headers.map((header, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity while the name is edited
        <div key={index} className="flex flex-wrap items-center gap-1 sm:flex-nowrap">
          <Input
            aria-label={`Header name ${index + 1}`}
            data-testid={`api-host-header-name-${index}`}
            value={header.name}
            placeholder="Name"
            onChange={(event) => update(index, { name: event.target.value })}
            className={`${inputClass} font-mono sm:w-2/5`}
          />
          <Input
            aria-label={`Header value ${index + 1}`}
            data-testid={`api-host-header-value-${index}`}
            type={isSecretKey(header.name) ? "password" : "text"}
            autoComplete="off"
            spellCheck={false}
            value={header.value}
            placeholder={valuePlaceholder(header)}
            onChange={(event) => update(index, { value: event.target.value })}
            className={`${inputClass} min-w-0 flex-1 font-mono`}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${header.name || `header ${index + 1}`}`}
            onClick={() => onChange(headers.filter((_, i) => i !== index))}
          >
            <X className="size-4" />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="api-host-header-add"
        onClick={() => onChange([...headers, { name: "", value: "" }])}
      >
        <Plus className="size-4" />
        Add header
      </Button>
    </div>
  );
}
