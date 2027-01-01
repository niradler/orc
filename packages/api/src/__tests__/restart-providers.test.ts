import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatMessage, ChatThread } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";

const AGENTS = ["claude", "codex", "opencode", "pi"] as const;
type Agent = (typeof AGENTS)[number];

const root = mkdtempSync(join(tmpdir(), "orc-restart-"));
const work = join(root, "work");
const database = join(root, "orc.db");
const executable = join(root, "bin", process.platform === "win32" ? "opencode.exe" : "opencode");
const headers = { Authorization: "Bearer dev", "Content-Type": "application/json" };
let daemon: Bun.Subprocess | undefined;
let base = "";
let daemonLog = "";

const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: () => {
    const chunk = (delta: object): string =>
      `data: ${JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(chunk({ role: "assistant", content: "AL" }));
          controller.enqueue(chunk({ content: "PHA" }));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  return port ?? 0;
}

function writeConfig(): void {
  const piDirectory = join(root, "pi");
  for (const path of [work, piDirectory, join(root, ".orc")]) mkdirSync(path, { recursive: true });
  writeFileSync(
    join(piDirectory, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${model.port}/v1`,
          api: "openai-completions",
          apiKey: "fixture-local-only",
          models: [{ id: "fixture", contextWindow: 32_000, maxTokens: 1_000 }],
        },
      },
    }),
  );
  const pi = new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    import.meta.resolve("@orcai/agent-runtime"),
  );
  writeFileSync(
    join(root, ".orc", "config.json"),
    JSON.stringify({
      preferences: { provider_paths: { claude: executable, codex: executable } },
      providers: {
        default_id: "pi-fixture",
        instances: [
          {
            id: "pi-fixture",
            name: "Pi fixture",
            agent: "pi",
            enabled: true,
            executable: fileURLToPath(pi),
            model: "fixture/fixture",
            environment: [{ name: "PI_CODING_AGENT_DIR", value: piDirectory, secret: false }],
          },
        ],
      },
    }),
  );
}

async function startDaemon(): Promise<void> {
  const port = freePort();
  base = `http://127.0.0.1:${port}/api`;
  const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  daemonLog = join(root, `daemon-${port}.log`);
  const log = openSync(daemonLog, "a");
  daemon = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../runtime.ts")], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      [pathName]: `${join(root, "bin")}${delimiter}${process.env[pathName]}`,
      HOME: root,
      USERPROFILE: root,
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      CODEX_HOME: join(root, ".codex"),
      ORC_HOME: join(root, ".orc"),
      ORC_DB_PATH: database,
      ORC_KNOWLEDGE_ROOT: join(root, "knowledge"),
      ORC_API_HOST: "127.0.0.1",
      ORC_API_PORT: String(port),
      ORC_API_BASE: `http://127.0.0.1:${port}`,
      ORC_API_SECRET: "dev",
    },
    stdout: log,
    stderr: log,
    windowsHide: true,
  });
  closeSync(log);
  await waitFor("the daemon to start", async () => {
    const response = await fetch(`${base}/health`, { headers }).catch(() => null);
    return response?.ok === true;
  });
}

async function killDaemon(): Promise<void> {
  daemon?.kill("SIGKILL");
  await daemon?.exited;
}

async function waitFor(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(
    `Timed out waiting for ${what}\n${readFileSync(daemonLog, "utf8").slice(-3_000)}`,
  );
}

function readThreads(): Map<Agent, ChatThread> {
  const db = new Database(database, { readonly: true });
  try {
    const store = new ChatStore(db);
    return new Map(
      db
        .query<{ id: string }, []>("SELECT id FROM chat_threads")
        .all()
        .flatMap(({ id }) => {
          const thread = store.get(id);
          return thread ? [[thread.config.agent as Agent, thread] as const] : [];
        }),
    );
  } finally {
    db.close();
  }
}

const reply = (agent: Agent): ChatMessage | undefined => readThreads().get(agent)?.messages.at(-1);

function toolSteps(agent: Agent): (string | undefined)[][] {
  return (reply(agent)?.activity ?? []).flatMap((item) =>
    item.type === "tool" ? [[item.id, item.result]] : [],
  );
}

