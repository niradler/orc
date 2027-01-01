import { type BridgeTarget, bridgeTarget } from "./mcp-bridge-target.js";

const CONNECT_TIMEOUT_MS = 1_500;
const RUNNING_ATTEMPTS = 3;
const MAX_RETRY_MS = 5_000;
const CHUNK_BYTES = 256 * 1024;
const LOST =
  "The ORC server stopped before it answered. The call may or may not have finished; check before you retry. Reconnecting.";
const DOWN =
  "The ORC server is not running. Start it and retry; this connection recovers by itself.";

type Id = string | number;
type Message = {
  jsonrpc: "2.0";
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
type Link = { socket: WebSocket; generation: number };

function write(message: Message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(id: Id, message: string) {
  write({ jsonrpc: "2.0", id, error: { code: -32000, message } });
}

function parse(line: string): Message[] {
  try {
    const value = JSON.parse(line) as Message | Message[];
    return Array.isArray(value) ? value : [value];
  } catch {
    return [];
  }
}

function sendLine(socket: WebSocket, line: string) {
  const bytes = Buffer.from(`${line}\n`);
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES)
    socket.send(bytes.subarray(at, at + CHUNK_BYTES));
}

function connect({ url, secret, hello }: BridgeTarget): Promise<WebSocket | "refused" | null> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${secret}` },
    } as unknown as string[]);
    const finish = (result: WebSocket | "refused" | null) => {
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      if (result !== socket) socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), CONNECT_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify(hello));
    socket.onerror = socket.onclose = () => finish(null);
    socket.onmessage = ({ data }) =>
      finish(parse(String(data)).some((reply) => "ok" in reply) ? socket : "refused");
  });
}

function pipe(first: WebSocket, args: string[]) {
  const pending = new Set<Id>();
  const asked = new Map<string, Id>();
  let link: Link | null = null;
  let generation = 0;
  let initialize: { id: Id; line: string } | null = null;
  let initialized: string | null = null;
  let replaying = false;
  let ending = false;
  let partial = "";
  const decoder = new TextDecoder();

  const publicId = (id: Id) => `orc-${generation}-${JSON.stringify(id)}`;

  function exit() {
    process.stdout.write("", () => process.exit(0));
  }

  function fromServer(line: string) {
    let changed = false;
    const messages = parse(line).filter((message) => {
      if (message.method === undefined) {
        if (replaying && message.id === initialize?.id) {
          replaying = false;
          return false;
        }
        if (message.id !== undefined) pending.delete(message.id);
        return true;
      }
      if (message.id !== undefined) {
        const id = publicId(message.id);
        asked.set(id, message.id);
        message.id = id;
        changed = true;
      } else if (message.method === "notifications/cancelled") {
        const id = publicId(message.params?.requestId as Id);
        if (asked.delete(id)) {
          message.params = { ...message.params, requestId: id };
          changed = true;
        }
      }
      return true;
    });
    if (!changed && messages.length) process.stdout.write(line.endsWith("\n") ? line : `${line}\n`);
    else messages.forEach(write);
  }

  function attach(socket: WebSocket) {
    generation += 1;
    link = { socket, generation };
    socket.onmessage = ({ data }) => fromServer(String(data));
    socket.onclose = lost;
    if (!initialize) return;
    replaying = true;
    sendLine(socket, initialize.line);
    if (initialized) sendLine(socket, initialized);
  }

  function lost() {
    link = null;
    if (ending) return exit();
    for (const id of pending) {
      if (id === initialize?.id) initialize = null;
      fail(id, LOST);
    }
    pending.clear();
    for (const requestId of asked.keys())
      write({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "The ORC server stopped." },
      });
    asked.clear();
    replaying = false;
    console.error("ORC server connection lost; reconnecting.");
    void reconnect(250);
  }

  async function reconnect(delay: number) {
    await Bun.sleep(delay);
    const target = bridgeTarget(args);
    const socket = target && (await connect(target));
    if (!socket || socket === "refused") return reconnect(Math.min(delay * 2, MAX_RETRY_MS));
    attach(socket);
    console.error("Reconnected to the ORC server.");
  }

  function fromClient(line: string) {
    const messages = parse(line);
    let changed = false;
    const forwarded = messages.filter((message) => {
      if (message.method === undefined) {
        const id = asked.get(String(message.id));
        if (id === undefined) return message.id === undefined;
        asked.delete(String(message.id));
        message.id = id;
        changed = true;
        return true;
      }
      if (message.id === undefined) {
        if (message.method === "notifications/initialized") initialized = line;
        return true;
      }
      if (!link) {
        fail(message.id, DOWN);
        return false;
      }
      pending.add(message.id);
      if (message.method === "initialize") initialize = { id: message.id, line };
      return true;
    });
    if (!link || (messages.length && !forwarded.length)) return;
    if (!changed && forwarded.length === messages.length) sendLine(link.socket, line);
    else for (const message of forwarded) sendLine(link.socket, JSON.stringify(message));
  }

  function end() {
    if (ending) return;
    ending = true;
    if (!link) return exit();
    link.socket.send("end");
    setTimeout(exit, 2_000);
  }

  attach(first);
  process.stdout.on("error", () => process.exit(0));
  process.stdin.on("data", (chunk: Buffer) => {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) fromClient(line);
  });
  process.stdin.on("end", end);
  process.stdin.on("close", end);
}

/** Serves `orc mcp` through the running ORC server; false means this process must do it itself. */
export async function startMcpBridge(args: string[]): Promise<boolean> {
  const target = bridgeTarget(args);
  if (!target) return false;
  let socket = await connect(target);
  // A live loopback server can still refuse a connection while many processes start.
  for (let attempt = 1; !socket && target.running && attempt < RUNNING_ATTEMPTS; attempt++)
    socket = await connect(target);
  if (!socket || socket === "refused") return false;
  pipe(socket, args);
  return true;
}
