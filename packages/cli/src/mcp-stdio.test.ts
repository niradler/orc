import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { removeTreeBestEffort } from "@orcai/core/fs-cleanup";

// Regression for the bundled-barrel race (#111): `orc mcp` started serving
// before the tool registry was initialized, so every tools/call failed with
// JSON-RPC -32603 "undefined is not an object". Only a bundled entry exhibits
// the race, so bundle the real CLI entry and speak raw JSON-RPC over stdio.

const CLI_ENTRY = join(import.meta.dir, "index.ts");

setDefaultTimeout(60_000);

let tempDir: string;
let bundlePath: string;
let childEnv: Record<string, string>;

beforeAll(async () => {
  // Keep the release externals resolvable from the generated entry.
  tempDir = mkdtempSync(join(import.meta.dir, "..", ".orc-mcp-stdio-"));
  const result = await Bun.build({
    entrypoints: [CLI_ENTRY, join(import.meta.dir, "cli.ts")],
    outdir: tempDir,
    target: "bun",
    minify: true,
    define: { ORC_NPM_BUNDLE: "true" },
    external: ["@anthropic-ai/claude-agent-sdk", "sqlite-vec", "*/cli.js"],
  });
  if (!result.success) {
    throw new Error(`CLI bundle failed: ${result.logs.map(String).join("\n")}`);
  }
  bundlePath = join(tempDir, "index.js");
  childEnv = {
    ...process.env,
    ORC_HOME: join(tempDir, "home"),
    ORC_DB_PATH: ":memory:",
    ORC_API_SECRET: "test-secret",
    ORC_ACTIVE_PROJECT: "",
  } as Record<string, string>;
  delete childEnv.ORC_SESSION_ID;
  delete childEnv.CLAUDE_CODE_SESSION_ID;
});

afterAll(() => {
  removeTreeBestEffort(tempDir);
  expect(existsSync(tempDir)).toBe(false);
});

interface RpcMessage {
  id?: number;
  result?: {
    serverInfo?: { name: string };
    tools?: { name: string }[];
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

function startRpc(child: Bun.Subprocess<"pipe", "pipe", "pipe">) {
  const pending = new Map<number, (msg: RpcMessage) => void>();
  const stderrChunks: string[] = [];
  const decoder = new TextDecoder();
  let nextId = 1;
  let buf = "";
  (async () => {
    for await (const chunk of child.stderr) {
      stderrChunks.push(decoder.decode(chunk));
    }
  })();
  (async () => {
    for await (const chunk of child.stdout) {
      buf += decoder.decode(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        let msg: RpcMessage;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)?.(msg);
          pending.delete(msg.id);
        }
      }
    }
  })();
  const send = (obj: unknown) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
    child.stdin.flush();
  };
  const request = (method: string, params: unknown) =>
    new Promise<RpcMessage>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out; stderr: ${stderrChunks.join("")}`));
      }, 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  return { request, notify: (method: string) => send({ jsonrpc: "2.0", method }) };
}

async function withMcpServer(
  args: string[],
  run: (rpc: ReturnType<typeof startRpc>) => Promise<void>,
) {
  const child = Bun.spawn([process.execPath, bundlePath, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
    windowsHide: true,
  });
  const rpc = startRpc(child);
  try {
    await run(rpc);
  } finally {
    child.kill();
    const exited = await Promise.race([child.exited, Bun.sleep(3_000).then(() => null)]);
    if (exited === null && child.pid) {
      if (process.platform === "win32")
        await Bun.spawn(["taskkill", "/F", "/T", "/PID", String(child.pid)], {
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        }).exited;
      else child.kill("SIGKILL");
      await child.exited;
    }
  }
}

async function initialize(rpc: ReturnType<typeof startRpc>, protocolVersion: string) {
  const init = await rpc.request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "mcp-stdio-test", version: "0.0.0" },
  });
  if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init)}`);
  expect(init.result?.serverInfo?.name).toBe("orc");
  rpc.notify("notifications/initialized");
}

function expectToolResult(msg: RpcMessage) {
  if (msg.error) throw new Error(`tools/call failed: ${JSON.stringify(msg)}`);
  expect(msg.result?.isError).not.toBe(true);
  expect(msg.result?.content?.length ?? 0).toBeGreaterThan(0);
}

test("bundled orc mcp answers meta-mode tool calls over stdio", async () => {
  await withMcpServer(["mcp"], async (rpc) => {
    await initialize(rpc, "2025-06-18");
    const search = await rpc.request("tools/call", {
      name: "tool_search",
      arguments: { query: "context" },
    });
    expectToolResult(search);
    const tools = search.result?.structuredContent?.tools as { name: string }[];
    expect(tools.map((t) => t.name)).toContain("context");
    const call = await rpc.request("tools/call", {
      name: "tool_invoke",
      arguments: { name: "context", arguments: {} },
    });
    expectToolResult(call);
    expect(Array.isArray(call.result?.structuredContent?.tasks)).toBe(true);
  });
});

test("bundled orc mcp --mode full lists and calls tools over stdio", async () => {
  await withMcpServer(["mcp", "--mode", "full"], async (rpc) => {
    await initialize(rpc, "2025-03-26");
    const list = await rpc.request("tools/list", {});
    if (list.error) throw new Error(`tools/list failed: ${JSON.stringify(list)}`);
    expect(list.result?.tools?.map((t) => t.name)).toContain("context");
    const call = await rpc.request("tools/call", { name: "context", arguments: {} });
    expectToolResult(call);
  });
});
