import { activeLiveSessionsQuery } from "@/hooks/useActiveLiveSessions";
import { liveSessionState } from "./agent-state";
import { API_ACCESS_CHANGED } from "./api-credentials";
import {
  type ApiHost,
  activeApiHost,
  CURRENT_HOST_ID,
  deleteApiHost,
  hostHeaders,
  listApiHosts,
  readApiUrl,
  rememberApiHostSwitch,
  saveApiHost,
  writeActiveHostId,
  writeApiUrl,
} from "./api-hosts";
import type { DesktopConnection, OrcSessionState } from "./desktop-bridge";
import { defaultServerAddress } from "./host-labels";
import { needsUser } from "./session-filter";

export type OrcServer = {
  id: string;
  label: string;
  current: boolean;
  /** Where "Local" points, since that is the dashboard's server and not always this machine. */
  address?: string | null;
  host?: ApiHost;
};
export type OrcCheck =
  | { status: "ready"; needsYou: number }
  | { status: "sign_in_required" | "offline" };

const SEEN_KEY = "orc_servers_seen";

export function listBrowserOrcs(): OrcServer[] {
  const hosts = listApiHosts();
  const active = activeApiHost(hosts);
  const servers: OrcServer[] = hosts.map((host) => ({
    id: host.id,
    label: host.label,
    current: host.id === active?.id,
    address: host.id === CURRENT_HOST_ID ? defaultServerAddress() : null,
    host,
  }));
  if (!active) servers.push({ id: "unsaved", label: readApiUrl(), current: true });
  return servers;
}

/** Points this browser at another ORC; the access gate reloads the workspace from it. */
export function switchApiHost(host: ApiHost): void {
  rememberApiHostSwitch();
  writeApiUrl(host.url);
  writeActiveHostId(host.id);
  window.dispatchEvent(new Event(API_ACCESS_CHANGED));
}

const peerHostId = (id: string): string => `peer-${id}`;

/** Opens a connected ORC through this one, which holds the credential. */
export function openPeer(peer: { id: string; name: string }): void {
  const via = activeApiHost();
  switchApiHost(
    saveApiHost({
      id: peerHostId(peer.id),
      label: peer.name,
      url: `${readApiUrl()}/peers/${peer.id}/open`,
      token: via?.token ?? "",
      headers: via?.headers ?? [],
      rememberCredentials: via?.rememberCredentials === true,
    }),
  );
}

/** True while the app shows a connected ORC instead of its own. */
export const viewingPeer = (): boolean => /\/peers\/[^/]+\/open$/.test(readApiUrl());

export function forgetPeerHost(id: string): void {
  deleteApiHost(peerHostId(id));
}

function readSeen(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

export function lastSeen(id: string): string | undefined {
  return readSeen()[id];
}

function markSeen(id: string): void {
  try {
    localStorage.setItem(
      SEEN_KEY,
      JSON.stringify({ ...readSeen(), [id]: new Date().toISOString() }),
    );
  } catch {
    // Storage can be blocked; the menu then shows no last-seen time.
  }
}

async function readSessions(
  server: OrcServer,
  bridge: DesktopConnection | undefined,
): Promise<OrcSessionState[] | null> {
  if (server.current) return (await activeLiveSessionsQuery.queryFn()).sessions;
  if (!server.host) {
    if (!bridge?.live) throw new Error("This desktop app cannot check other ORCs.");
    return (await bridge.live(server.id)).sessions;
  }
  const response = await fetch(
    `${server.host.url}/sessions/live?active=true&include_hidden=true&limit=5000`,
    {
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: hostHeaders(server.host),
      signal: AbortSignal.timeout(8000),
    },
  );
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return ((await response.json()) as { sessions: OrcSessionState[] }).sessions;
}

export async function checkOrc(
  server: OrcServer,
  bridge: DesktopConnection | undefined,
): Promise<OrcCheck> {
  try {
    const sessions = await readSessions(server, bridge);
    markSeen(server.id);
    if (!sessions) return { status: "sign_in_required" };
    return {
      status: "ready",
      needsYou: sessions.filter((session) => needsUser(liveSessionState(session))).length,
    };
  } catch {
    return { status: "offline" };
  }
}
