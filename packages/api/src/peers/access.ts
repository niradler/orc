import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { hostname } from "node:os";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@orcai/core/errors";
import { installationIdentity } from "@orcai/core/installation";
import {
  type Peer,
  PeerNameSchema,
  type PeerPairSchema,
  PeerSchema,
  type PeerUpdateSchema,
  peerAddress,
} from "@orcai/core/peers";
import { decryptSecret, encryptSecret } from "@orcai/core/secrets";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite } from "@orcai/db/client";
import type { z } from "zod";
import { secretMatches } from "../lib/access-tokens.js";

const CODE_SECONDS = 600;
const CODE_TRIES = 5;
const PREFIX = "orc_peer_";

type Kind = "pair" | "peer" | "peer-out";
type Row = { data: string; credential: string | null };
type Code = { expires: number; tries: number };

const now = () => Math.floor(Date.now() / 1000);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const key = (id: string) => `${installationIdentity().id}:${id}`;

export function self() {
  const name = PeerNameSchema.safeParse(hostname().slice(0, 60));
  return { id: installationIdentity().id, name: name.success ? name.data : "ORC" };
}

export function requireSecret() {
  if (!configuredApiSecret(loadConfig().api.secret))
    throw new ForbiddenError("Set an API secret in Security before connecting another ORC.");
}

function read(kind: Kind, id: string): Row | null {
  return getSqlite()
    .query<Row, [string, string]>("SELECT data,credential FROM team_config WHERE kind=? AND id=?")
    .get(kind, key(id));
}
function write(kind: Kind, id: string, data: unknown, credential: string | null) {
  getSqlite().run(
    "INSERT INTO team_config(kind,id,data,credential) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,credential=excluded.credential",
    [kind, key(id), JSON.stringify(data), credential],
  );
}
function drop(kind: Kind, id: string) {
  return getSqlite().run("DELETE FROM team_config WHERE kind=? AND id=?", [kind, key(id)]).changes;
}

export function record(peer: string, action: string, note?: string, projectId?: string) {
  new AuditLog(getSqlite()).record({
    action: `peer.${action}`,
    actor: `peer:${peer}`,
    subject_ids: [peer],
    note,
    project_id: projectId,
  });
}

export function activity(peer: string) {
  return getSqlite()
    .query<{ id: string; at: number; action: string; note: string | null }, [string]>(
      "SELECT id,created_at AS at,substr(action,6) AS action,note FROM audit_log WHERE entity_type='peer' AND actor=? ORDER BY created_at DESC,rowid DESC LIMIT 100",
    )
    .all(`peer:${peer}`);
}

export function peers(): Peer[] {
  return getSqlite()
    .query<{ data: string }, [string]>(
      "SELECT data FROM team_config WHERE kind='peer' AND id GLOB ? ORDER BY rowid",
    )
    .all(key("*"))
    .map((row) => PeerSchema.parse(JSON.parse(row.data)));
}

export function findPeer(id: string): Peer {
  const row = read("peer", id);
  if (!row) throw new NotFoundError("Connected ORC", id);
  return PeerSchema.parse(JSON.parse(row.data));
}

/** Persistent agents' own projects: never listed, offered or accepted over a connection. */
function privateProjects(): Set<string> {
  const bound = getSqlite()
    .query<{ project_id: string }, []>("SELECT project_id FROM assistant_bindings")
    .all();
  const builtin = loadConfig().assistant_state?.project_id;
  return new Set([...bound.map((row) => row.project_id), ...(builtin ? [builtin] : [])]);
}

export const isPrivateProject = (id: string): boolean => privateProjects().has(id);

export function shareableProjects() {
  const hidden = privateProjects();
  return getSqlite()
    .query<{ id: string; name: string }, []>("SELECT id,name FROM projects ORDER BY name")
    .all()
    .filter((project) => !hidden.has(project.id));
}

export function visibleProjects(peer: Peer) {
  if (peer.access === "off") return [];
  const all = shareableProjects();
  return peer.access === "everything" ? all : all.filter((p) => peer.projects.includes(p.id));
}

