import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeBestEffort } from "@orcai/core/fs-cleanup";

const ENTRY = join(import.meta.dir, "index.ts");
const SECRET = "isolated-bridge-secret";
const FULL_HELPER = "MCP server running on stdio";

setDefaultTimeout(90_000);

interface Message {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown> & {
    tools?: { name: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

let root: string;
let home: string;
let port: number;
let env: Record<string, string>;
let daemon: Bun.Subprocess | undefined;

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port: free } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return free;
}

async function startDaemon() {
  daemon = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "daemon"], {
    cwd: root,
    env,
    stdin: "ignore",
    stdout: Bun.file(join(root, "daemon.log")),
    stderr: Bun.file(join(root, "daemon.err")),
    windowsHide: true,
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null);
    if (health?.ok) return;
    await Bun.sleep(100);
  }
  throw new Error(`Daemon did not start: ${await Bun.file(join(root, "daemon.err")).text()}`);
}

async function stopDaemon() {
  daemon?.kill();
  await daemon?.exited;
  daemon = undefined;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "orc-mcp-bridge-"));
  home = join(root, ".orc");
  port = await unusedPort();
  mkdirSync(home);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      api: { port, host: "127.0.0.1", secret: SECRET },
      agent_loop: { enabled: false },
    }),
  );
  env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(ORC_|CLAUDE_CODE_SESSION_ID$|CLAUDE_MODEL$)/.test(name),
    ),
  ) as Record<string, string>;
  Object.assign(env, { HOME: root, USERPROFILE: root, ORC_HOME: home });
  await startDaemon();
});

afterAll(async () => {
  await stopDaemon();
  removeTreeBestEffort(root);
});

function open(args: string[] = [], extra: Record<string, string> = {}, cwd = root) {
  const child = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "mcp", ...args], {
    cwd,
    env: { ...env, ...extra },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const inbox: Message[] = [];
  const waiters = new Set<() => void>();
  let stderr = "";
  const wake = () => {
    for (const waiter of waiters) waiter();
  };
  const reading = (async () => {
    let buffered = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      inbox.push(...lines.filter(Boolean).map((line) => JSON.parse(line) as Message));
      wake();
    }
  })();
  const logging = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      wake();
    }
  })();
  async function until<T>(find: () => T | undefined, what: string): Promise<T> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise<void>((done) => {
        const waiter = () => {
          clearTimeout(timer);
          waiters.delete(waiter);
          done();
        };
        const timer = setTimeout(waiter, 1_000);
        waiters.add(waiter);
      });
    }
    throw new Error(
      `Timed out waiting for ${what}: ${JSON.stringify(inbox).slice(-500)} ${stderr}`,
    );
  }
  let nextId = 0;
  const send = (message: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    child.stdin.flush();
  };
  const post = (method: string, params: object = {}) => {
    const id = ++nextId;
    send({ id, method, params });
    return id;
  };
  const answer = (id: number) =>
    until(() => inbox.find((m) => m.id === id && m.method === undefined), `reply ${id}`);
  const request = (method: string, params: object = {}) => answer(post(method, params));
  const call = (name: string, input: object = {}) =>
    request("tools/call", { name, arguments: input });
  return {
    child,
    send,
    post,
    answer,
    request,
    call,
    incoming: (method: string) =>
      until(() => inbox.find((m) => m.method === method), `incoming ${method}`),
    logged: (text: string) => until(() => (stderr.includes(text) ? true : undefined), text),
    stderr: () => stderr,
    async initialize(capabilities: object = {}) {
      const reply = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities,
        clientInfo: { name: "bridge-test", version: "0.0.0" },
      });
      expect(reply.result?.serverInfo).toMatchObject({ name: "orc" });
      send({ method: "notifications/initialized" });
    },
    async close() {
      child.stdin.end();
      const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "stuck")]);
      if (code === "stuck") child.kill();
      await Promise.all([child.exited, reading, logging]);
      return code;
    },
  };
}

type Session = ReturnType<typeof open>;

async function session(
  args: string[],
  extra: Record<string, string>,
  bridged: boolean,
  run: (mcp: Session) => Promise<void>,
  cwd?: string,
) {
  const mcp = open(args, extra, cwd);
  try {
    await mcp.initialize();
    await run(mcp);
    expect(await mcp.close()).toBe(0);
    expect(mcp.stderr().includes(FULL_HELPER)).toBe(!bridged);
  } finally {
    mcp.child.kill();
  }
}

const names = (reply: Message) => (reply.result?.tools ?? []).map((tool) => tool.name);

function rows<T>(sql: string, ...values: string[]) {
  const db = new Database(join(home, "orc.db"), { readonly: true });
  try {
    return db.query(sql).all(...values) as T[];
  } finally {
    db.close();
  }
}

