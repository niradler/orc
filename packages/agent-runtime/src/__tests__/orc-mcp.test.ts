import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfig } from "@orcai/core/config";

type QueryArgs = {
  prompt: string;
  options: {
    permissionMode?: string;
    settingSources?: string[];
    strictMcpConfig?: boolean;
    hooks?: Record<string, unknown>;
    systemPrompt?: { append?: string };
    maxTurns?: number;
    maxBudgetUsd?: number;
    effort?: string;
    extraArgs?: Record<string, string | null>;
    tools?: string[];
    mcpServers?: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
    allowedTools?: string[];
    canUseTool: (
      name: string,
      input: Record<string, unknown>,
      options?: { signal: AbortSignal },
    ) => Promise<{ behavior: string; updatedInput?: Record<string, unknown> }>;
    onElicitation?: (
      request: Record<string, unknown>,
      options: { signal: AbortSignal },
    ) => Promise<unknown>;
  };
};

const queries: QueryArgs[] = [];
let queryLifetime: Promise<void> | undefined;
// mock.module is process-wide, so keep the real exports for other test files.
const actualSdk = await import("@anthropic-ai/claude-agent-sdk");
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  ...actualSdk,
  query: (args: QueryArgs) => {
    queries.push(args);
    const lifetime = queryLifetime;
    return (async function* () {
      if (lifetime) await lifetime;
      yield* [];
    })();
  },
}));

const { buildOrcMcpServers, beginManagerTurn, verifiedManager } = await import("../orc-mcp.js");
const { createBackend } = await import("../index.js");

const ENV_KEYS = ["ORC_API_HOST", "ORC_API_PORT", "ORC_API_SECRET"] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
  process.env.ORC_API_HOST = "127.0.0.1";
  process.env.ORC_API_PORT = "7755";
  process.env.ORC_API_SECRET = "s3cret";
  resetConfig();
  queries.length = 0;
  queryLifetime = undefined;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfig();
});

