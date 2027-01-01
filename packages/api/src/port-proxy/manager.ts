import { createHash, randomBytes } from "node:crypto";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import {
  type PortForward,
  type PortForwardInput,
  PortForwardInputSchema,
  type PortForwardPage,
  PortProxyConfigSchema,
} from "@orcai/core/port-proxy";
import { refuseLasting } from "../peers/access.js";

export interface ProxyIdentity {
  key: string;
  expiresAt: number;
}
interface Lease {
  forward: PortForward;
  origin: string;
  timer: ReturnType<typeof setTimeout>;
  connections: Map<AbortController, string>;
}
interface Access {
  lease: string;
  identity: ProxyIdentity;
  expiresAt: number;
}

export function credentialKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class PortProxyManager {
  private leases = new Map<string, Lease>();
  private grants = new Map<string, Access>();
  private access = new Map<string, Access>();
  private secret: string | undefined;
  private configuration = "";

  config() {
    const config = PortProxyConfigSchema.parse(loadConfig().port_proxy ?? {});
    const secret = configuredApiSecret(loadConfig().api.secret);
    const key = JSON.stringify(config);
    if (this.configuration !== key || this.secret !== secret) {
      this.close();
      this.configuration = key;
      this.secret = secret;
    }
    return config;
  }

  list(sessionId: string): PortForwardPage {
    const config = this.config();
    const reason = !config.enabled
      ? "Enable port forwarding in Settings → Port proxy."
      : !this.secret
        ? "Configure ORC authentication before enabling port forwarding."
        : !config.dashboard_origin
          ? "Set the dashboard URL in Settings → Port proxy."
          : config.allowed_ports.length === 0
            ? "Choose allowed ports in Settings → Port proxy."
            : null;
    return {
      forwards: [...this.leases.values()]
        .filter((lease) => lease.forward.session_id === sessionId)
        .map((lease) => lease.forward),
      capabilities: {
        enabled: reason === null,
        reason,
        hostname_available: reason === null && !!config.hostname_template,
        max_ttl_minutes: config.max_ttl_minutes,
        allowed_ports: config.allowed_ports,
      },
    };
  }

  create(sessionId: string, input: PortForwardInput): PortForward {
    const parsed = PortForwardInputSchema.parse(input);
    const config = this.config();
    const capabilities = this.list(sessionId).capabilities;
    if (!capabilities.enabled)
      throw new ForbiddenError(capabilities.reason ?? "Forwarding unavailable");
    if (parsed.mode === "hostname" && !capabilities.hostname_available)
      throw new ValidationError(
        "Set a preview hostname in Settings → Port proxy and configure wildcard ingress",
      );
    const forbidden = [
      loadConfig().api.port,
      loadConfig().mcp.port,
      3077,
      9742,
      Number(process.env.ORC_WEB_PORT),
    ];
    if (!config.allowed_ports.includes(parsed.port) || forbidden.includes(parsed.port))
      throw new ValidationError("Port is not an allowed dev-server port");
    if (parsed.ttl_minutes > config.max_ttl_minutes)
      throw new ValidationError("TTL exceeds the operator limit");
    const current = [...this.leases.values()].filter(
      (lease) => lease.forward.session_id === sessionId,
    );
    const existing = current.find(
      (lease) => lease.forward.port === parsed.port && lease.forward.mode === parsed.mode,
    );
    if (existing) return existing.forward;
    if (this.leases.size >= config.max_forwards || current.length >= 8)
      throw new ConflictError("Forward limit reached");
    let id = ulid();
    while (this.leases.has(id)) id = ulid();
    const origin =
      parsed.mode === "hostname"
        ? (config.hostname_template?.replace("{id}", id) ?? "")
        : (config.dashboard_origin ?? "");
    const forward: PortForward = {
      id,
      session_id: sessionId,
      port: parsed.port,
      mode: parsed.mode,
      launch_url: `${config.dashboard_origin}/proxy/${id}/`,
      preview_url: parsed.mode === "hostname" ? `${origin}/` : `${origin}/proxy/${id}/`,
      expires_at: Math.floor(Date.now() / 1000) + parsed.ttl_minutes * 60,
    };
    const timer = setTimeout(() => this.stop(id), parsed.ttl_minutes * 60_000);
    timer.unref();
    this.leases.set(id, { forward, origin, timer, connections: new Map() });
    return forward;
  }

  get(id: string): Lease {
    this.config();
    const lease = this.leases.get(id);
    if (!lease || lease.forward.expires_at * 1000 <= Date.now()) {
      if (lease) this.stop(id);
      throw new NotFoundError("Port forward", id);
    }
    return lease;
  }

  stop(id: string, sessionId?: string): void {
    const lease = this.leases.get(id);
    if (!lease || (sessionId !== undefined && lease.forward.session_id !== sessionId)) {
      if (sessionId) throw new NotFoundError("Port forward", id);
      return;
    }
    this.leases.delete(id);
    clearTimeout(lease.timer);
    for (const connection of lease.connections.keys()) connection.abort();
    for (const store of [this.grants, this.access])
      for (const [key, entry] of store) if (entry.lease === id) store.delete(key);
  }

  attach(id: string, identity: ProxyIdentity) {
    const lease = this.get(id);
    if (lease.connections.size >= 32) throw new ConflictError("Preview connection limit reached");
    if (identity.expiresAt <= Date.now()) throw new ForbiddenError("Preview access expired");
    const controller = new AbortController();
    lease.connections.set(controller, identity.key);
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(identity.expiresAt, lease.forward.expires_at * 1000) - Date.now(),
    );
    timer.unref();
    return {
      controller,
      release: () => {
        clearTimeout(timer);
        lease.connections.delete(controller);
      },
    };
  }

  grant(id: string, identity: ProxyIdentity): string {
    refuseLasting();
    this.prune();
    if (this.grants.size >= 256) throw new ConflictError("Too many outstanding preview launches");
    this.get(id);
    const token = randomBytes(32).toString("base64url");
    this.grants.set(credentialKey(token), {
      lease: id,
      identity,
      expiresAt: Math.min(Date.now() + 30_000, identity.expiresAt),
    });
    return token;
  }

  redeem(id: string, token: string): { token: string; expiresAt: number } {
    this.prune();
    const key = credentialKey(token);
    const grant = this.grants.get(key);
    if (!grant || grant.lease !== id) throw new ForbiddenError("Invalid or expired preview launch");
    this.grants.delete(key);
    const lease = this.get(id);
    if (this.access.size >= 1024) throw new ConflictError("Preview access limit reached");
    const accessToken = randomBytes(32).toString("base64url");
    const expiresAt = Math.min(lease.forward.expires_at * 1000, grant.identity.expiresAt);
    this.access.set(credentialKey(accessToken), { lease: id, identity: grant.identity, expiresAt });
    return { token: accessToken, expiresAt };
  }

  authenticate(id: string, token: string): ProxyIdentity {
    this.prune();
    const access = this.access.get(credentialKey(token));
    if (!access || access.lease !== id)
      throw new ForbiddenError("Sign in through ORC to open this preview");
    return access.identity;
  }

  revokeCredential(value: string): void {
    const key = credentialKey(value);
    for (const store of [this.grants, this.access])
      for (const [token, entry] of store) if (entry.identity.key === key) store.delete(token);
    for (const lease of this.leases.values())
      for (const [controller, owner] of lease.connections) if (owner === key) controller.abort();
  }

  private prune(): void {
    for (const store of [this.grants, this.access])
      for (const [key, entry] of store) if (entry.expiresAt <= Date.now()) store.delete(key);
  }

  close(): void {
    for (const id of [...this.leases.keys()]) this.stop(id);
    this.grants.clear();
    this.access.clear();
  }
}

export const portProxy = new PortProxyManager();
