import { afterAll, beforeAll, expect, test } from "bun:test";
import { ChatThreadSchema } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import type { PortForward } from "@orcai/core/port-proxy";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { executeTool } from "@orcai/mcp/tools";
import { issueAccessToken } from "../lib/access-tokens.js";
import { portProxy } from "../port-proxy/manager.js";
import { handleProxyUpgrade, type ProxySocketData, proxyWebsocket } from "../port-proxy/ws.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
let server: ReturnType<typeof Bun.serve<ProxySocketData>>;
let upstream: ReturnType<typeof Bun.serve>;
const sessionId = crypto.randomUUID();
const otherSession = crypto.randomUUID();
const originalBase = process.env.ORC_API_BASE;
let base: string;
let cookie: string;
const path = `/sessions/${sessionId}/port-forwards`;

beforeAll(async () => {
  app = setupTestApp();
  for (const id of [sessionId, otherSession])
    new ChatStore(getSqlite()).save(
      ChatThreadSchema.parse({
        id,
        title: "Proxy fixture",
        backend: "claude",
        cwd: "C:/demo",
        host: null,
        runtimeId: null,
        sourceId: null,
        config: {},
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      if (request.headers.get("upgrade") === "websocket")
        return srv.upgrade(request, {
          data: undefined,
          ...(request.headers.get("sec-websocket-protocol")?.includes("second")
            ? { headers: { "Sec-WebSocket-Protocol": "second" } }
            : {}),
        })
          ? undefined
          : new Response(null, { status: 400 });
      if (url.pathname.endsWith("/redirect"))
        return new Response(null, {
          status: 302,
          headers: { Location: `http://127.0.0.1:${upstream.port}/destination` },
        });
      if (url.pathname.endsWith("/events"))
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: ready\n\n"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      return Response.json(
        {
          path: url.pathname,
          cookie: request.headers.get("cookie"),
          authorization: request.headers.get("authorization"),
          forwarded: request.headers.get("x-forwarded-host"),
          source: request.headers.get("x-orc-source"),
        },
        { headers: { "Set-Cookie": "app=value; Domain=localhost; Path=/; HttpOnly" } },
      );
    },
    websocket: {
      message(ws, message) {
        ws.send(message);
      },
    },
  });
  server = Bun.serve<ProxySocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      if (request.headers.get("upgrade") === "websocket") {
        const response = await handleProxyUpgrade(request, srv);
        if (response !== null) return response;
      }
      return app.fetch(request);
    },
    websocket: proxyWebsocket,
  });
  base = `http://127.0.0.1:${server.port}`;
  process.env.ORC_API_BASE = base;
  loadConfig().api.port = server.port ?? 0;
  loadConfig().port_proxy = {
    enabled: true,
    dashboard_origin: base,
    hostname_template: `http://p-{id}.localhost:${server.port}`,
    allowed_ports: [upstream.port ?? 0],
    max_ttl_minutes: 60,
    max_forwards: 64,
  };
  cookie = `orc_session=${await issueAccessToken("test-secret", Math.floor(Date.now() / 1000) + 3600)}`;
});

afterAll(async () => {
  portProxy.close();
  await server?.stop(true);
  await upstream?.stop(true);
  if (originalBase === undefined) delete process.env.ORC_API_BASE;
  else process.env.ORC_API_BASE = originalBase;
  teardownTestApp();
});

async function create(mode: "path" | "hostname" = "path"): Promise<PortForward> {
  const response = await req(app, "POST", path, { port: upstream.port, mode, ttl_minutes: 5 });
  expect(response.status).toBe(201);
  return response.json<PortForward>();
}

test("should authenticate management, enforce allowed targets and reject foreign session scope", async () => {
  expect((await app.request(`/api${path}`)).status).toBe(401);
  expect((await req(app, "POST", path, { port: 22, mode: "path" })).status).toBe(400);
  expect((await req(app, "POST", path, { port: server.port, mode: "path" })).status).toBe(400);
  expect(
    (await req(app, "POST", path, { port: upstream.port, mode: "path", ttl_minutes: 61 })).status,
  ).toBe(400);
  expect(
    (
      await req(app, "POST", path, {
        port: upstream.port,
        mode: "path",
        target: "http://example.com",
      })
    ).status,
  ).toBe(400);
  expect((await req(app, "GET", `${path}?project_ids=not-this-project`)).status).toBe(403);
  expect(
    (
      await req(
        app,
        "POST",
        path,
        { port: upstream.port, mode: "path" },
        { Cookie: cookie, Authorization: "", Origin: "https://foreign.example" },
      )
    ).status,
  ).toBe(403);
});

