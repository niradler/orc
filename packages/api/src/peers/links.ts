import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { readPeerResponse } from "@orcai/agent-runtime";
import { ValidationError } from "@orcai/core/errors";
import { describeSshFailure, execHostFor, killLeftoverSsh, sshBinary } from "@orcai/core/exec-host";
import { orcHome } from "@orcai/core/home";
import { createLogger } from "@orcai/core/logger";
import type { Peer } from "@orcai/core/peers";
import {
  authenticatePeer,
  expectedProof,
  findPeer,
  outgoingHeader,
  peers,
  refusePassOn,
  self,
} from "./access.js";

const logger = createLogger("api:peers");
const RENEW_MS = 30_000;
const WAY_BACK_MS = 90_000;
const READY_MS = 20_000;

type Link = {
  proc: ReturnType<typeof Bun.spawn>;
  base: string;
  log: string;
  shape: string;
  ready: Promise<void>;
  proven: number;
};
const PROOF_MS = 5000;
const links = new Map<string, Link>();
const waysBack = new Map<string, { base: string; until: number; proven: number }>();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        address && typeof address === "object" ? resolve(address.port) : reject(),
      );
    });
  });
}

const pidFile = (id: string) => join(orcHome(), "ssh", `peer-${id}.pid`);

const shapeOf = (ssh: { host: string; port: number }, back: boolean) =>
  `${ssh.host}|${ssh.port}|${back}`;

async function openLink(ssh: { host: string; port: number }, back: boolean): Promise<Link> {
  const host = execHostFor(ssh.host);
  if (host.kind !== "ssh") throw new ValidationError("Enter an SSH host.");
  const port = await freePort();
  const proc = Bun.spawn(
    [
      sshBinary(),
      ...["-v", "-N", "-T"],
      ...["-o", "BatchMode=yes", "-o", `ConnectTimeout=${host.connectTimeoutSecs}`],
      ...["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2"],
      ...["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes"],
      ...["-L", `127.0.0.1:${port}:127.0.0.1:${ssh.port}`],
      ...(back ? ["-R", `127.0.0.1:0:${host.apiTarget}`] : []),
      ssh.host,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true },
  );
  const link: Link = {
    proc,
    base: `http://127.0.0.1:${port}`,
    log: "",
    shape: shapeOf(ssh, back),
    ready: Promise.resolve(),
    proven: 0,
  };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr)
      link.log = (link.log + decoder.decode(chunk, { stream: true })).slice(-32_768);
  })().catch(() => {});
  link.ready = (async () => {
    const deadline = Date.now() + READY_MS;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new ValidationError(describeSshFailure(ssh.host, link.log));
      if (!back || allocatedPort(link)) {
        const health = await fetch(`${link.base}/api/health`, {
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        await health?.body?.cancel();
        if (health?.ok) return;
      }
      await Bun.sleep(150);
    }
    proc.kill();
    throw new ValidationError(`No ORC answered on port ${ssh.port} of ${ssh.host}.`);
  })();
  link.ready.catch(() => {});
  return link;
}

const allocatedPort = (link: Link) =>
  Number(/Allocated port (\d+) for remote forward/.exec(link.log)?.[1] ?? 0);

/** A short-lived connection used only to pair. */
export async function withSshBase<T>(
  ssh: { host: string; port: number },
  run: (base: string) => Promise<T>,
): Promise<T> {
  const link = await openLink(ssh, false);
  try {
    await link.ready;
    return await run(link.base);
  } finally {
    link.proc.kill();
  }
}

function currentShape(id: string): string | null {
  const peer = peers().find((item) => item.id === id);
  return peer?.ssh ? shapeOf(peer.ssh, peer.access !== "off") : null;
}

const opening = new Map<string, Promise<Link>>();
async function linkFor(peer: Peer, ssh: NonNullable<Peer["ssh"]>): Promise<string> {
  const back = peer.access !== "off";
  const pending = opening.get(peer.id);
  if (pending) await pending.catch(() => {});
  let link = links.get(peer.id);
  if (link && (link.proc.exitCode !== null || link.shape !== shapeOf(ssh, back))) {
    closeLink(peer.id);
    link = undefined;
  }
  if (!link) {
    const open = opening.get(peer.id) ?? openLink(ssh, back);
    opening.set(peer.id, open);
    try {
      link = await open;
      if (links.get(peer.id) !== link) {
        links.set(peer.id, link);
        mkdirSync(join(orcHome(), "ssh"), { recursive: true });
        writeFileSync(pidFile(peer.id), String(link.proc.pid));
      }
    } finally {
      opening.delete(peer.id);
    }
  }
  try {
    await link.ready;
  } catch (error) {
    if (links.get(peer.id) === link) closeLink(peer.id);
    throw error;
  }
  if (Date.now() - link.proven > PROOF_MS) {
    const asked = Date.now();
    if (!(await knows(peer.id, link.base))) {
      if (links.get(peer.id) === link) closeLink(peer.id);
      throw new ValidationError(`What answered is not ${peer.name}, or it ended the connection.`);
    }
    link.proven = asked;
  }
  // The setting may have changed while ssh was connecting.
  if (link.shape !== currentShape(peer.id)) {
    closeLink(peer.id);
    throw new ValidationError(`The connection to ${peer.name} changed. Try again.`);
  }
  return link.base;
}

