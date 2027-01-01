import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readPeerResponse } from "@orcai/agent-runtime";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import {
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from "@orcai/core/errors";
import { installationIdentity } from "@orcai/core/installation";
import { decryptSecret, encryptSecret } from "@orcai/core/secrets";
import {
  type TeamChange,
  type TeamGrant,
  TeamKeySchema,
  TeamSettingsSchema,
  type TeamToken,
} from "@orcai/core/team";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite } from "@orcai/db/client";
import { sign, verify } from "hono/jwt";
import { z } from "zod";
import { secretMatches } from "../lib/access-tokens.js";
import { refusePassOn } from "../peers/access.js";
import { requireProfile } from "../sessions/agent-definitions.js";
import { assistantDefinition } from "../sessions/assistant.js";

type Kind = "issuer" | "trust" | "token" | "connection" | "grant";
type Row = { data: string; credential: string | null };
export const seconds = () => Math.floor(Date.now() / 1000);
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const localId = () => installationIdentity().id;
export function requireAuth() {
  if (!configuredApiSecret(loadConfig().api.secret))
    throw new ForbiddenError("Set up ORC authentication before enabling team access.");
}
function localKey(id: string) {
  return `${localId()}:${id}`;
}
export function hasConnection() {
  return getSqlite()
    .query("SELECT 1 FROM team_config WHERE kind='connection' AND id GLOB ?")
    .get(localKey("*"));
}
function row(kind: Kind, id = "local") {
  return getSqlite()
    .query<Row, [string, string]>("SELECT data,credential FROM team_config WHERE kind=? AND id=?")
    .get(kind, localKey(id));
}
function save(kind: Kind, id: string, data: unknown, credential?: string) {
  getSqlite().run(
    "INSERT INTO team_config(kind,id,data,credential) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,credential=excluded.credential",
    [kind, localKey(id), JSON.stringify(data), credential ?? null],
  );
}
function forget(kind: Kind, id: string) {
  getSqlite().run("DELETE FROM team_config WHERE kind=? AND id=?", [kind, localKey(id)]);
}
export function settings() {
  const all = getSqlite()
    .query<{ kind: Kind; data: string }, [string]>(
      "SELECT kind,data FROM team_config WHERE id GLOB ? ORDER BY rowid",
    )
    .all(localKey("*"));
  const values = (kind: Kind) => all.filter((r) => r.kind === kind).map((r) => JSON.parse(r.data));
  return TeamSettingsSchema.parse({
    installation: localId(),
    issuer: values("issuer")[0] ?? null,
    trust: values("trust")[0] ?? null,
    tokens: values("token"),
    connections: values("connection"),
    grants: values("grant"),
  });
}
export function audit(action: string, actor: string, ids: string[], snapshot?: unknown) {
  new AuditLog(getSqlite()).record({ action: `team.${action}`, actor, subject_ids: ids, snapshot });
}
function grantId(g: TeamGrant) {
  return JSON.stringify([g.auth, g.peer, g.agent, g.project, g.credentialId]);
}
export function edit(change: TeamChange) {
  requireAuth();
  return getSqlite()
    .transaction(() => {
      const s = settings();
      let credential: string | undefined;
      let subject = s.installation;
      switch (change.op) {
        case "issuer": {
          if (s.issuer || s.trust) throw new ConflictError("This installation already has a team.");
          const pair = generateKeyPairSync("ed25519");
          const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
          save(
            "issuer",
            "local",
            TeamKeySchema.parse({ issuer: s.installation, key }),
            encryptSecret(pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
          );
          break;
        }
        case "mint": {
          if (change.peer === s.installation)
            throw new ValidationError("Choose another installation.");
          if (change.purpose === "membership" && !s.issuer)
            throw new ValidationError("Enable team signing first.");
          if (change.expires <= seconds() + 60 || change.expires > seconds() + 365 * 86400)
            throw new ValidationError("Choose an expiry within one year.");
          const id = crypto.randomUUID();
          credential = `orc_${change.purpose}_${id}.${randomBytes(32).toString("base64url")}`;
          const token: TeamToken = {
            id,
            name: change.name,
            peer: change.peer,
            purpose: change.purpose,
            expires: change.expires,
          };
          save("token", id, token, hash(credential));
          subject = id;
          break;
        }
        case "revoke":
          subject = change.id;
          for (const g of s.grants) if (g.credentialId === subject) forget("grant", grantId(g));
          forget("token", subject);
          break;
        case "trust": {
          if (
            s.issuer ||
            (s.trust &&
              (s.trust.issuer !== change.authority.issuer ||
                s.trust.key !== change.authority.key)) ||
            change.authority.issuer === s.installation
          )
            throw new ConflictError("Leave the current team before joining another.");
          if (!change.credential?.startsWith("orc_membership_"))
            throw new ValidationError("Enter your enrollment credential.");
          save("trust", "local", change.authority, encryptSecret(change.credential));
          subject = change.authority.issuer;
          break;
        }
        case "leave": {
          for (const g of s.grants) if (g.auth === "team") forget("grant", grantId(g));
          for (const c of s.connections) if (c.auth === "team") forget("connection", c.peer);
          for (const t of s.tokens) if (t.purpose === "membership") forget("token", t.id);
          forget("issuer", "local");
          forget("trust", "local");
          break;
        }
        case "connect": {
          const c = change.connection;
          if (
            c.peer === s.installation ||
            s.connections.some((other) => other.name === c.name && other.peer !== c.peer)
          )
            throw new ConflictError("Choose a different installation and unique name.");
          if (
            c.auth === "direct"
              ? !change.credential?.startsWith("orc_a2a_")
              : (!s.issuer && !s.trust) || change.credential !== undefined
          )
            throw new ValidationError("Use a direct A2A token or join a team.");
          subject = c.peer;
          save(
            "connection",
            c.peer,
            c,
            change.credential ? encryptSecret(change.credential) : undefined,
          );
          break;
        }
        case "disconnect":
          subject = change.peer;
          forget("connection", subject);
          break;
        case "grantAgents":
        case "grant":
        case "deny": {
          const g = change.grant;
          const agents = change.op === "grantAgents" ? change.agents : [change.grant.agent];
          subject = g.peer;
          if (
            g.auth === "direct" &&
            !s.tokens.some(
              (t) =>
                t.purpose === "a2a" &&
                t.peer === g.peer &&
                t.id === g.credentialId &&
                (t.expires > seconds() || change.op === "deny"),
            )
          )
            throw new ValidationError("Select this peer's direct token.");
          if (g.auth === "team" && g.credentialId)
            throw new ValidationError("Team grants use membership.");
          if (
            (g.access === "full") !== (g.project === "*") ||
            (g.access === "full" && (agents.length !== 1 || agents[0] !== "assistant"))
          )
            throw new ValidationError("Only the personal Assistant supports trusted access.");
          if (change.op === "deny") {
            forget("grant", grantId(change.grant));
            break;
          }
          if (g.peer === s.installation || (g.auth === "team" && !s.issuer && !s.trust))
            throw new ValidationError("Check team membership and peer ID.");
          if (
            g.project !== "*" &&
            !getSqlite().query("SELECT 1 FROM projects WHERE id=? AND name<>'*'").get(g.project)
          )
            throw new ValidationError("Unknown project.");
          for (const agent of agents) {
            if (agent.startsWith("profile:")) requireProfile(agent.slice(8), "");
            else assistantDefinition(agent);
            const entry = { ...g, agent };
            const id = grantId(entry);
            // Preserve existing task receipts when extending a selection with another agent.
            if (
              s.grants.some(
                (previous) => grantId(previous) === id && previous.access === entry.access,
              )
            )
              continue;
            save("grant", id, entry, crypto.randomUUID());
            audit("grant", "operator", [subject], entry);
          }
          return { settings: settings() };
        }
      }
      audit(change.op, "operator", [subject], change.op === "deny" ? change.grant : undefined);
      return { settings: settings(), ...(credential ? { credential } : {}) };
    })
    .immediate();
}

function credentialRecord(input: string, purpose: TeamToken["purpose"]) {
  const id = input.split(".")[0]?.slice(`orc_${purpose}_`.length);
  if (!id || !input.startsWith(`orc_${purpose}_`)) throw new UnauthorizedError();
  const stored = row("token", id);
  if (!stored?.credential || !secretMatches(hash(input), stored.credential))
    throw new UnauthorizedError();
  const token = JSON.parse(stored.data) as TeamToken;
  if (token.expires <= seconds() || token.purpose !== purpose) throw new UnauthorizedError();
  return token;
}
const audience = (id: string) => `urn:orc:a2a:${id}`;
export async function issueJwt(credential: string | null, destination: string) {
  requireAuth();
  const issuer = row("issuer");
  if (!issuer?.credential || !settings().issuer) throw new UnauthorizedError();
  const member = credential === null ? null : credentialRecord(credential, "membership");
  const sub = member?.peer ?? localId();
  if (destination === sub) throw new ForbiddenError("Local delegation is not supported.");
  const now = seconds();
  const exp = Math.min(now + 300, member?.expires ?? Infinity);
  const jwt = await sign(
    {
      iss: localId(),
      sub,
      aud: audience(destination),
      iat: now,
      exp,
      jti: crypto.randomUUID(),
      scope: "a2a",
      membership: member?.id ?? "issuer",
    },
    decryptSecret(issuer.credential),
    "EdDSA",
  );
  audit("issue", sub, [destination, member?.id ?? "issuer"]);
  return jwt;
}
const claims = z.object({
  sub: z.uuid(),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.uuid(),
  membership: z.string(),
  scope: z.literal("a2a"),
  aud: z.string(),
  iss: z.uuid(),
});
async function validateJwt(raw: string, target: string) {
  const { issuer, trust } = settings();
  const authority = issuer ?? trust;
  if (!authority) throw new UnauthorizedError();
  try {
    const aud = audience(target);
    const verified = claims.parse(
      await verify(raw, `-----BEGIN PUBLIC KEY-----\n${authority.key}\n-----END PUBLIC KEY-----`, {
        alg: "EdDSA",
        iss: authority.issuer,
        aud,
      }),
    );
    if (
      verified.aud !== aud ||
      verified.exp <= seconds() ||
      verified.exp - verified.iat > 300 ||
      verified.sub === target
    )
      throw new UnauthorizedError();
    const current = settings();
    if ((current.issuer ?? current.trust)?.key !== authority.key) throw new UnauthorizedError();
    if (
      issuer &&
      verified.sub !== issuer.issuer &&
      !current.tokens.some(
        (t) =>
          t.purpose === "membership" &&
          t.id === verified.membership &&
          t.peer === verified.sub &&
          t.expires > seconds(),
      )
    )
      throw new UnauthorizedError();
    return verified;
  } catch {
    throw new UnauthorizedError();
  }
}
export async function authenticate(input: string) {
  requireAuth();
  if (!input || input.length > 4096) throw new UnauthorizedError();
  if (input.startsWith("orc_a2a_")) {
    const t = credentialRecord(input, "a2a");
    return { auth: "direct" as const, peer: t.peer, id: t.id };
  }
  const jwt = await validateJwt(input, localId());
  return { auth: "team" as const, peer: jwt.sub, id: jwt.membership };
}
export type Caller = Awaited<ReturnType<typeof authenticate>>;
export function grants(caller: Caller) {
  return settings()
    .grants.filter(
      (g) =>
        g.auth === caller.auth &&
        g.peer === caller.peer &&
        (caller.auth === "team" || caller.id === g.credentialId),
    )
    .map((g) => ({ ...g, revision: row("grant", grantId(g))?.credential }));
}
export async function outgoing(name: string) {
  refusePassOn();
  requireAuth();
  const s = settings();
  const c = s.connections.find((candidate) => candidate.name === name);
  if (!c) throw new ValidationError("Unknown Team connection.");
  const stored = row("connection", c.peer);
  const verifyConnection = () => {
    const current = row("connection", c.peer);
    if (!stored || current?.data !== stored.data || current?.credential !== stored.credential)
      throw new ForbiddenError("Connection changed.");
  };
  let token: string;
  if (c.auth === "direct") {
    const secret = row("connection", c.peer)?.credential;
    if (!secret) throw new UnauthorizedError();
    token = decryptSecret(secret);
  } else if (s.issuer) token = await issueJwt(null, c.peer);
  else {
    const secret = row("trust")?.credential;
    if (!s.trust || !secret) throw new UnauthorizedError();
    const response = await fetch(new URL("/a2a/token", s.trust.url), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${decryptSecret(secret)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ destination: c.peer }),
    });
    if (!response.ok) throw new UnauthorizedError();
    token = z
      .object({ token: z.string().max(4096) })
      .parse(await readPeerResponse(response, 8192)).token;
    if ((await validateJwt(token, c.peer)).sub !== s.installation) throw new UnauthorizedError();
  }
  verifyConnection();
  return { connection: c, token, verifyConnection };
}
