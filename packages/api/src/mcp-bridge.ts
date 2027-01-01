import { realpathSync } from "node:fs";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { installationIdentity } from "@orcai/core/installation";
import { type McpBridgeHello, McpBridgeHelloSchema, serveMcpBridge } from "@orcai/mcp/bridge";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { secretMatches } from "./lib/access-tokens.js";

const PATH = "/mcp/stdio/v1";
const HELLO_TIMEOUT_MS = 5_000;
const MAX_SOCKET_BYTES = 1024 * 1024;
const MAX_QUEUED_CHARS = 256 * 1024 * 1024;

export interface McpBridgeSocketData {
  bridge: {
    connection?: ReturnType<typeof serveMcpBridge>;
    timer?: ReturnType<typeof setTimeout>;
    drained?: () => void;
  };
}

export function handleMcpBridgeUpgrade(
  req: Request,
  server: Server<McpBridgeSocketData>,
): Response | undefined | null {
  if (new URL(req.url).pathname !== PATH) return null;
  const secret = configuredApiSecret(loadConfig().api.secret);
  const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!secret || !bearer || !secretMatches(bearer, secret))
    return new Response("Unauthorized", { status: 401 });
  return server.upgrade(req, { data: { bridge: {} } })
    ? undefined
    : new Response("WebSocket upgrade failed", { status: 400 });
}

function realPath(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function refusal(hello: McpBridgeHello): string | null {
  if (hello.installation !== installationIdentity().id)
    return "The ORC server belongs to another installation.";
  const db = realPath(loadConfig().db.path);
  if (!db || realPath(hello.db) !== db) return "The ORC server uses another database.";
  return null;
}

async function send(ws: ServerWebSocket<McpBridgeSocketData>, message: string, queued: number) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (queued > MAX_QUEUED_CHARS || ws.sendText(message) === 0) {
    ws.close(1013, "Client is not reading");
    return;
  }
  if (ws.getBufferedAmount() > MAX_SOCKET_BYTES)
    await new Promise<void>((done) => {
      ws.data.bridge.drained = done;
    });
}

function open(ws: ServerWebSocket<McpBridgeSocketData>, text: string) {
  const hello = McpBridgeHelloSchema.parse(JSON.parse(text));
  const refused = refusal(hello);
  if (refused) throw new Error(refused);
  ws.data.bridge.connection = serveMcpBridge(
    hello,
    (message, queued) => send(ws, message, queued),
    () => ws.close(1000),
  );
  ws.sendText(JSON.stringify({ ok: true }));
}

export const mcpBridgeWebsocket: WebSocketHandler<McpBridgeSocketData> = {
  open(ws) {
    ws.data.bridge.timer = setTimeout(() => ws.close(1008, "No hello"), HELLO_TIMEOUT_MS);
  },
  message(ws, message) {
    const { connection, timer } = ws.data.bridge;
    if (connection) {
      if (typeof message === "string") connection.end();
      else connection.write(message);
      return;
    }
    clearTimeout(timer);
    try {
      open(ws, String(message));
    } catch (error) {
      ws.sendText(JSON.stringify({ error: error instanceof Error ? error.message : "Refused" }));
      ws.close(1008, "Refused");
    }
  },
  drain(ws) {
    if (ws.getBufferedAmount() <= MAX_SOCKET_BYTES) ws.data.bridge.drained?.();
  },
  close(ws) {
    ws.data.bridge.drained?.();
    clearTimeout(ws.data.bridge.timer);
    ws.data.bridge.connection?.end();
  },
};