describe("ORC MCP injection for tool-restricted sessions", () => {
  test("should carry the trusted chat binding through the SDK launch rather than making the agent guess a session", async () => {
    const session = await createBackend("claude").startSession({
      cwd: process.cwd(),
      orcMcp: true,
      orcPreviewSessionId: "trusted-chat",
    });
    try {
      await session.send("fixture");
      await Bun.sleep(20);
      const url = new URL(queries[0]?.options.mcpServers?.orc?.url ?? "");
      expect(url.searchParams.get("preview_session")).toBe("trusted-chat");
      expect(url.searchParams.get("session")).toBe("trusted-chat");
      expect(url.searchParams.get("mode")).toBe("meta");
    } finally {
      await session.close();
    }
  });
  test("should pass validated conversation options to the SDK without replacing callbacks", async () => {
    const session = await createBackend("claude").startSession({
      cwd: process.cwd(),
      permissionMode: "default",
      orcMcp: false,
      chatAgentOptions: {
        runtime: "claude-sdk",
        options: {
          permissionMode: "bypassPermissions",
          maxTurns: 12,
          maxBudgetUsd: 2.5,
          effort: "high",
          extraArgs: { verbose: null },
        },
      },
    });
    try {
      await session.send("SDK options fixture");
      await Bun.sleep(20);
      expect(queries[0]?.options).toMatchObject({
        permissionMode: "bypassPermissions",
        maxTurns: 12,
        maxBudgetUsd: 2.5,
        effort: "high",
        extraArgs: { verbose: null },
      });
      expect(typeof queries[0]?.options.canUseTool).toBe("function");
    } finally {
      await session.close();
    }
  });
  test("should scope the injected connection to the selected channel project", () => {
    const server = buildOrcMcpServers(undefined, false, "meta", "Channel Project").orc;
    if (!server) throw new Error("ORC MCP server missing");
    const url = new URL(server.url);
    expect(url.searchParams.get("project")).toBe("Channel Project");
    expect(url.searchParams.get("mode")).toBe("meta");
    expect(buildOrcMcpServers(undefined, false, "full").orc?.url).toBe(
      "http://127.0.0.1:7755/mcp?mode=full",
    );
  });
  test("should pin browser discovery to a stable ORC conversation without putting credentials in the URL", () => {
    const server = buildOrcMcpServers(
      undefined,
      false,
      "meta",
      "Channel Project",
      "chat-preview-123",
    ).orc;
    if (!server) throw new Error("ORC MCP server missing");
    const url = new URL(server.url);
    expect(url.searchParams.get("preview_session")).toBe("chat-preview-123");
    expect(url.searchParams.get("session")).toBe("chat-preview-123");
    expect(url.searchParams.get("project")).toBe("Channel Project");
    expect(url.searchParams.get("mode")).toBe("meta");
    expect(url.searchParams.has("auth")).toBe(false);
    expect(server.headers?.Authorization).toBe("Bearer s3cret");
    expect(server.headers?.["X-ORC-Session"]).toBe("chat-preview-123");
  });

  test("should build an http mcp server keyed orc with bearer auth", () => {
    expect(buildOrcMcpServers()).toEqual({
      orc: {
        type: "http",
        url: "http://127.0.0.1:7755/mcp?mode=meta",
        headers: { Authorization: "Bearer s3cret" },
      },
    });
  });

  test("should collect real questions before profile auto-approval and invalidate aborted native callbacks", async () => {
    const session = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["AskUserQuestion", "Bash"],
    });
    try {
      await session.send("fixture");
      await Bun.sleep(20);
      const options = queries[0]?.options;
      if (!options) throw new Error("No SDK options");
      const controller = new AbortController();
      const answering = options.canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Which checks?",
              header: "Checks",
              multiSelect: true,
              options: [
                { label: "Unit", description: "" },
                { label: "Browser", description: "" },
              ],
            },
          ],
        },
        { signal: controller.signal },
      );
      let requestId = "";
      for await (const event of session.events()) {
        if (event.type === "question_request") {
          requestId = event.data.requestId;
          expect(event.data.questions[0]?.multiSelect).toBe(true);
        }
      }
      expect(requestId).not.toBe("");
      await session.respondQuestion?.(requestId, { "q-0": ["Unit", "Browser"] });
      expect((await answering).updatedInput).toMatchObject({
        answers: { "Which checks?": "Unit, Browser" },
      });
      const cancelled = options.canUseTool(
        "AskUserQuestion",
        { questions: [{ question: "Cancelled?", header: "Cancel", options: null }] },
        { signal: controller.signal },
      );
      for await (const event of session.events())
        if (event.type === "question_request") requestId = event.data.requestId;
      controller.abort();
      expect((await cancelled).behavior).toBe("deny");
      expect(() => session.respondQuestion?.(requestId, { "q-0": ["late"] })).toThrow(
        "no longer pending",
      );
    } finally {
      await session.close();
    }
  });

  test("should route SDK MCP form requests through the same question callback", async () => {
    let finishQuery = () => {};
    queryLifetime = new Promise<void>((resolve) => {
      finishQuery = resolve;
    });
    const session = await createBackend("claude").startSession({ cwd: process.cwd() });
    try {
      await session.send("fixture");
      await Bun.sleep(20);
      const callback = queries[0]?.options.onElicitation;
      if (!callback) throw new Error("No elicitation callback");
      const answering = callback(
        {
          serverName: "fixture",
          mode: "form",
          message: "Enable?",
          requestedSchema: {
            type: "object",
            required: ["enabled"],
            properties: { enabled: { type: "boolean" } },
          },
        },
        { signal: new AbortController().signal },
      ).finally(finishQuery);
      for await (const event of session.events())
        if (event.type === "question_request")
          await session.respondQuestion?.(event.data.requestId, { enabled: ["false"] });
      expect(await answering).toEqual({ action: "accept", content: { enabled: false } });
    } finally {
      finishQuery();
      await session.close();
    }
  });

  test("should load user, project and local Claude settings in every chat and keep allowlisted chats to ORC's MCP servers", async () => {
    const guard = {
      context: "",
      builtinActions: false,
      evaluate: () => ({ decision: "abstain" as const, reasons: [], context: [], jobs: [] }),
    };
    const open = await createBackend("claude").startSession({ cwd: process.cwd() });
    const guarded = await createBackend("claude").startSession({
      cwd: process.cwd(),
      ruleGuard: guard,
    });
    const restricted = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read"],
    });
    try {
      await open.send("go");
      await guarded.send("go");
      await restricted.send("go");
      await Bun.sleep(20);
      expect(
        queries.map((entry) => [entry.options.settingSources, entry.options.strictMcpConfig]),
      ).toEqual([
        [["user", "project", "local"], undefined],
        [["user", "project", "local"], undefined],
        [["user", "project", "local"], true],
      ]);
    } finally {
      await open.close();
      await guarded.close();
      await restricted.close();
    }
  });

  test("should skip the SDK rules hook for events whose ORC hook the loaded Claude settings already run against the same database", async () => {
    const root = mkdtempSync(join(tmpdir(), "orc-claude-settings-"));
    const project = join(root, "project");
    const configDir = join(root, "claude");
    mkdirSync(join(project, ".claude"), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const handler = (db: string, event: string) => ({
      hooks: [
        {
          type: "command",
          command: `"/usr/bin/orc" --db "${db}" rules hook claude ${event}`,
        },
      ],
    });
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({ hooks: { PreToolUse: [handler(loadConfig().db.path, "PreToolUse")] } }),
    );
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [handler(loadConfig().db.path, "SessionStart")],
          PostToolUse: [handler(join(root, "other.db"), "PostToolUse")],
        },
      }),
    );
    const session = await createBackend("claude").startSession({
      cwd: project,
      env: { CLAUDE_CONFIG_DIR: configDir },
      ruleGuard: {
        context: "",
        builtinActions: false,
        evaluate: () => ({
          decision: "abstain",
          reasons: [],
          context: ["startup rule context"],
          jobs: [],
        }),
      },
    });
    try {
      await session.send("go");
      await Bun.sleep(20);
      const hooks = Object.keys(queries[0]?.options.hooks ?? {});
      expect(hooks).not.toContain("PreToolUse");
      expect(hooks).toContain("PostToolUse");
      expect(hooks).toContain("UserPromptSubmit");
      expect(queries[0]?.options.systemPrompt?.append).not.toContain("startup rule context");
    } finally {
      await session.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("should give the sdk backend the orc mcp server with every orc tool allowed", async () => {
    const backend = createBackend("claude");
    const session = await backend.startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read"],
    });
    await session.send("go");
    await Bun.sleep(20);
    expect(queries).toHaveLength(1);
    const { options } = queries[0] as QueryArgs;
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["orc"]);
    expect(options.tools).toEqual(["Read"]);
    expect(options.allowedTools).toEqual(["Read", "mcp__orc"]);
    for (const tool of ["flow_report", "job_run", "task_create", "skill_create"]) {
      expect((await options.canUseTool(`mcp__orc__${tool}`, {})).behavior).toBe("allow");
    }
    expect((await options.canUseTool("Read", {})).behavior).toBe("allow");
    expect((await options.canUseTool("Bash", {})).behavior).toBe("deny");
    expect((await options.canUseTool("mcp__orcx__job_run", {})).behavior).toBe("deny");
    expect((await options.canUseTool("mcp__github__create_issue", {})).behavior).toBe("deny");
    await session.close();
  });

  test("should keep the user's MCP connectors when the sdk allowlist names one", async () => {
    const connector = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read", "mcp__mail__search"],
    });
    const orcOnly = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read", "mcp__orc__task_update"],
    });
    try {
      await connector.send("go");
      await orcOnly.send("go");
      await Bun.sleep(20);
      const [open, strict] = queries.map((entry) => entry.options);
      expect(open?.strictMcpConfig).toBe(false);
      expect(strict?.strictMcpConfig).toBe(true);
      expect((await open?.canUseTool("mcp__mail__search", {}))?.behavior).toBe("allow");
      expect((await open?.canUseTool("mcp__mail__send", {}))?.behavior).toBe("deny");
      type Guard = (input: Record<string, unknown>) => Promise<{
        hookSpecificOutput?: { permissionDecision?: string };
      }>;
      const guard = (open?.hooks?.PreToolUse as { hooks: Guard[] }[] | undefined)?.at(-1)?.hooks[0];
      const decide = async (tool_name: string) =>
        (await guard?.({ hook_event_name: "PreToolUse", tool_name, tool_input: {} }))
          ?.hookSpecificOutput?.permissionDecision;
      expect(await decide("mcp__mail__send")).toBe("deny");
      expect(await decide("mcp__mail__search")).toBeUndefined();
      expect(await decide("mcp__orc__task_update")).toBeUndefined();
      expect(await decide("Read")).toBeUndefined();
      expect((strict?.hooks?.PreToolUse as unknown[] | undefined)?.length).toBe(
        ((open?.hooks?.PreToolUse as unknown[] | undefined)?.length ?? 0) - 1,
      );
    } finally {
      await connector.close();
      await orcOnly.close();
    }
  });

  test("should give the cli backend only the orc mcp server via a private file", async () => {
    const claudePath = Bun.which("claude") ?? "claude";
    const whichSpy = spyOn(Bun, "which").mockReturnValue(claudePath);
    let cmd: string[] = [];
    let configJson = "";
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((o: { cmd: string[] }) => {
      cmd = o.cmd;
      const cfgPath = o.cmd[o.cmd.indexOf("--mcp-config") + 1] as string;
      configJson = readFileSync(cfgPath, "utf8");
      return {
        stdout: null,
        stderr: null,
        stdin: null,
        exitCode: 0,
        exited: Promise.resolve(0),
        kill: () => {},
      };
    }) as unknown as typeof Bun.spawn);
    try {
      const session = await createBackend("claude-cli").startSession({
        cwd: process.cwd(),
        toolAllowlist: ["Read"],
      });
      await session.send("go");
      await Bun.sleep(20);
      const at = (flag: string) => cmd[cmd.indexOf(flag) + 1];
      expect(at("--tools")).toBe("Read");
      expect(cmd).toContain("--strict-mcp-config");
      expect(at("--allowedTools")).toBe("mcp__orc");
      expect(cmd.join(" ")).not.toContain("s3cret");
      const parsed = JSON.parse(configJson) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.keys(parsed.mcpServers)).toEqual(["orc"]);
      expect(parsed.mcpServers.orc).toEqual({
        type: "http",
        url: "http://127.0.0.1:7755/mcp?mode=meta",
        headers: { Authorization: "Bearer s3cret" },
      });
      expect(existsSync(at("--mcp-config") as string)).toBe(false);
      const connector = await createBackend("claude-cli").startSession({
        cwd: process.cwd(),
        toolAllowlist: ["Read", "mcp__mail__search"],
      });
      await connector.send("go");
      await Bun.sleep(20);
      expect(at("--tools")).toBe("Read,mcp__mail__search");
      expect(cmd).toContain("--strict-mcp-config");
    } finally {
      spawnSpy.mockRestore();
      whichSpy.mockRestore();
    }
  });

  test("should keep meta discovery for both open and allowlisted sessions", async () => {
    const open = await createBackend("claude").startSession({
      cwd: process.cwd(),
      orcMcp: true,
      orcMcpMode: "meta",
    });
    const restricted = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read", "mcp__orc__task_update"],
      orcMcpMode: "meta",
    });
    try {
      await open.send("go");
      await restricted.send("go");
      await Bun.sleep(20);
      expect(queries[0]?.options.mcpServers?.orc?.url).toBe("http://127.0.0.1:7755/mcp?mode=meta");
      expect(queries[1]?.options.mcpServers?.orc?.url).toBe("http://127.0.0.1:7755/mcp?mode=meta");
    } finally {
      await open.close();
      await restricted.close();
    }
  });

  test("should keep mcpAlwaysLoad on the orc server for restricted sessions", async () => {
    const session = await createBackend("claude").startSession({
      cwd: process.cwd(),
      autoApprove: true,
      toolAllowlist: ["Read", "mcp__orc__task_update"],
      mcpAlwaysLoad: true,
    });
    await session.send("go");
    await Bun.sleep(20);
    const { options } = queries[0] as QueryArgs;
    expect(options.tools).toEqual(["Read"]);
    expect(options.mcpServers?.orc).toHaveProperty("alwaysLoad", true);
    await session.close();
  });
});

test("should verify only live manager turns and restore the same resident transport", () => {
  const resident = {};
  const end = beginManagerTurn("chat", "assistant");
  const proof = buildOrcMcpServers(undefined, false, "meta", undefined, "chat").orc?.headers?.[
    "X-ORC-Turn"
  ];
  expect(verifiedManager("chat", proof)?.instance).toBe("assistant");
  expect(verifiedManager("child", proof)).toBeUndefined();
  expect(verifiedManager("chat", "untrusted")).toBeUndefined();
  end(resident);
  expect(verifiedManager("chat", proof)).toBeUndefined();
  const resumed = beginManagerTurn("chat", "assistant", resident);
  expect(verifiedManager("chat", proof)?.instance).toBe("assistant");
  resumed();
  const fresh = beginManagerTurn("chat", "assistant");
  expect(verifiedManager("chat", proof)).toBeUndefined();
  fresh();
});