test("should proxy prefixed routes, strip ORC credentials and rewrite cookies and loopback redirects", async () => {
  const forward = await create();
  const url = `${base}/proxy/${forward.id}/api/demo?x=1`;
  expect((await fetch(url)).status).toBe(401);
  const response = await fetch(url, {
    headers: {
      Cookie: `${cookie}; app=roundtrip`,
      Authorization: "Bearer test-secret",
      "X-Forwarded-Host": "evil",
      "X-Orc-Source": "secret-source",
    },
  });
  const body = await response.json();
  expect(body).toEqual({
    path: `/proxy/${forward.id}/api/demo`,
    cookie: "app=roundtrip",
    authorization: null,
    forwarded: null,
    source: null,
  });
  expect(response.headers.get("set-cookie")).toBe(
    `app=value; HttpOnly; Path=/proxy/${forward.id}/`,
  );
  const appBearer = await fetch(url, {
    headers: { Cookie: cookie, Authorization: "Bearer app-token" },
  });
  expect(appBearer.status).toBe(200);
  expect(await appBearer.json()).toMatchObject({ authorization: "Bearer app-token" });
  expect((await fetch(url, { headers: { Authorization: "Bearer app-token" } })).status).toBe(401);
  expect(
    (await req(app, "GET", path, undefined, { Cookie: cookie, Authorization: "Bearer app-token" }))
      .status,
  ).toBe(200);
  const redirect = await fetch(`${base}/proxy/${forward.id}/redirect`, {
    headers: { Cookie: cookie },
    redirect: "manual",
  });
  expect(redirect.headers.get("location")).toBe(`${base}/proxy/${forward.id}/destination`);
  expect(
    (
      await fetch(url, {
        method: "POST",
        body: "test",
        headers: { Cookie: cookie, Origin: "https://foreign.example" },
      })
    ).status,
  ).toBe(403);
  expect(
    (await req(app, "DELETE", `/sessions/${otherSession}/port-forwards/${forward.id}`)).status,
  ).toBe(404);
  expect((await req(app, "DELETE", `${path}/${forward.id}`)).status).toBe(204);
  expect((await fetch(url, { headers: { Cookie: cookie } })).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${upstream.port}/`)).status).toBe(200);
});

test("should bind one-use hostname launches to their host and revoke access on logout", async () => {
  const forward = await create("hostname");
  const preview = new URL(forward.preview_url);
  const previewRequest = (suffix: string, init?: RequestInit) =>
    app.request(`${preview.origin}${suffix}`, init);
  expect((await previewRequest("/api/health")).status).toBe(403);
  expect((await app.request(`http://p-unknown.localhost:${server.port}/api/health`)).status).toBe(
    404,
  );
  const launch = await fetch(forward.launch_url, { headers: { Cookie: cookie } });
  expect(launch.headers.get("referrer-policy")).toBe("origin");
  const html = await launch.text();
  const grant = /name="grant" value="([^"]+)"/.exec(html)?.[1];
  expect(grant).toBeTruthy();
  expect(html).not.toContain(cookie);
  const exchange = () =>
    previewRequest("/_orc_proxy/launch", {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant=${grant}`,
    });
  const response = await exchange();
  expect(response.status).toBe(303);
  expect((await exchange()).status).toBe(403);
  const previewCookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect((await previewRequest("/nested", { headers: { Cookie: previewCookie } })).status).toBe(
    200,
  );
  const another = await create("path");
  expect(
    (
      await app.request(`http://p-${another.id}.localhost:${server.port}/`, {
        headers: { Cookie: previewCookie },
      })
    ).status,
  ).toBe(403);
  const logout = await app.request("/api/auth/session", {
    method: "DELETE",
    headers: { Cookie: cookie, "X-Orc-Source": "web", Origin: base },
  });
  expect(logout.status).toBe(204);
  expect((await previewRequest("/nested", { headers: { Cookie: previewCookie } })).status).toBe(
    403,
  );
  portProxy.stop(forward.id);
  portProxy.stop(another.id);
});