test("refuses a socket without the secret or with a bad greeting", async () => {
  const url = `http://127.0.0.1:${port}/mcp/stdio/v1`;
  const upgrade = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  expect((await fetch(url, { headers: upgrade })).status).toBe(401);
  const wrong = { ...upgrade, Authorization: "Bearer wrong" };
  expect((await fetch(url, { headers: wrong })).status).toBe(401);

  const socket = new WebSocket(url.replace("http", "ws"), {
    headers: { Authorization: `Bearer ${SECRET}` },
  } as unknown as string[]);
  const replies: string[] = [];
  socket.onmessage = ({ data }) => replies.push(String(data));
  const closed = new Promise<number>((done) => {
    socket.onclose = ({ code }) => done(code);
  });
  socket.onopen = () => socket.send(JSON.stringify({ installation: crypto.randomUUID() }));
  expect(await closed).toBe(1008);
  expect(replies.join()).toContain("error");
});

test("serves the configured mode and the requested tools through the running server", async () => {
  await session([], {}, true, async (mcp) => {
    expect(names(await mcp.request("tools/list"))).toContain("tool_search");
    const reply = await mcp.call("tool_invoke", { name: "context", arguments: {} });
    expect(reply.result?.isError).not.toBe(true);
    expect(Array.isArray(reply.result?.structuredContent?.tasks)).toBe(true);
  });
  await session(["--mode", "full"], {}, true, async (mcp) => {
    const listed = names(await mcp.request("tools/list"));
    expect(listed).toContain("context");
    expect(listed).toContain("project_list");
  });
  await session(
    ["--mode=full", "--include", "context,project_list", "--exclude", "context"],
    {},
    true,
    async (mcp) => {
      expect(names(await mcp.request("tools/list"))).toEqual(["project_list"]);
    },
  );
});

test("lists the same tools with and without a server", async () => {
  const listed: string[][] = [];
  for (const bridged of [true, false])
    await session(
      ["--mode", "full", "--exclude", "context"],
      bridged ? {} : { ORC_API_PORT: String(await unusedPort()) },
      bridged,
      async (mcp) => {
        listed.push(names(await mcp.request("tools/list")).sort());
      },
    );
  expect(listed[0]?.length).toBeGreaterThan(20);
  expect(listed[0]).toEqual(listed[1] as string[]);
});

test("keeps each caller's identity and project, and adds no session for an outside app", async () => {
  const sessions = () => rows<{ id: string }>("SELECT id FROM gateway_sessions").length;
  const before = sessions();
  await session(["--mode", "full"], {}, true, async (mcp) => {
    for (const name of ["alpha", "beta"]) {
      const reply = await mcp.call("project_create", { name });
      expect(reply.result?.isError).not.toBe(true);
    }
  });
  const callers = ["alpha", "beta"].map((project) => ({
    project,
    extra: {
      ORC_ACTIVE_PROJECT: project,
      ORC_AGENT: `agent-${project}`,
      CLAUDE_MODEL: "model-x",
    },
  }));
  await Promise.all(
    callers.map(({ project, extra }) =>
      session(["--mode", "full"], extra, true, async (mcp) => {
        const reply = await mcp.call("memory_create", {
          name: `note-${project}`,
          description: "bridge",
          content: `written by ${project}`,
        });
        expect(JSON.stringify(reply)).not.toContain('"isError":true');
      }),
    ),
  );
  for (const { project } of callers)
    expect(
      rows(
        "SELECT m.author, p.name AS project FROM memories m JOIN projects p ON p.id = m.project_id WHERE m.name = ?",
        `note-${project}`,
      ),
    ).toEqual([{ author: `agent-${project}/model-x`, project }]);
  expect(sessions()).toBe(before);
});

test("passes questions from the server to the app and the answer back", async () => {
  const mcp = open();
  try {
    await mcp.initialize({ elicitation: { form: {} } });
    const id = mcp.post("tools/call", {
      name: "tool_execute",
      arguments: {
        code: `const r = await tools.elicit("Pick", { type: "object", properties: { color: { type: "string" } } }); return r.content.color;`,
      },
    });
    const question = await mcp.incoming("elicitation/create");
    expect(question.params?.message).toBe("Pick");
    mcp.send({ id: question.id, result: { action: "accept", content: { color: "red" } } });
    expect((await mcp.answer(id)).result?.structuredContent?.result).toBe("red");
    expect(await mcp.close()).toBe(0);
    expect(mcp.stderr()).not.toContain(FULL_HELPER);
  } finally {
    mcp.child.kill();
  }
});

test("serves large messages in both directions", async () => {
  const body = "é\n".repeat(700_000);
  await session(["--mode", "full"], {}, true, async (mcp) => {
    await mcp.call("project_create", { name: "large" });
    const task = await mcp.call("task_create", { project: "large", title: "Large", body });
    expect(JSON.stringify(task).slice(-300)).not.toContain("isError");
    expect(rows("SELECT length(body) AS size FROM tasks WHERE title = 'Large'")).toEqual([
      { size: body.length },
    ]);
    const list = await mcp.call("task_list", { project: "large" });
    expect(list.result?.isError).not.toBe(true);
  });
});

