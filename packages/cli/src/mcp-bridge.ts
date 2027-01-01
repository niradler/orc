import { type BridgeTarget, bridgeTarget } from "./mcp-bridge-target.js";

const CONNECT_TIMEOUT_MS = 1_500;
const RUNNING_ATTEMPTS = 3;
const MAX_RETRY_MS = 5_000;
const CHUNK_BYTES = 256 * 1024;
const LOST =
  "The connection to the ORC server was lost before it answered. The call may or may not have finished; check before you retry. Reconnecting.";
const NOT_READING =
  "ORC closed this connection because too many unread results were waiting. The call may or may not have finished; check before you retry. Reconnecting.";
const UNREACHABLE = "The ORC server is not running or cannot be reached.";

type Id = string | number;
type Message = {
  jsonrpc: "2.0";
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
type Attempt = { socket: WebSocket } | { reason: string; refused: boolean };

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

function httpReason(status: string) {
  if (status === "401") return "The ORC server did not accept the configured API secret.";
  if (status === "404")
    return "The server at the configured address does not offer this connection; it may be an older ORC version.";
  return `The server at the configured address answered with HTTP ${status}.`;
}

function connect({ url, secret, hello }: BridgeTarget): Promise<Attempt> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${secret}` },
    } as unknown as string[]);
    const finish = (result: Attempt) => {
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      if (!("socket" in result)) socket.close();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ reason: "The ORC server did not answer in time.", refused: false }),
      CONNECT_TIMEOUT_MS,
    );
    socket.onopen = () => socket.send(JSON.stringify(hello));
    socket.onclose = () => finish({ reason: UNREACHABLE, refused: false });
    socket.onerror = (event) => {
      const status = /status code: (\d{3})/.exec((event as ErrorEvent).message ?? "")?.[1];
      finish({ reason: status ? httpReason(status) : UNREACHABLE, refused: Boolean(status) });
    };
    socket.onmessage = ({ data }) => {
      const reply = parse(String(data))[0];
      if (reply && "ok" in reply) return finish({ socket });
      const error = typeof reply?.error === "string" ? reply.error : "The ORC server refused.";
      const reason = error.replaceAll(secret, "***").replace(/\s+/g, " ").slice(0, 300);
      finish({ reason, refused: true });
    };
  });
}

function pipe(first: WebSocket, args: string[]) {
  const pending = new Set<Id>();
  const asked = new Map<string, Id>();
  let link: WebSocket | null = null;
  let unavailable = UNREACHABLE;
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
    link = socket;
    socket.onmessage = ({ data }) => fromServer(String(data));
    socket.onclose = lost;
    if (!initialize) return;
    replaying = true;
    sendLine(socket, initialize.line);
    if (initialized) sendLine(socket, initialized);
  }

  function lost({ code }: CloseEvent) {
    link = null;
    unavailable = UNREACHABLE;
    const message = code === 1013 ? NOT_READING : LOST;
    if (ending) return exit();
    for (const id of pending) {
      if (id === initialize?.id) initialize = null;
      fail(id, message);
    }
    pending.clear();
    for (const requestId of asked.keys())
      write({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "The connection to the ORC server was lost." },
      });
    asked.clear();
    replaying = false;
    console.error("ORC server connection lost; reconnecting.");
    void reconnect(250);
  }

  async function reconnect(delay: number) {
    await Bun.sleep(delay);
    const target = bridgeTarget(args);
    const attempt: Attempt =
      target && typeof target === "object"
        ? await connect(target)
        : { reason: target ?? UNREACHABLE, refused: true };
    if (!("socket" in attempt)) {
      if (attempt.refused && attempt.reason !== unavailable)
        console.error(`Cannot reconnect: ${attempt.reason}`);
      unavailable = attempt.reason;
      return reconnect(Math.min(delay * 2, MAX_RETRY_MS));
    }
    attach(attempt.socket);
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
        if (message.method === "notifications/cancelled")
          pending.delete(message.params?.requestId as Id);
        return true;
      }
      if (!link) {
        fail(
          message.id,
          `${unavailable} This call did not run. The connection keeps trying and recovers by itself.`,
        );
        return false;
      }
      pending.add(message.id);
      if (message.method === "initialize") initialize = { id: message.id, line };
      return true;
    });
    if (!link || (messages.length && !forwarded.length)) return;
    if (!changed && forwarded.length === messages.length) sendLine(link, line);
    else for (const message of forwarded) sendLine(link, JSON.stringify(message));
  }

  function end() {
    if (ending) return;
    ending = true;
    if (!link) return exit();
    link.send("end");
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

function useFullHelper(reason: string) {
  console.error(`Running the full ORC helper in this process. ${reason}`);
  return false;
}

/** Serves `orc mcp` through the running ORC server; false means this process must do it itself. */
export async function startMcpBridge(args: string[]): Promise<boolean> {
  const target = bridgeTarget(args);
  if (!target) return false;
  if (typeof target === "string") return useFullHelper(target);
  let result = await connect(target);
  // A live loopback server can still refuse a connection while many processes start.
  for (let attempt = 1; target.running && attempt < RUNNING_ATTEMPTS; attempt++) {
    if ("socket" in result || result.refused) break;
    result = await connect(target);
  }
  if (!("socket" in result)) return useFullHelper(result.reason);
  pipe(result.socket, args);
  return true;
}
