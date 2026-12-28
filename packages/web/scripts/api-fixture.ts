import { once } from "node:events";
import { createServer, type Server } from "node:net";

// Bind once. Vite 8's high-level listen() first probes wildcard addresses even
// with host set to loopback, prompting Windows to request firewall access.
export async function listenLoopback(server: Server, port = 0) {
  const listening = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1")
    throw new Error("Fixture must bind loopback");
  return address.port;
}

export async function reserveLoopbackPort(port = 0): Promise<{
  port: number;
  release: () => Promise<void>;
}> {
  const server = createServer();
  const assigned = await listenLoopback(server, port);
  let released: Promise<void> | undefined;
  return {
    port: assigned,
    release: () => {
      released ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return released;
    },
  };
}

export async function withRunningApis<T>(
  apis: { exited: Promise<number> }[],
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      operation(controller.signal),
      ...apis.map((api, index) =>
        api.exited.then((code): never => {
          throw new Error(`Browser shard ${index + 1} API exited unexpectedly with code ${code}`);
        }),
      ),
    ]);
  } finally {
    controller.abort();
  }
}
