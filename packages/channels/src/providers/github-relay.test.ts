import { expect, test } from "bun:test";
import { ChannelConnectionSchema } from "@orcai/core/channels";
import { githubTransport } from "./github.js";

test("GitHub relay recreates its hook after GitHub drops the socket and deletes the hook", async () => {
  const base = "/repos/demo/workspace/hooks";
  const hooks = new Set<number>();
  const requests: string[] = [];
  const sockets = new Map<number, import("bun").ServerWebSocket<{ hook: number }>>();
  let next = 0;
  const github = Bun.serve<{ hook: number }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/forward") {
        const hook = Number(searchParams.get("hook"));
        // A deleted hook's ws_url never accepts a socket again.
        if (!hooks.has(hook)) return new Response(null, { status: 404 });
        if (server.upgrade(request, { data: { hook } })) return;
      }
      requests.push(`${request.method} ${pathname}`);
      if (request.method === "GET" && pathname === "/user")
        return Response.json({ id: 42, login: "owner" });
      if (request.method === "POST" && pathname === base) {
        const id = ++next;
        hooks.add(id);
        return Response.json(
          { id, ws_url: `ws://127.0.0.1:${server.port}/forward?hook=${id}` },
          { status: 201 },
        );
      }
      const id = Number(pathname.match(/\/hooks\/(\d+)$/)?.[1]);
      if (request.method === "PATCH" && hooks.has(id)) return Response.json({ active: true });
      if (request.method === "DELETE" && hooks.delete(id))
        return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    },
    websocket: {
      open: (ws) => {
        sockets.set(ws.data.hook, ws);
      },
      close: (ws) => {
        // GitHub removes a CLI forwarder hook when its socket closes.
        hooks.delete(ws.data.hook);
        sockets.delete(ws.data.hook);
      },
      message: () => {},
    },
  });
  let cursor: string | undefined;
  const statuses: string[] = [];
  const transport = githubTransport(github.url.origin, (url) => url.host === github.url.host, 20)(
    ChannelConnectionSchema.parse({
      id: "gh",
      name: "GitHub",
      provider: "github",
      config: { repository: "demo/workspace", transport: "relay" },
    }),
    { token: "fixture" },
    { loadCursor: () => cursor, saveCursor: (value) => (cursor = value) },
  );
  try {
    await transport.start(
      () => {},
      (code) => statuses.push(code),
    );
    expect([...hooks]).toEqual([1]);
    expect(cursor).toBe("1");
    sockets.get(1)?.close();
    for (let wait = 0; wait < 200 && !(statuses.at(-1) === "" && sockets.has(2)); wait++)
      await Bun.sleep(10);
    expect(statuses).toEqual(["socket_disconnected", ""]);
    expect([...hooks]).toEqual([2]);
    expect([...sockets.keys()]).toEqual([2]);
    expect(cursor).toBe("2");
    expect(requests).toContain(`PATCH ${base}/2`);
  } finally {
    await transport.stop();
    await github.stop(true);
  }
  expect(hooks.size).toBe(0);
});