export function closeLink(id: string) {
  const link = links.get(id);
  links.delete(id);
  waysBack.delete(id);
  if (!link) return;
  link.proc.kill();
  rmSync(pidFile(id), { force: true });
}

async function baseFor(peer: Peer): Promise<string> {
  if (peer.ssh) return linkFor(peer, peer.ssh);
  const back = waysBack.get(peer.id);
  if (back && back.until > Date.now()) {
    if (Date.now() - back.proven <= PROOF_MS) return back.base;
    const asked = Date.now();
    const same = await knows(peer.id, back.base);
    if (waysBack.get(peer.id) === back) {
      if (same) {
        back.proven = asked;
        return back.base;
      }
      waysBack.delete(peer.id);
    }
  }
  if (peer.url) return peer.url;
  throw new ValidationError(
    `${peer.name} cannot be reached right now. Add its web address, or wait until it connects.`,
  );
}

export async function peerFetch(
  peer: Peer,
  path: string,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<Response> {
  refusePassOn();
  const base = await baseFor(peer);
  const headers = new Headers(init.headers);
  headers.set("Authorization", outgoingHeader(peer.id));
  const send = { ...init, headers, redirect: "error" as const };
  return fetch(`${base}${path}`, {
    ...send,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  }).catch((error) => {
    throw new ValidationError(
      error instanceof Error && error.name === "TimeoutError"
        ? `${peer.name} did not answer in time.`
        : `Could not reach ${peer.name}.`,
    );
  });
}

export class PeerRefused extends ValidationError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function peerJson(
  peer: Peer,
  path: string,
  init?: RequestInit,
  limit?: number,
): Promise<unknown> {
  const response = await peerFetch(peer, path, init, init?.body ? 60_000 : 10_000);
  const body = await readPeerResponse(response, limit).catch(() => null);
  if (response.ok) return body;
  const detail =
    body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error.slice(0, 300)
      : `HTTP ${response.status}`;
  throw new PeerRefused(
    response.status === 401 ? `${peer.name} no longer knows this ORC.` : `${peer.name}: ${detail}`,
    response.status,
  );
}

async function knows(peer: string, base: string): Promise<boolean> {
  const nonce = randomBytes(24).toString("base64url");
  const response = await fetch(`${base}/peer/hello?id=${self().id}&nonce=${nonce}`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!response?.ok) return false;
  const body = (await readPeerResponse(response).catch(() => null)) as { proof?: unknown } | null;
  return body?.proof === expectedProof(peer, nonce);
}

/** The other ORC says where its SSH connection comes out here; believed only when it proves itself. */
export async function acceptWayBack(header: string | undefined, port: number): Promise<boolean> {
  const peer = authenticatePeer(header);
  const base = `http://127.0.0.1:${port}`;
  const asked = Date.now();
  if (!(await knows(peer.id, base))) return false;
  findPeer(peer.id);
  waysBack.set(peer.id, { base, until: Date.now() + WAY_BACK_MS, proven: asked });
  return true;
}

async function renew(peer: Peer) {
  await baseFor(peer);
  const link = links.get(peer.id);
  const port = link && allocatedPort(link);
  if (!port) return;
  await peerJson(peer, "/peer/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ port }),
  });
}

let running = false;
/** Keeps SSH connections open and closes the way back as soon as this side says Off. */
export async function syncLinks() {
  const wanted = new Map(peers().map((peer) => [peer.id, peer]));
  for (const [id, link] of links) {
    const peer = wanted.get(id);
    if (link.shape !== (peer?.ssh ? shapeOf(peer.ssh, peer.access !== "off") : null)) closeLink(id);
  }
  if (!running) return;
  await Promise.all(
    [...wanted.values()]
      .filter((peer) => peer.ssh)
      .map((peer) =>
        renew(peer).catch((error) => logger.debug(`Connection to ${peer.id} is down`, { error })),
      ),
  );
}

export function startPeerLinks() {
  running = true;
  for (const peer of peers()) killLeftoverSsh(pidFile(peer.id));
  void syncLinks();
  const timer = setInterval(() => void syncLinks(), RENEW_MS);
  timer.unref();
  return () => {
    running = false;
    clearInterval(timer);
    for (const id of [...links.keys()]) closeLink(id);
  };
}
