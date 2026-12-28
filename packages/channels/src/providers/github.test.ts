import { afterEach, expect, test } from "bun:test";
import type { ChannelConnection } from "@orcai/core/channels";
import { githubTransport } from "./github.js";

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("relay rebuilds its hook after GitHub deletes it on socket close", async () => {
  const base = "/repos/demo/workspace";
  const hooks = new Map<string, boolean>();
  const requests: string[] = [];
  let next = 0;
  let socket: import("bun").ServerWebSocket<{ hook: string }> | undefined;
  const github = Bun.serve<{ hook: string }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const { pathname } = url;
      const method = request.method;
      if (pathname === "/forward") {
        const hook = url.searchParams.get("hook") ?? "";
        if (hooks.has(hook) && server.upgrade(request, { data: { hook } })) return;
        return new Response(null, { status: 404 });
      }
      requests.push(`${method} ${pathname}`);
      if (method === "GET" && pathname === "/user") return Response.json({ id: 42, login: "me" });
      if (method === "POST" && pathname === `${base}/hooks`) {
        const id = String(++next);
        hooks.set(id, false);
        return Response.json(
          { id: Number(id), ws_url: `ws://127.0.0.1:${server.port}/forward?hook=${id}` },
          { status: 201 },
        );
      }
      const hook = pathname.match(/^\/repos\/demo\/workspace\/hooks\/(\d+)$/)?.[1] ?? "";
      if (!hooks.has(hook)) return new Response(null, { status: 404 });
      if (method === "PATCH") {
        hooks.set(hook, true);
        return Response.json({ active: true });
      }
      if (method === "DELETE") {
        hooks.delete(hook);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      open: (ws) => {
        socket = ws;
      },
      message: () => {},
      close: (ws) => {
        hooks.delete(ws.data.hook);
      },
    },
  });
  servers.push(github);
  let cursor: string | undefined;
  const transport = githubTransport(github.url.origin, (url) => url.host === github.url.host)(
    {
      id: "relay",
      name: "relay",
      provider: "github",
      enabled: true,
      credentials: {},
      config: { repository: "demo/workspace" },
      targets: [],
      routes: [],
    } as unknown as ChannelConnection,
    { token: "fixture" },
    { loadCursor: () => cursor, saveCursor: (value) => (cursor = value) },
  );
  const codes: string[] = [];
  let recovered: () => void = () => {};
  const healed = new Promise<void>((resolve) => {
    recovered = resolve;
  });
  await transport.start(
    () => {},
    (code) => {
      codes.push(code);
      if (!code && codes.length > 1) recovered();
    },
  );
  expect(codes).toEqual([""]);
  codes.length = 0;
  expect([...hooks]).toEqual([["1", true]]);
  socket?.close();
  await Promise.race([healed, Bun.sleep(12_000)]);
  expect(codes[0]).toBe("socket_disconnected");
  expect(codes.at(-1)).toBe("");
  expect([...hooks]).toEqual([["2", true]]);
  expect(cursor).toBe("2");
  expect(requests).toContain(`POST ${base}/hooks`);
  await transport.stop();
  expect(hooks.size).toBe(0);
}, 20_000);