export function newCode() {
  requireSecret();
  const code = String(randomInt(100_000_000)).padStart(8, "0");
  const expires = now() + CODE_SECONDS;
  write("pair", "code", { expires, tries: 0 } satisfies Code, sha(code));
  return { code, expires };
}

export const cancelCode = () => void drop("pair", "code");

function redeemCode(code: string): boolean {
  const row = read("pair", "code");
  if (!row?.credential) return false;
  const state = JSON.parse(row.data) as Code;
  if (state.expires <= now()) {
    drop("pair", "code");
    return false;
  }
  if (secretMatches(sha(code), row.credential)) {
    drop("pair", "code");
    return true;
  }
  if (state.tries + 1 >= CODE_TRIES) drop("pair", "code");
  else write("pair", "code", { ...state, tries: state.tries + 1 }, row.credential);
  return false;
}

export const newToken = () => randomBytes(32).toString("base64url");

/** A new connection always starts at Off on this side. */
export function savePeer(
  input: Pick<Peer, "id" | "name" | "url" | "ssh">,
  credentials: { accept: string; present: string },
) {
  if (input.id === self().id) throw new ValidationError("This is the same ORC.");
  if (read("peer", input.id))
    throw new ConflictError("These ORCs are already connected. Disconnect on both sides first.");
  const peer: Peer = {
    ...input,
    access: "off",
    projects: [],
    connected_at: now(),
    last_used: null,
  };
  getSqlite()
    .transaction(() => {
      write("peer", peer.id, peer, sha(credentials.accept));
      write("peer-out", peer.id, {}, encryptSecret(credentials.present));
      record(peer.id, "connected");
    })
    .immediate();
  return peer;
}

/** Returns null for any unusable code, so a caller cannot tell wrong, used and expired apart. */
export function pair(input: z.infer<typeof PeerPairSchema>) {
  requireSecret();
  const url = input.url ? peerAddress(input.url) : null;
  return getSqlite()
    .transaction(() => {
      if (!redeemCode(input.code)) return null;
      const token = newToken();
      savePeer(
        { id: input.id, name: input.name, url, ssh: null },
        { accept: token, present: input.token },
      );
      return { ...self(), token };
    })
    .immediate();
}

export function updatePeer(id: string, change: z.infer<typeof PeerUpdateSchema>): Peer {
  requireSecret();
  const saved = getSqlite()
    .transaction(() => {
      const peer = findPeer(id);
      const next = PeerSchema.parse({
        ...peer,
        ...change,
        ...(change.url ? { url: peerAddress(change.url) } : {}),
      });
      if (change.url && peer.ssh) throw new ConflictError("This ORC is connected over SSH.");
      const known = new Set(shareableProjects().map((project) => project.id));
      if (change.projects?.some((project) => !known.has(project)))
        throw new ValidationError("Choose projects from the list.");
      next.projects = [...new Set(next.projects)].filter((project) => known.has(project));
      write("peer", id, next, read("peer", id)?.credential ?? null);
      if (next.access !== peer.access || change.projects)
        record(
          id,
          "access",
          `${next.access}${next.access === "chosen" ? `: ${next.projects.length} projects` : ""}`,
        );
      return next;
    })
    .immediate();
  if (saved.access !== "everything") endStreams(id);
  return saved;
}

/** Takes away access at once, while the other side can still be told. */
export function revokePeer(id: string) {
  const row = read("peer", id);
  if (row) write("peer", id, JSON.parse(row.data), null);
  endStreams(id);
}

export function forgetPeer(id: string) {
  getSqlite()
    .transaction(() => {
      drop("peer-out", id);
      getSqlite().run(
        "UPDATE orc_moves SET state=iif(dir='in','declined','failed'),body=NULL,note='Disconnected',updated=? WHERE peer=? AND (state IN ('queued','waiting') OR (dir='out' AND state='saved'))",
        [now(), id],
      );
      if (drop("peer", id)) record(id, "disconnected");
    })
    .immediate();
  endStreams(id);
}

