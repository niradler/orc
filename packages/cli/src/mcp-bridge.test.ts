import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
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
const FALLBACK = "Running the full ORC helper in this process.";
const SOCKET_ATTEMPTS = 3;

setDefaultTimeout(90_000);

interface Message {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown> & {
    tools?: { name: string }[];
    structuredContent?: Record<string, unknown>;
    content?: { text?: string }[];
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
    inbox,
    send,
    post,
    answer,
    request,
    call,
    incoming: (method: string, nth = 0) =>
      until(() => inbox.filter((m) => m.method === method)[nth], `incoming ${method}`),
    logged: (text: string, nth = 1) =>
      until(() => (stderr.split(text).length > nth ? true : undefined), text),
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
    expect(mcp.stderr().includes(FALLBACK)).toBe(!bridged);
  } finally {
    mcp.child.kill();
  }
}

const script = (code: string) => ({ name: "tool_execute", arguments: { code } });
const ASK = `await tools.elicit("Wait", { type: "object", properties: { color: { type: "string" } } })`;
const accept = (color: string) => ({ action: "accept", content: { color } });

/** One raw connection; only a socket that never opened is tried again. */
async function greet(hello: object): Promise<{ code: number; reply: string }> {
  for (let attempt = 1; ; attempt++) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/mcp/stdio/v1`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    } as unknown as string[]);
    let opened = false;
    let reply = "";
    socket.onopen = () => {
      opened = true;
      socket.send(JSON.stringify(hello));
    };
    socket.onmessage = ({ data }) => {
      reply += String(data);
      if (reply.includes('"ok"')) socket.close(1000);
    };
    const code = await new Promise<number>((done) => {
      socket.onclose = (event) => done(event.code);
    });
    if (opened || attempt === SOCKET_ATTEMPTS) return { code, reply };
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

  const installation = JSON.parse(readFileSync(join(home, "identity", "identity.json"), "utf8")).id;
  const good = { installation, db: join(home, "orc.db"), pid: 1, cwd: root, env: {} };
  expect((await greet(good)).reply).toContain('"ok"');
  const malformed = await greet({ installation });
  expect(malformed.code).toBe(1008);
  expect(malformed.reply).toContain("error");
  const foreign = await greet({ ...good, installation: crypto.randomUUID() });
  expect(foreign.code).toBe(1008);
  expect(foreign.reply).toContain("another installation");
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
      ORC_SESSION_ID: `session-${project}`,
    },
  }));
  await Promise.all(
    callers.map(({ project, extra }) =>
      session([], extra, true, async (mcp) => {
        const reply = await mcp.call("tool_invoke", {
          name: "memory_create",
          arguments: {
            name: `note-${project}`,
            description: "bridge",
            content: `written by ${project}`,
          },
        });
        expect(JSON.stringify(reply)).not.toContain('"isError":true');
        const scripted = await mcp.call("tool_execute", {
          code: `return await tools.allSettled([1, 2, 3].map((i) => ({ name: "memory_create", args: { name: "scripted-${project}-" + i, description: "bridge", content: "text " + i } })));`,
        });
        expect(scripted.result?.isError).not.toBe(true);
      }),
    ),
  );
  for (const { project } of callers)
    expect(
      rows(
        "SELECT m.name, m.author, m.session_id, p.name AS project FROM memories m JOIN projects p ON p.id = m.project_id WHERE m.name LIKE ? ORDER BY m.name",
        `%-${project}%`,
      ),
    ).toEqual(
      [`note-${project}`, ...[1, 2, 3].map((i) => `scripted-${project}-${i}`)].map((name) => ({
        name,
        author: `agent-${project}/model-x`,
        session_id: `session-${project}`,
        project,
      })),
    );
  expect(sessions()).toBe(before);
});

test("uses the folder of the app, not the folder of the server", async () => {
  const agentFile = (folder: string) => join(folder, ".apm", "agents", "shared.agent.md");
  const write = (folder: string, text: string) => {
    mkdirSync(dirname(agentFile(folder)), { recursive: true });
    writeFileSync(agentFile(folder), `---\nname: shared\ndescription: ${text}\n---\n${text}\n`);
  };
  write(root, "server copy");
  for (const bridged of [true, false]) {
    const folder = join(root, `app-${bridged}`);
    write(folder, "app copy");
    const extra = bridged ? {} : { ORC_API_PORT: String(await unusedPort()) };
    await session(
      ["--mode", "full"],
      extra,
      bridged,
      async (mcp) => {
        const read = async () =>
          JSON.parse(
            String((await mcp.call("agent_read", { id: "shared" })).result?.content?.[0]?.text),
          );
        const found = await read();
        expect(found.raw).toContain("app copy");
        const listed = JSON.stringify(await mcp.call("agent_list"));
        expect(listed).toContain("app copy");
        expect(listed).not.toContain("server copy");
        await mcp.call("agent_update", {
          id: "shared",
          content: found.raw.replaceAll("app copy", "edited copy"),
          expected_raw: found.raw,
          expected_path: found.path,
        });
        expect(readFileSync(agentFile(folder), "utf8")).toContain("edited copy");
        const { raw } = await read();
        const deleted = await mcp.call("agent_delete", { id: "shared", expected_raw: raw });
        expect(deleted.result?.isError).not.toBe(true);
      },
      folder,
    );
    expect(existsSync(agentFile(folder))).toBe(false);
    expect(readFileSync(agentFile(root), "utf8")).toContain("server copy");
  }
});

test("runs a job without a folder in the folder of the app", async () => {
  const folder = join(root, "job-app");
  mkdirSync(folder);
  await session(
    ["--mode", "full"],
    {},
    true,
    async (mcp) => {
      const created = await mcp.call("job_create", {
        name: "where",
        command: "pwd",
        trigger_type: "manual",
      });
      expect(JSON.stringify(created)).not.toContain('"isError":true');
      const run = await mcp.call("job_run", { name: "where" });
      expect(run.result?.isError).not.toBe(true);
      const deadline = Date.now() + 15_000;
      let output: { status: string; stdout: string | null }[] = [];
      while (Date.now() < deadline && output[0]?.status !== "success") {
        await Bun.sleep(100);
        output = rows("SELECT status, stdout FROM job_runs");
      }
      expect(output[0]?.stdout).toContain("job-app");
    },
    folder,
  );
});

test("gives each app its own limit of running scripts", async () => {
  const [busy, other] = [open(), open()];
  try {
    for (const mcp of [busy, other]) await mcp.initialize({ elicitation: { form: {} } });
    const waiting = [0, 1, 2, 3].map(() => busy.post("tools/call", script(`return ${ASK};`)));
    const questions = await Promise.all(
      waiting.map((_, nth) => busy.incoming("elicitation/create", nth)),
    );
    expect(JSON.stringify(await busy.request("tools/call", script("return 1;")))).toContain("busy");
    const free = await other.request("tools/call", script("return 7;"));
    expect(free.result?.structuredContent?.result).toBe(7);
    for (const question of questions) busy.send({ id: question.id, result: accept("red") });
    for (const id of waiting) expect((await busy.answer(id)).result?.isError).not.toBe(true);
    const after = await busy.request("tools/call", script("return 8;"));
    expect(after.result?.structuredContent?.result).toBe(8);
  } finally {
    for (const mcp of [busy, other]) mcp.child.kill();
  }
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

test("delivers many large results at once", async () => {
  await session(["--mode", "full"], {}, true, async (mcp) => {
    await mcp.call("project_create", { name: "many" });
    const body = "x".repeat(1_800_000);
    await mcp.call("task_create", { project: "many", title: "Many", body });
    const [task] = rows<{ id: string }>("SELECT id FROM tasks WHERE title = 'Many'");
    const calls = Array.from({ length: 30 }, () =>
      mcp.post("tools/call", { name: "task_get", arguments: { project: "many", ids: [task?.id] } }),
    );
    for (const id of calls) {
      const reply = await mcp.answer(id);
      expect(reply.error).toBeUndefined();
      expect(JSON.stringify(reply).length).toBeGreaterThan(body.length);
    }
    expect(mcp.stderr()).not.toContain("connection lost");
  });
});

test("fails open calls when the server stops and recovers when it is back", async () => {
  const mcp = open();
  try {
    await mcp.initialize({ elicitation: { form: {} } });
    await mcp.call("tool_invoke", { name: "project_create", arguments: { name: "once" } });
    const write = `await tools.call("task_create", { project: "once", title: "Once" });`;
    const waiting = mcp.post("tools/call", script(`${write} return ${ASK};`));
    const question = await mcp.incoming("elicitation/create");
    const cancelledCall = mcp.post("tools/call", script(`return ${ASK};`));
    await mcp.incoming("elicitation/create", 1);
    mcp.send({ method: "notifications/cancelled", params: { requestId: cancelledCall } });
    await stopDaemon();
    expect((await mcp.answer(waiting)).error?.message).toContain("may or may not have finished");
    await mcp.incoming("notifications/cancelled", 1);
    const cancelled = mcp.inbox.filter((m) => m.method === "notifications/cancelled");
    expect(cancelled.map((m) => m.params?.requestId)).toContain(question.id as string);
    expect((await mcp.request("tools/list")).error?.message).toContain("This call did not run");
    expect(mcp.inbox.some((m) => m.id === cancelledCall && m.error)).toBe(false);

    await startDaemon();
    await mcp.logged("Reconnected");
    mcp.send({ id: question.id, result: accept("old") });
    const asked = mcp.inbox.filter((m) => m.method === "elicitation/create").length;
    const again = mcp.post("tools/call", script(`return (${ASK}).content.color;`));
    const next = await mcp.incoming("elicitation/create", asked);
    expect(mcp.inbox.filter((m) => m.method && m.id === next.id)).toHaveLength(1);
    mcp.send({ id: next.id, result: accept("new") });
    expect((await mcp.answer(again)).result?.structuredContent?.result).toBe("new");
    expect(mcp.inbox.filter((m) => m.method === "elicitation/create")).toHaveLength(asked + 1);
    expect(mcp.inbox.filter((m) => m.id === waiting && !m.method)).toHaveLength(1);
    expect(rows("SELECT id FROM tasks WHERE title = 'Once'")).toHaveLength(1);
    expect(await mcp.close()).toBe(0);
    expect(mcp.stderr()).not.toContain(FULL_HELPER);
  } finally {
    mcp.child.kill();
    if (!daemon) await startDaemon();
  }
});

test("says why the server refuses after a restart, and recovers", async () => {
  const configPath = join(home, "config.json");
  const config = readFileSync(configPath, "utf8");
  const mcp = open([], { ORC_API_SECRET: SECRET });
  try {
    await mcp.initialize();
    await stopDaemon();
    writeFileSync(configPath, config.replace(SECRET, "another-secret"));
    await startDaemon();
    await mcp.logged("Cannot reconnect");
    const refused = (await mcp.request("tools/list")).error?.message;
    expect(refused).toContain("did not accept the configured API secret");
    expect(refused).not.toContain("not running");
    await stopDaemon();
    writeFileSync(configPath, config);
    await startDaemon();
    await mcp.logged("Reconnected");
    expect(names(await mcp.request("tools/list"))).toContain("tool_search");
    expect(mcp.stderr()).not.toContain(SECRET);
    expect(mcp.stderr()).not.toContain("another-secret");
  } finally {
    mcp.child.kill();
    writeFileSync(configPath, config);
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
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const otherHome = { ORC_HOME: join(root, "other-home"), ORC_API_PORT: String(port) };
  const cases: [string, Record<string, string>, string?][] = [
    ["did not accept the configured API secret", { ORC_API_SECRET: "wrong" }],
    ["No API secret", { ORC_API_SECRET: "" }],
    ["another database", { ORC_DB_PATH: join(root, "other.db") }],
    ["no identity", { ...otherHome, ORC_API_SECRET: SECRET }, elsewhere],
    ["ORC_RULES_ENABLED", { ORC_RULES_ENABLED: "false" }],
    ["ORC_PACKAGES_DIR", { ORC_PACKAGES_DIR: join(root, "packages") }],
    [".orc/config.json", {}, workspace],
  ];
  await Promise.all(
    cases.map(([reason, extra, cwd]) =>
      session(
        ["--mode", "full"],
        extra,
        false,
        async (mcp) => {
          expect((await mcp.call("context")).result?.isError).not.toBe(true);
          expect(mcp.stderr()).toContain(reason);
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