test("should relay real WebSockets and close them immediately on stop", async () => {
  const forward = await create();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/proxy/${forward.id}/hmr`, {
    protocols: ["first", "second"],
    headers: { Cookie: cookie, Origin: base },
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await opened;
  expect(ws.protocol).toBe("second");
  const echo = new Promise<string>((resolve) =>
    ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true }),
  );
  ws.send("hello through proxy");
  expect(await echo).toBe("hello through proxy");
  ws.binaryType = "arraybuffer";
  const binary = new Promise<ArrayBuffer>((resolve) =>
    ws.addEventListener("message", (event) => resolve(event.data), { once: true }),
  );
  ws.send(new Uint8Array([0, 128, 255]));
  expect([...new Uint8Array(await binary)]).toEqual([0, 128, 255]);
  const closed = new Promise<void>((resolve) =>
    ws.addEventListener("close", () => resolve(), { once: true }),
  );
  portProxy.stop(forward.id);
  await closed;
}, 10_000);

test("should abort an active SSE response on revocation", async () => {
  const forward = await create();
  const response = await fetch(`${forward.preview_url}events`, { headers: { Cookie: cookie } });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Expected stream");
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: ready\n\n");
  portProxy.stop(forward.id);
  const closed = await Promise.race([
    reader.read().then(
      (chunk) => chunk.done,
      () => true,
    ),
    Bun.sleep(2000).then(() => false),
  ]);
  expect(closed).toBe(true);
});

test("should isolate simultaneous preview hosts and keep another browser login active on logout", async () => {
  const first = await create("hostname");
  const response = await req(app, "POST", `/sessions/${otherSession}/port-forwards`, {
    port: upstream.port,
    mode: "hostname",
    ttl_minutes: 5,
  });
  expect(response.status).toBe(201);
  const second = await response.json<PortForward>();
  expect(new URL(first.preview_url).origin).not.toBe(new URL(second.preview_url).origin);
  const secondLogin = `orc_session=${await issueAccessToken("test-secret", Math.floor(Date.now() / 1000) + 3600)}`;
  expect(secondLogin).not.toBe(cookie);
  const login = async (forward: PortForward, credential: string) => {
    const launch = await app.request(forward.launch_url, { headers: { Cookie: credential } });
    const grant = /name="grant" value="([^"]+)"/.exec(await launch.text())?.[1];
    const access = await app.request(`${new URL(forward.preview_url).origin}/_orc_proxy/launch`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant=${grant}`,
    });
    expect(access.status).toBe(303);
    return access.headers.get("set-cookie")?.split(";")[0] ?? "";
  };
  const firstCookie = await login(first, cookie);
  const secondCookie = await login(second, secondLogin);
  expect((await app.request(second.preview_url, { headers: { Cookie: firstCookie } })).status).toBe(
    403,
  );
  await app.request("/api/auth/session", {
    method: "DELETE",
    headers: { Cookie: cookie, "X-Orc-Source": "web", Origin: base },
  });
  expect((await app.request(first.preview_url, { headers: { Cookie: firstCookie } })).status).toBe(
    403,
  );
  expect(
    (await app.request(second.preview_url, { headers: { Cookie: secondCookie } })).status,
  ).toBe(200);
  portProxy.stop(first.id);
  expect(
    (await app.request(second.preview_url, { headers: { Cookie: secondCookie } })).status,
  ).toBe(200);
  portProxy.stop(second.id);
});

test("should expose MCP create, list and stop through the same API and enforce project scope", async () => {
  const options = { agentSessionId: sessionId };
  const forward = JSON.parse(
    await executeTool(
      "proxy",
      { action: "create", port: upstream.port, mode: "path", ttl_minutes: 2 },
      options,
    ),
  );
  expect(forward.session_id).toBe(sessionId);
  expect(
    JSON.parse(await executeTool("proxy", { action: "list" }, options)).forwards.some(
      (entry: PortForward) => entry.id === forward.id,
    ),
  ).toBe(true);
  await expect(
    executeTool(
      "proxy",
      { action: "list" },
      { ...options, projectScopes: [{ id: "foreign", name: "Foreign" }] },
    ),
  ).rejects.toThrow("outside selected projects");
  expect(
    JSON.parse(await executeTool("proxy", { action: "stop", id: forward.id }, options)).stopped,
  ).toBe(true);
  await expect(
    executeTool(
      "proxy",
      { action: "create", port: upstream.port, mode: "path", host: "remote" },
      options,
    ),
  ).rejects.toThrow();
});

test("should retain a literal marker in hostname routing and reject unknown matching hosts", async () => {
  const config = portProxy.config();
  try {
    const template = `http://orcmarker-preview-{id}.localhost:${server.port}`;
    expect(
      (await req(app, "PUT", "/settings/port-proxy", { ...config, hostname_template: template }))
        .status,
    ).toBe(200);
    const forward = await create("hostname");
    expect(forward.preview_url).toBe(`${template.replace("{id}", forward.id)}/`);
    const launch = await app.request(forward.launch_url, { headers: { Cookie: cookie } });
    const grant = /name="grant" value="([^"]+)"/.exec(await launch.text())?.[1];
    const preview = await app.request(`${forward.preview_url}_orc_proxy/launch`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant=${grant}`,
    });
    expect(preview.status).toBe(303);
    const previewCookie = preview.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(
      (await app.request(forward.preview_url, { headers: { Cookie: previewCookie } })).status,
    ).toBe(200);
    expect((await app.request(`${template.replace("{id}", "zzzzzz")}/api/health`)).status).toBe(
      404,
    );
  } finally {
    expect((await req(app, "PUT", "/settings/port-proxy", config)).status).toBe(200);
  }
});

test("should fail closed when disabled and discard all leases on daemon restart", async () => {
  const forward = await create();
  const config = portProxy.config();
  expect((await req(app, "PUT", "/settings/port-proxy", config)).status).toBe(200);
  expect(portProxy.get(forward.id).forward.id).toBe(forward.id);
  expect(
    (await req(app, "PUT", "/settings/port-proxy", { ...config, enabled: false })).status,
  ).toBe(200);
  expect((await fetch(forward.launch_url, { headers: { Cookie: cookie } })).status).toBe(404);
  expect((await req(app, "POST", path, { port: upstream.port, mode: "path" })).status).toBe(403);
  expect((await req(app, "GET", path)).status).toBe(200);
  expect((await req(app, "PUT", "/settings/port-proxy", { ...config, enabled: true })).status).toBe(
    200,
  );
  const restarted = await create();
  portProxy.close();
  expect((await fetch(restarted.launch_url, { headers: { Cookie: cookie } })).status).toBe(404);
});