async function startTurn(agent: Agent): Promise<void> {
  const models = { claude: "fixture", codex: "fixture", opencode: "a/b", pi: "fixture/fixture" };
  const response = await fetch(`${base}/chat/stream`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agent,
      model: models[agent],
      ...(agent === "pi" ? { providerId: "pi-fixture" } : {}),
      messages: [{ role: "user", content: "go" }],
      workspace: { cwd: work, host: null, worktree: false },
    }),
  });
  if (!response.ok || !response.body)
    throw new Error(`${agent} turn did not start: ${response.status} ${await response.text()}`);
  const decoder = new TextDecoder();
  let received = "";
  for await (const chunk of response.body) {
    received += decoder.decode(chunk, { stream: true });
    const hasText = received.includes('"PHA"') || received.includes("ALPHA");
    if (hasText && (agent === "pi" || received.includes('"tool_use"'))) return;
  }
  throw new Error(`${agent} turn ended early: ${received.slice(-600)}`);
}

function findTranscript(directory: string): string {
  const name = readdirSync(directory, { recursive: true })
    .map(String)
    .find((entry) => entry.endsWith(".jsonl"));
  if (!name) throw new Error(`No transcript in ${directory}`);
  return join(directory, name);
}

function finishNatively(): void {
  const time = new Date().toISOString();
  const append = (path: string, lines: object[]): void =>
    appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const claude = findTranscript(join(root, ".claude", "projects"));
  const claudeLine = (type: string, message: object): object => ({
    type,
    uuid: crypto.randomUUID(),
    sessionId: readThreads().get("claude")?.runtimeId,
    cwd: work,
    timestamp: time,
    message,
  });
  append(claude, [
    claudeLine("user", {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "slept" }],
    }),
    claudeLine("assistant", {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "fixture",
      content: [{ type: "text", text: "OMEGA" }],
    }),
  ]);
  append(findTranscript(join(root, ".codex", "sessions")), [
    {
      timestamp: time,
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_1", output: "slept" },
    },
    {
      timestamp: time,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "OMEGA" }],
      },
    },
  ]);
}

beforeAll(async () => {
  mkdirSync(join(root, "bin"));
  const build = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      join(import.meta.dir, "fixtures/restart-provider.ts"),
      "--outfile",
      executable,
    ],
    { cwd: root, stdout: "ignore", stderr: "pipe", windowsHide: true },
  );
  if ((await build.exited) !== 0) throw new Error(await new Response(build.stderr).text());
  writeConfig();
}, 60_000);

afterAll(async () => {
  await killDaemon();
  model.stop(true);
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a killed daemon loses no output from Claude, Codex, OpenCode or Pi", async () => {
  await startDaemon();
  await Promise.all(AGENTS.map(startTurn));
  await killDaemon();
  finishNatively();
  await startDaemon();

  await waitFor("the output written after the kill", () =>
    (["claude", "codex"] as const).every((agent) => reply(agent)?.content.includes("OMEGA")),
  );
  const recovered = readThreads();
  for (const agent of AGENTS) {
    expect(recovered.get(agent)?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(reply(agent)?.turn?.outcome).toBe("interrupted");
  }
  const { threads } = (await (await fetch(`${base}/chat/threads`, { headers })).json()) as {
    threads: { running: boolean; outcome?: string }[];
  };
  expect(threads.map(({ running, outcome }) => ({ running, outcome }))).toEqual(
    AGENTS.map(() => ({ running: false, outcome: "interrupted" })),
  );
  expect(reply("claude")?.content).toBe("ALPHA\n\nOMEGA");
  expect(toolSteps("claude")).toEqual([["toolu_1", "slept"]]);
  expect(reply("codex")?.content).toBe("ALPHA\n\nOMEGA");
  expect(toolSteps("codex")).toEqual([["item_1", "slept"]]);
  expect(reply("opencode")?.content).toBe("ALPHA");
  expect(toolSteps("opencode").map(([id]) => id)).toEqual(["step-1"]);
  expect(reply("pi")?.content).toBe("ALPHA");

  await killDaemon();
  await startDaemon();
  const unchanged = readThreads();
  for (const agent of AGENTS)
    expect(unchanged.get(agent)?.messages).toEqual(recovered.get(agent)?.messages);
}, 150_000);
