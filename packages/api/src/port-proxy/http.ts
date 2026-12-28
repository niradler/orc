import { randomBytes } from "node:crypto";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { ForbiddenError, OrcError, UnauthorizedError } from "@orcai/core/errors";
import { PortForwardIdSchema } from "@orcai/core/port-proxy";
import { accessTokenExpiry, SESSION_COOKIE, secretMatches } from "../lib/access-tokens.js";
import { credentialKey, type ProxyIdentity, portProxy } from "./manager.js";

const PREVIEW_COOKIE = "__Host-orc_preview";
const LOCAL_COOKIE = "orc_preview_local";
const RESERVED = new Set([SESSION_COOKIE, PREVIEW_COOKIE, LOCAL_COOKIE, "CF_Authorization"]);
const HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

export function requestCookie(req: Request, name: string): string {
  return (
    req.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((entry) => entry.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? ""
  );
}

export async function dashboardIdentity(
  req: Request,
  allowAppBearer = false,
): Promise<ProxyIdentity> {
  const secret = configuredApiSecret(loadConfig().api.secret);
  if (!secret) throw new UnauthorizedError();
  const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (bearer && secretMatches(bearer, secret))
    return { key: credentialKey(bearer), expiresAt: Date.now() + 86_400_000 };
  if (bearer) {
    const expiry = await accessTokenExpiry(bearer, secret);
    if (expiry !== null) return { key: credentialKey(bearer), expiresAt: expiry * 1000 };
    if (!allowAppBearer) throw new UnauthorizedError();
  }
  const cookie = requestCookie(req, SESSION_COOKIE);
  const expiry = cookie ? await accessTokenExpiry(cookie, secret) : null;
  if (expiry === null) throw new UnauthorizedError();
  return { key: credentialKey(cookie), expiresAt: expiry * 1000 };
}

export function proxyTarget(
  req: Request,
): { id: string; hostname: boolean; path: string; origin: string } | null {
  const config = portProxy.config();
  const url = new URL(req.url);
  const template = config.hostname_template;
  if (template && url.host !== new URL(config.dashboard_origin ?? "http://localhost").host) {
    const [prefix, suffix] = template.slice(template.indexOf("://") + 3).split("{id}");
    if (url.host.startsWith(prefix ?? "") && url.host.endsWith(suffix ?? "")) {
      const id = url.host.slice(prefix?.length ?? 0, url.host.length - (suffix?.length ?? 0));
      // Unknown preview hosts must never fall through to ORC API or static routes.
      return {
        id,
        hostname: true,
        path: url.pathname + url.search,
        origin: template.replace("{id}", id),
      };
    }
  }
  const path = /^\/proxy\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!path || !PortForwardIdSchema.safeParse(path[1]).success)
    return url.pathname.startsWith("/proxy/")
      ? { id: "", hostname: false, path: url.pathname, origin: "" }
      : null;
  return {
    id: path[1] ?? "",
    hostname: false,
    path: url.pathname + url.search,
    origin: config.dashboard_origin ?? "",
  };
}

function enforceOrigin(req: Request, origin: string, required: boolean): void {
  const sent = req.headers.get("origin");
  if ((required && sent !== origin) || (sent !== null && sent !== origin))
    throw new ForbiddenError("Cross-origin preview request refused");
}

export async function authorizeProxy(
  req: Request,
  target: NonNullable<ReturnType<typeof proxyTarget>>,
): Promise<ProxyIdentity> {
  const lease = portProxy.get(target.id);
  if (target.hostname !== (lease.forward.mode === "hostname") || target.origin !== lease.origin)
    throw new ForbiddenError("Preview origin does not match forward");
  enforceOrigin(
    req,
    target.origin,
    !["GET", "HEAD", "OPTIONS"].includes(req.method) ||
      req.headers.get("upgrade")?.toLowerCase() === "websocket",
  );
  return target.hostname
    ? portProxy.authenticate(
        target.id,
        requestCookie(
          req,
          new URL(target.origin).protocol === "https:" ? PREVIEW_COOKIE : LOCAL_COOKIE,
        ),
      )
    : dashboardIdentity(req, true);
}