test("fails open calls when the server stops and recovers when it is back", async () => {
  const mcp = open();
  try {
    await mcp.initialize({ elicitation: { form: {} } });
    const ask = { code: `return await tools.elicit("Wait", { type: "object", properties: {} });` };
    const waiting = mcp.post("tools/call", { name: "tool_execute", arguments: ask });
    const question = await mcp.incoming("elicitation/create");
    await stopDaemon();
    expect((await mcp.answer(waiting)).error?.message).toContain("may or may not have finished");
    const cancelled = await mcp.incoming("notifications/cancelled");
    expect(cancelled.params?.requestId).toBe(question.id as string);
    expect((await mcp.request("tools/list")).error?.message).toContain("not running");

    await startDaemon();
    await mcp.logged("Reconnected");
    mcp.send({ id: question.id, result: { action: "accept", content: {} } });
    const reply = await mcp.call("tool_invoke", { name: "context", arguments: {} });
    expect(reply.result?.isError).not.toBe(true);
    expect(await mcp.close()).toBe(0);
    expect(mcp.stderr()).not.toContain(FULL_HELPER);
  } finally {
    mcp.child.kill();
    if (!daemon) await startDaemon();
  }
});

test("tries again when a live server drops the first connection", async () => {
  const other = join(root, "second-home");
  for (const file of ["config.json", join("identity", "identity.json")]) {
    mkdirSync(dirname(join(other, file)), { recursive: true });
    copyFileSync(join(home, file), join(other, file));
  }
  let connections = 0;
  const proxy = createServer((client) => {
    connections += 1;
    if (connections === 1) return client.destroy();
    const upstream = connect(port, "127.0.0.1");
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const proxyPort = (proxy.address() as { port: number }).port;
  const extra = {
    ORC_HOME: other,
    ORC_DB_PATH: join(home, "orc.db"),
    ORC_API_PORT: String(proxyPort),
  };
  const record = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
  const list = async (mcp: Session) => {
    expect(names(await mcp.request("tools/list"))).toContain("tool_search");
  };
  try {
    await session([], extra, false, list, other);
    expect(connections).toBe(1);

    connections = 0;
    writeFileSync(
      join(other, "daemon.json"),
      JSON.stringify({ ...record, pid: process.pid, port: proxyPort }),
    );
    await session([], extra, true, list, other);
    expect(connections).toBe(2);

    connections = 0;
    const base = { ORC_API_PORT: "", ORC_API_BASE: `http://127.0.0.1:${proxyPort}` };
    await session([], { ...extra, ...base }, true, list, other);
    expect(connections).toBe(2);
  } finally {
    proxy.close();
  }
});

test("runs the full helper when the server is not a match", async () => {
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".orc"), { recursive: true });
  writeFileSync(
    join(workspace, ".orc", "config.json"),
    JSON.stringify({ context: { layer1_task_limit: 1 } }),
  );
  const cases: [Record<string, string>, string?][] = [
    [{ ORC_API_SECRET: "wrong" }],
    [{ ORC_API_SECRET: "" }],
    [{ ORC_DB_PATH: join(root, "other.db") }],
    [{ ORC_HOME: join(root, "other-home"), ORC_API_PORT: String(port), ORC_API_SECRET: SECRET }],
    [{ ORC_RULES_ENABLED: "false" }],
    [{}, workspace],
  ];
  await Promise.all(
    cases.map(([extra, cwd]) =>
      session(
        ["--mode", "full"],
        extra,
        false,
        async (mcp) => {
          expect((await mcp.call("context")).result?.isError).not.toBe(true);
        },
        cwd,
      ),
    ),
  );
});

test("runs the full helper when the server does not know this bridge or never answers", async () => {
  const unknown = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("Not found", { status: 404 }),
  });
  const silent = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("ok")),
    websocket: { message() {} },
  });
  try {
    for (const server of [unknown, silent])
      await session([], { ORC_API_PORT: String(server.port) }, false, async (mcp) => {
        expect(names(await mcp.request("tools/list"))).toContain("tool_search");
      });
  } finally {
    unknown.stop(true);
    silent.stop(true);
  }
});

test("never writes the secret to a log", async () => {
  const mcp = open();
  await mcp.initialize();
  await mcp.close();
  const logs = join(home, "logs");
  const files = readdirSync(logs, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  files.push(join(root, "daemon.log"), join(root, "daemon.err"));
  for (const file of files) expect(readFileSync(file, "utf8")).not.toContain(SECRET);
  expect(mcp.stderr()).not.toContain(SECRET);
});
