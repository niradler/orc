import { expect, spyOn, test } from "bun:test";
import { Server } from "node:net";
import { createServer } from "vite";
import { listenLoopback, reserveLoopbackPort, withRunningApis } from "../../scripts/api-fixture.js";

test("should keep all shard ports reserved until their API starts", async () => {
  const ports: Awaited<ReturnType<typeof reserveLoopbackPort>>[] = [];
  try {
    for (let index = 0; index < 4; index++) ports.push(await reserveLoopbackPort());
    expect(new Set(ports.map((entry) => entry.port)).size).toBe(4);
    for (const entry of ports)
      await expect(reserveLoopbackPort(entry.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    const first = ports[0];
    if (!first) throw new Error("Missing first reservation");
    await first.release();
    await first.release();
    const replacement = await reserveLoopbackPort(first.port);
    await replacement.release();
  } finally {
    await Promise.all(ports.map((entry) => entry.release()));
  }
});

test("should reject a dead owned API even when another server is healthy", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("healthy"),
  });
  const child = Bun.spawn([process.execPath, "-e", "process.exit(17)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  let operationSignal: AbortSignal | undefined;
  try {
    await expect(
      withRunningApis([child], async (signal) => {
        operationSignal = signal;
        expect((await fetch(server.url)).ok).toBe(true);
        await child.exited;
        await Bun.sleep(100);
      }),
    ).rejects.toThrow("API exited unexpectedly with code 17");
    expect(operationSignal?.aborted).toBe(true);
  } finally {
    server.stop(true);
    await child.exited;
  }
});

test("Vite preview binds and reuses loopback without wildcard port probes", async () => {
  const bind = spyOn(Server.prototype, "listen").mockImplementation(() => {
    throw new Error("Unexpected Vite net port probe");
  });
  let port = 0;
  try {
    for (let i = 0; i < 2; i++) {
      const vite = await createServer({
        configFile: false,
        logLevel: "silent",
        server: { host: "127.0.0.1", port },
        optimizeDeps: { noDiscovery: true },
      });
      try {
        if (!vite.httpServer) throw new Error("No fixture server");
        const assigned = await listenLoopback(vite.httpServer, port);
        if (port) expect(assigned).toBe(port);
        expect(assigned).toBeGreaterThan(0);
        port = assigned;
      } finally {
        await vite.close();
      }
    }
    expect(bind).not.toHaveBeenCalled();
  } finally {
    bind.mockRestore();
  }
});