export async function upstreamHeaders(req: Request, port: number): Promise<Headers> {
  const headers = new Headers(req.headers);
  const nominated =
    headers
      .get("connection")
      ?.split(",")
      .map((value) => value.trim()) ?? [];
  for (const name of [...HOP_HEADERS, ...nominated]) headers.delete(name);
  for (const name of [...headers.keys()])
    if (
      name.startsWith("x-forwarded-") ||
      name.startsWith("cf-access-") ||
      name.startsWith("x-orc-")
    )
      headers.delete(name);
  headers.delete("forwarded");
  headers.set("host", `127.0.0.1:${port}`);
  const cookies = (headers.get("cookie") ?? "")
    .split(/;\s*/)
    .filter((entry) => entry && !RESERVED.has(entry.split("=")[0] ?? ""));
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  const bearer = headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const secret = configuredApiSecret(loadConfig().api.secret);
  if (
    bearer &&
    secret &&
    (secretMatches(bearer, secret) || (await accessTokenExpiry(bearer, secret)) !== null)
  )
    headers.delete("authorization");
  if (headers.has("origin")) headers.set("origin", `http://127.0.0.1:${port}`);
  headers.delete("referer");
  return headers;
}

function responseHeaders(
  response: Response,
  port: number,
  preview: string,
  pathMode: boolean,
  id: string,
): Headers {
  const headers = new Headers(response.headers);
  const nominated =
    headers
      .get("connection")
      ?.split(",")
      .map((value) => value.trim()) ?? [];
  for (const name of [...HOP_HEADERS, ...nominated]) headers.delete(name);
  headers.delete("set-cookie");
  for (const cookie of response.headers.getSetCookie()) {
    const parts = cookie.split(";").map((part) => part.trim());
    if (RESERVED.has(parts[0]?.split("=")[0] ?? "")) continue;
    const domain = parts
      .find((part) => /^domain=/i.test(part))
      ?.slice(7)
      .replace(/^\./, "");
    if (
      domain &&
      !["localhost", "127.0.0.1", new URL(preview).hostname].includes(domain.toLowerCase())
    )
      continue;
    const attributes = parts.filter(
      (part) => !/^domain=/i.test(part) && !(pathMode && /^path=/i.test(part)),
    );
    if (pathMode) attributes.push(`Path=/proxy/${id}/`);
    headers.append("set-cookie", attributes.join("; "));
  }
  const location = headers.get("location");
  if (location) {
    try {
      const url = new URL(location, preview);
      if ([`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(url.origin)) {
        const prefix = pathMode && !url.pathname.startsWith(`/proxy/${id}/`) ? `/proxy/${id}` : "";
        headers.set("location", `${preview}${prefix}${url.pathname}${url.search}${url.hash}`);
      } else if (
        pathMode &&
        location.startsWith("/") &&
        !location.startsWith("//") &&
        !location.startsWith(`/proxy/${id}/`)
      ) {
        headers.set("location", `/proxy/${id}${location}`);
      }
    } catch {
      headers.delete("location");
    }
  }
  headers.set("cache-control", "private, no-store");
  return headers;
}

export function proxyError(error: unknown): Response {
  const status = error instanceof OrcError ? error.statusCode : 502;
  return new Response(
    status === 401 || status === 403
      ? "Sign in through ORC to open this preview."
      : "Preview unavailable.",
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

export async function handleProxyHttp(req: Request): Promise<Response | null> {
  const target = proxyTarget(req);
  if (!target) return null;
  try {
    const lease = portProxy.get(target.id);
    const config = portProxy.config();
    if (target.hostname && target.origin !== lease.origin) throw new ForbiddenError("Wrong host");
    if (target.hostname && new URL(req.url).pathname === "/_orc_proxy/launch") {
      if (req.method !== "POST") throw new ForbiddenError("POST required");
      enforceOrigin(req, config.dashboard_origin ?? "", true);
      if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
        throw new ForbiddenError("Invalid launch form");
      const reader = req.body?.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (reader) {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 256) {
            await reader.cancel();
            throw new ForbiddenError("Invalid launch form");
          }
          chunks.push(chunk.value);
        }
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const { token, expiresAt } = portProxy.redeem(
        target.id,
        new URLSearchParams(body).get("grant") ?? "",
      );
      const secure = new URL(target.origin).protocol === "https:";
      return new Response(null, {
        status: 303,
        headers: {
          Location: `${target.origin}/`,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": `${secure ? PREVIEW_COOKIE : LOCAL_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(1, Math.floor((expiresAt - Date.now()) / 1000))}${secure ? "; Secure" : ""}`,
        },
      });
    }
    if (!target.hostname && lease.forward.mode === "hostname") {
      const identity = await dashboardIdentity(req);
      if (req.method !== "GET") throw new ForbiddenError("GET required");
      enforceOrigin(req, config.dashboard_origin ?? "", false);
      const grant = portProxy.grant(target.id, identity);
      const nonce = randomBytes(16).toString("base64");
      const destination = `${lease.origin}/_orc_proxy/launch`;
      return new Response(
        `<!doctype html><meta name="referrer" content="origin"><title>Open preview</title><form method="post" action="${destination}"><input type="hidden" name="grant" value="${grant}"><button>Open preview</button></form><script nonce="${nonce}">document.forms[0].submit()</script>`,
        {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "origin",
            "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${lease.origin}; base-uri 'none'; frame-ancestors 'none'`,
          },
        },
      );
    }
    if (
      !target.hostname &&
      !new URL(req.url).pathname.endsWith("/") &&
      new URL(req.url).pathname === `/proxy/${target.id}`
    ) {
      await dashboardIdentity(req, true);
      return new Response(null, {
        status: 308,
        headers: {
          Location: `/proxy/${target.id}/${new URL(req.url).search}`,
          "Cache-Control": "no-store",
        },
      });
    }
    const identity = await authorizeProxy(req, target);
    if (["CONNECT", "TRACE"].includes(req.method)) throw new ForbiddenError("Unsupported method");
    const connection = portProxy.attach(target.id, identity);
    const connectTimeout = setTimeout(() => connection.controller.abort(), 10_000);
    connectTimeout.unref();
    try {
      const response = await fetch(`http://127.0.0.1:${lease.forward.port}${target.path}`, {
        method: req.method,
        headers: await upstreamHeaders(req, lease.forward.port),
        body: req.body,
        redirect: "manual",
        decompress: false,
        signal: AbortSignal.any([req.signal, connection.controller.signal]),
      });
      clearTimeout(connectTimeout);
      if (connection.controller.signal.aborted) throw new ForbiddenError("Forward revoked");
      const headers = responseHeaders(
        response,
        lease.forward.port,
        lease.origin,
        !target.hostname,
        target.id,
      );
      if (!response.body) {
        connection.release();
        return new Response(null, { status: response.status, headers });
      }
      const reader = response.body.getReader();
      let ended = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (ended) return;
          try {
            const next = await reader.read();
            if (ended) return;
            if (next.done) {
              ended = true;
              connection.release();
              controller.close();
            } else controller.enqueue(next.value);
          } catch (error) {
            if (ended) return;
            ended = true;
            connection.release();
            if (connection.controller.signal.aborted || req.signal.aborted) controller.close();
            else controller.error(error);
          }
        },
        async cancel() {
          ended = true;
          connection.controller.abort();
          connection.release();
          await reader.cancel().catch(() => {});
        },
      });
      return new Response(body, { status: response.status, headers });
    } catch (error) {
      clearTimeout(connectTimeout);
      connection.release();
      return proxyError(error);
    }
  } catch (error) {
    return proxyError(error);
  }
}
