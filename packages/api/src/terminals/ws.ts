import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { TerminalSink } from "./manager.js";
import { getTerminalManager } from "./service.js";

export interface TerminalSocketData {
  terminalId: string;
  since: number | null;
  sent: number;
  lagging: boolean;
  sink?: TerminalSink;
  detach?: () => void;
}

const WS_PATH = /^(?:\/api)?\/terminals\/([^/]+)\/ws$/;

const MIN_COLS = 2;
const MAX_COLS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 300;
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const MAX_REPLY_LENGTH = 4096;

export type ControlMessage =
  | { type: "resize"; cols: number; rows: number }
  | { type: "stop" }
  | { type: "ping" }
  | { type: "reply"; data: string }
  | null;

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseControl(text: string): ControlMessage {
  if (!text.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const msg = parsed as Record<string, unknown>;
  const keys = Object.keys(msg).length;
  if (msg.type === "stop" && keys === 1) return { type: "stop" };
  if (msg.type === "ping" && keys === 1) return { type: "ping" };
  if (
    msg.type === "reply" &&
    keys === 2 &&
    typeof msg.data === "string" &&
    msg.data.length > 0 &&
    msg.data.length <= MAX_REPLY_LENGTH
  ) {
    return { type: "reply", data: msg.data };
  }
  if (
    msg.type === "resize" &&
    keys === 3 &&
    inRange(msg.cols, MIN_COLS, MAX_COLS) &&
    inRange(msg.rows, MIN_ROWS, MAX_ROWS)
  ) {
    return { type: "resize", cols: msg.cols, rows: msg.rows };
  }
  return null;
}

export function terminalSocketTarget(pathname: string): string | null {
  const match = WS_PATH.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function handleTerminalUpgrade(
  req: Request,
  server: Server<TerminalSocketData>,
): Response | undefined | null {
  const url = new URL(req.url);
  const terminalId = terminalSocketTarget(url.pathname);
  if (!terminalId) return null;
  const ticket = url.searchParams.get("ticket");
  if (!ticket || !getTerminalManager().redeemTicket(ticket, terminalId)) {
    return new Response("Invalid or expired ticket", { status: 401 });
  }
  const since = Number(url.searchParams.get("since") ?? Number.NaN);
  const data: TerminalSocketData = {
    terminalId,
    since: Number.isSafeInteger(since) && since >= 0 ? since : null,
    sent: 0,
    lagging: false,
  };
  if (server.upgrade(req, { data })) return undefined;
  return new Response("WebSocket upgrade failed", { status: 400 });
}

function socketSink(ws: ServerWebSocket<TerminalSocketData>): TerminalSink {
  return {
    replay: (start, reset, modes) => {
      ws.data.lagging = false;
      ws.data.sent = start;
      ws.send(
        JSON.stringify(
          modes ? { type: "replay", start, reset, modes } : { type: "replay", start, reset },
        ),
      );
    },
    output: (data, end) => {
      if (ws.data.lagging) return;
      if (ws.getBufferedAmount() > HIGH_WATER_BYTES || ws.sendBinary(data) === 0) {
        ws.data.lagging = true;
        return;
      }
      ws.data.sent = end;
    },
    replayed: () => {
      ws.send(JSON.stringify({ type: "replay-end" }));
    },
    exit: (code) => {
      if (!ws.data.lagging) ws.send(JSON.stringify({ type: "exit", code }));
    },
    close: () => {
      ws.close(1000);
    },
  };
}

export const terminalWebsocket: WebSocketHandler<TerminalSocketData> = {
  maxPayloadLength: 1024 * 1024,
  open(ws: ServerWebSocket<TerminalSocketData>) {
    ws.data.sink = socketSink(ws);
    ws.data.detach = getTerminalManager().attach(ws.data.terminalId, ws.data.sink, ws.data.since);
  },
  drain(ws) {
    const { sink, lagging } = ws.data;
    if (!sink || !lagging) return;
    try {
      getTerminalManager().attach(ws.data.terminalId, sink, ws.data.sent);
    } catch {
      ws.close(1000);
    }
  },
  // Keystrokes arrive as binary frames and control messages as text frames, so typed text that
  // happens to look like JSON can never be taken for a control message.
  message(ws, message) {
    const manager = getTerminalManager();
    const { terminalId } = ws.data;
    if (typeof message !== "string") {
      manager.write(terminalId, message);
      return;
    }
    const control = parseControl(message);
    if (control?.type === "resize") manager.resize(terminalId, control.cols, control.rows);
    else if (control?.type === "stop") manager.stop(terminalId);
    else if (control?.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
    else if (control?.type === "reply" && ws.data.sink)
      manager.reply(terminalId, ws.data.sink, control.data);
  },
  close(ws) {
    ws.data.detach?.();
  },
};