export function outgoingHeader(id: string): string {
  const row = read("peer-out", id);
  if (!row?.credential) throw new NotFoundError("Connected ORC", id);
  return `Bearer ${PREFIX}${self().id}.${decryptSecret(row.credential)}`;
}

/** Read fresh on every request, so a changed setting applies to the next one. */
export function authenticatePeer(header: string | undefined): Peer {
  const match = /^Bearer orc_peer_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(header ?? "");
  const row = match?.[1] ? read("peer", match[1]) : null;
  if (!match?.[2] || !row?.credential || !secretMatches(sha(match[2]), row.credential))
    throw new UnauthorizedError();
  requireSecret();
  const peer = PeerSchema.parse(JSON.parse(row.data));
  const at = now();
  if (!peer.last_used || at - peer.last_used >= 60)
    getSqlite().run(
      "UPDATE team_config SET data=json_set(data,'$.last_used',?) WHERE kind='peer' AND id=?",
      [at, key(peer.id)],
    );
  return peer;
}

/** Shows that this ORC holds the record of a credential, before the other side sends it. */
export function proveKnown(id: string, nonce: string): string | null {
  const credential = read("peer", id)?.credential;
  return credential ? createHmac("sha256", credential).update(nonce).digest("hex") : null;
}
export function expectedProof(id: string, nonce: string): string {
  const row = read("peer-out", id);
  if (!row?.credential) throw new NotFoundError("Connected ORC", id);
  return createHmac("sha256", sha(decryptSecret(row.credential)))
    .update(nonce)
    .digest("hex");
}

const acting = new AsyncLocalStorage<string>();
export const actAsPeer = <T>(id: string, run: () => T): T => acting.run(id, run);

/** A connected ORC may use this one, never what this one is connected to. */
export function refusePassOn() {
  if (acting.getStore())
    throw new ForbiddenError("A connected ORC cannot reach further ORCs through this one.");
}

/** A ticket or link works without the connection, so a disconnect could not end it. */
export function refuseLasting() {
  if (acting.getStore())
    throw new ForbiddenError("A connected ORC cannot get links that outlast its connection.");
}

const OWNER_ONLY = /^\/api\/(peers|remote-hosts|mcp|auth|settings\/team|settings\/security)(\/|$)/;
const SOCKET_TICKET = /^\/api\/(terminals|chat\/threads)\/.+\/ticket$/;

const streams = new Map<string, Set<() => void>>();
function endStreams(id: string) {
  for (const end of streams.get(id) ?? []) end();
  streams.delete(id);
}

/** Ends a long response as soon as the connection that opened it is narrowed or removed. */
export function endWithPeer(id: string, response: Response): Response {
  if (!response.body) return response;
  const open = streams.get(id) ?? new Set();
  streams.set(id, open);
  const stop = new AbortController();
  const end = () => stop.abort();
  open.add(end);
  // Access may have been taken away while the handler was still running.
  const current = read("peer", id);
  if (!current?.credential || PeerSchema.parse(JSON.parse(current.data)).access !== "everything")
    end();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void response.body
    .pipeTo(writable, { signal: stop.signal })
    .catch(() => {})
    .finally(() => open.delete(end));
  return new Response(readable, response);
}

/** Everything is full control of this ORC, like signing in: the whole API, except who has access and which ORCs this one reaches. */
export function peerMayUseApi(header: string, method: string, path: string): Peer | null {
  if (!header.startsWith(`Bearer ${PREFIX}`)) return null;
  const peer = authenticatePeer(header);
  if (
    peer.access !== "everything" ||
    !path.startsWith("/api/") ||
    OWNER_ONLY.test(path) ||
    SOCKET_TICKET.test(path)
  )
    throw new ForbiddenError("This connection does not allow that.");
  if (method !== "GET" && method !== "HEAD") record(peer.id, "used", `${method} ${path}`);
  return peer;
}
