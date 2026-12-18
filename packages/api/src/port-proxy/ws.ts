import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { authorizeProxy, proxyError, proxyTarget, upstreamHeaders } from "./http.js";
import { portProxy } from "./manager.js";

const BUFFER_LIMIT = 4 * 1024 * 1024;

export interface ProxySocketData {
  kind: "port-proxy";
  upstream: WebSocket;
  connection: ReturnType<typeof portProxy.attach>;
  buffered: (string | ArrayBuffer)[];
  unbuffer: () => void;
}

export async function handleProxyUpgrade(
  req: Request,
  server: Server<ProxySocketData>,
): Promise<Response | undefined | null> {
  const target = proxyTarget(req);
  if (!target) return null;
  let connection: ReturnType<typeof portProxy.attach> | undefined;
  let upstream: WebSocket | undefined;
  try {
    const identity = await authorizeProxy(req, target);
    const lease = portProxy.get(target.id);
    connection = portProxy.attach(target.id, identity);
    const headers = await upstreamHeaders(req, lease.forward.port);
    const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    for (const header of [
      "sec-websocket-key",
      "sec-websocket-version",
      "sec-websocket-extensions",
      "sec-websocket-protocol",
    ])
      headers.delete(header);
    upstream = new WebSocket(`ws://127.0.0.1:${lease.forward.port}${target.path}`, {
      protocols,
      headers,
    });
    upstream.binaryType = "arraybuffer";
    const socket = upstream;
    const active = connection;
    const buffered: (string | ArrayBuffer)[] = [];
    let bytes = 0;
    const buffer = (event: MessageEvent): void => {
      const data = event.data as string | ArrayBuffer;
      bytes += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      if (bytes > BUFFER_LIMIT) {
        active.controller.abort();
        return;
      }
      buffered.push(data);
    };
    socket.addEventListener("message", buffer);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => active.controller.abort(), 10_000);
      timeout.unref();
      const cleanup = (): void => {
        clearTimeout(timeout);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);
        active.controller.signal.removeEventListener("abort", aborted);
      };
      const opened = (): void => {
        cleanup();
        resolve();
      };
      const failed = (): void => {
        cleanup();
        reject(new Error("Upstream WebSocket unavailable"));
      };
      const aborted = (): void => {
        socket.terminate();
        failed();
      };
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener("error", failed, { once: true });
      socket.addEventListener("close", failed, { once: true });
      active.controller.signal.addEventListener("abort", aborted, { once: true });
      if (active.controller.signal.aborted) aborted();
    });
    if (active.controller.signal.aborted || socket.readyState !== WebSocket.OPEN)
      throw new Error("Forward revoked during connection");
    // Negotiate upstream first: echoing the browser's first offer would lie when
    // the app selects a later protocol. Buffer the app's initial HMR messages.
    const upgraded = server.upgrade(req, {
      data: {
        kind: "port-proxy",
        upstream: socket,
        connection: active,
        buffered,
        unbuffer: () => socket.removeEventListener("message", buffer),
      },
      ...(socket.protocol ? { headers: { "Sec-WebSocket-Protocol": socket.protocol } } : {}),
    });
    if (upgraded) return undefined;
    throw new Error("WebSocket upgrade failed");
  } catch (error) {
    upstream?.terminate();
    connection?.release();
    return proxyError(error);
  }
}

function terminate(ws: ServerWebSocket<ProxySocketData>): void {
  ws.data.upstream.terminate();
  ws.terminate();
  ws.data.connection.release();
}

export const proxyWebsocket: WebSocketHandler<ProxySocketData> = {
  open(ws) {
    const { upstream, connection } = ws.data;
    ws.data.unbuffer();
    if (connection.controller.signal.aborted || upstream.readyState !== WebSocket.OPEN) {
      terminate(ws);
      return;
    }
    connection.controller.signal.addEventListener("abort", () => terminate(ws), { once: true });
    const send = (data: string | ArrayBuffer): void => {
      if (connection.controller.signal.aborted) return;
      if (ws.getBufferedAmount() > BUFFER_LIMIT || ws.send(data) === 0) terminate(ws);
    };
    upstream.addEventListener("message", (event) => send(event.data));
    upstream.addEventListener("close", () => {
      ws.close(1000);
      connection.release();
    });
    upstream.addEventListener("error", () => terminate(ws));
    for (const data of ws.data.buffered) send(data);
    ws.data.buffered = [];
  },
  message(ws, message) {
    const { upstream, connection } = ws.data;
    if (connection.controller.signal.aborted) return;
    if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > BUFFER_LIMIT) {
      terminate(ws);
      return;
    }
    upstream.send(message);
  },
  close(ws) {
    ws.data.unbuffer();
    ws.data.upstream.terminate();
    ws.data.connection.release();
  },
};
