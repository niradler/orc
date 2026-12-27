import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { codexToolFailed } from "@orcai/core/chat";
import { ChatAgentOptionsSchema } from "@orcai/core/chat-options";
import {
  type ExecHost,
  ensureSshMaster,
  hostBinary,
  hostExec,
  hostSpawn,
  resolveExecHost,
} from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import {
  providerExecutable,
  providerForAgent,
  providerProcessEnvironment,
  resolveProviderEnvironment,
} from "@orcai/core/provider-service";
import { CODEX_CAPABILITIES, CODEX_EXEC_CAPABILITIES } from "./capabilities.js";
import { CodexAppSession } from "./codex-app.js";
import { sessionExecHost } from "./execution-host.js";
import { endStdin, readProcessOutput, writeToStdin } from "./io.js";
import { buildOrcMcpServer } from "./orc-mcp.js";
import { registerBackend } from "./registry.js";
import { suggestSessionTitle } from "./session-title.js";
import type {
  AgentBackend,
  AgentEvent,
  AgentSession,
  BackendDescription,
  PermissionResult,
  SessionOpts,
} from "./types.js";

const logger = createLogger("agent-runtime:codex");
const GRACE_TIMEOUT_MS = 8_000;

export function resolveCodexLaunch(
  path: string,
  which: (name: string) => string | null = Bun.which,
): string[] {
  if (!/\.(cmd|bat)$/i.test(path)) return [path];
  const script = join(dirname(path), "node_modules", "@openai", "codex", "bin", "codex.js");
  const node = which("node");
  if (!existsSync(script) || !node)
    throw new Error(
      "Codex shell shim has no runnable codex.js/Node interpreter; install the native Codex executable on PATH",
    );
  return [node, script];
}

export async function codexCommand(host: ExecHost, override?: string): Promise<string[]> {
  const executable =
    host.kind === "local" && override ? Bun.which(override) : await hostBinary(host, "codex");
  if (!executable) throw new Error("Codex CLI not found on PATH");
  return host.kind === "local" ? resolveCodexLaunch(executable) : [executable];
}

export function buildCodexEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const allowed = new Set([
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "HOME",
    "USER",
    "PATH",
    "SHELL",
    "TERM",
    "LANG",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "CODEX_HOME",
  ]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (allowed.has(k) || k.startsWith("OPENAI_"))) {
      env[k] = v;
    }
  }
  return { ...env, ...overrides };
}

export async function hasConfiguredOrcMcp(
  host: ExecHost,
  command: string[],
  cwd: string,
  options: Pick<SessionOpts, "env" | "chatAgentOptions"> = {},
): Promise<boolean> {
  return (await configuredMcpNames(host, command, cwd, options)).includes("orc");
}

export async function configuredMcpNames(
  host: ExecHost,
  command: string[],
  cwd: string,
  options: Pick<SessionOpts, "env" | "chatAgentOptions"> = {},
): Promise<string[]> {
  const supplied = options.chatAgentOptions
    ? ChatAgentOptionsSchema.parse(options.chatAgentOptions)
    : undefined;
  if (supplied && supplied.runtime !== "codex")
    throw new Error("Codex CLI requires Codex launch options");
  const result = await hostExec(
    host,
    [...command, "mcp", "list", "--json", ...(supplied?.args ?? [])],
    {
      cwd,
      timeoutMs: 15_000,
      env: buildCodexEnv(options.env),
      passEnv: Object.keys(options.env ?? {}),
    },
  );
  if (result.code !== 0 || result.stdout.length > 1_000_000)
    throw new Error("Codex MCP configuration could not be read.");
  let servers: unknown;
  try {
    servers = JSON.parse(result.stdout);
  } catch {
    throw new Error("Codex returned an invalid MCP configuration listing.");
  }
  if (!Array.isArray(servers))
    throw new Error("Codex returned an invalid MCP configuration listing.");
  return servers.map((server) => {
    if (typeof server?.name !== "string") throw new Error("Invalid Codex MCP server name.");
    return server.name;
  });
}

type StreamState = { hasReceivedResult: boolean };

export class CodexSession implements AgentSession {
  readonly capabilities = CODEX_EXEC_CAPABILITIES;
  readonly id = ulid();

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private killProc: (() => void) | null = null;
  private readonly eventQueue: AgentEvent[] = [];
  private resolveNext: (() => void) | null = null;
  private done = false;
  private readonly state: StreamState = {
    hasReceivedResult: false,
  };
  private runtimeSessionId: string | undefined;
  /** Codex exec has no system slot; the interactive app server does. */
  readonly systemPromptOnce = true;
  private systemPromptPending = true;
  private stderrLines: string[] = [];
  private readonly cwd: string;
  private readonly host: ExecHost;
  private readonly opts: SessionOpts;
  private drainOutput: () => Promise<void> = async () => {};

  constructor(
    opts: SessionOpts,
    host: ExecHost = resolveExecHost(),
    private readonly launcher: (host: ExecHost) => Promise<string[]> = (host) =>
      codexCommand(host, opts.providerExecutable),
  ) {
    this.cwd = opts.cwd;
    this.host = host;
    this.opts = opts;
    this.runtimeSessionId = opts.runtimeSessionId;
  }

  async start(opts: SessionOpts, prompt: string): Promise<void> {
    if (this.host.kind === "ssh") await ensureSshMaster(this.host);
    const mcp =
      opts.orcMcp === false
        ? null
        : buildOrcMcpServer(
            this.host,
            false,
            opts.orcMcpMode,
            opts.orcMcpProject,
            opts.orcPreviewSessionId ?? opts.attentionContext?.chatThreadId,
          );
    const env = buildCodexEnv(this.opts.env);
    if (mcp?.headers?.Authorization) env.ORC_CODEX_MCP_TOKEN = mcp.headers.Authorization.slice(7);
    const command = await this.launcher(this.host);
    const args = [...command, "exec"];
    if (opts.chatAgentOptions) {
      const options = ChatAgentOptionsSchema.parse(opts.chatAgentOptions);
      if (options.runtime !== "codex") throw new Error("Codex CLI requires Codex launch options");
      args.push(...options.args);
    }
    if (opts.runtimeSessionId) args.push("resume", opts.runtimeSessionId);
    args.push("--json", "--skip-git-repo-check", "-c", 'approval_policy="never"');
    args.push(
      "-c",
      `sandbox_mode=${JSON.stringify(opts.autoApprove ? "workspace-write" : "read-only")}`,
    );
    // Codex merges table overrides, so adding a URL to an inherited stdio
    // entry retains its command and makes the transport configuration invalid.
    const mcpKey = `mcp_servers.orc_runtime_${this.id}`;
    if (mcp) {
      // Disabling a missing entry creates a transport-less server and Codex rejects it.
      if (await hasConfiguredOrcMcp(this.host, command, this.cwd, opts))
        args.push("-c", "mcp_servers.orc.enabled=false");
      args.push("-c", `${mcpKey}.url=${JSON.stringify(mcp.url)}`);
      args.push("-c", `${mcpKey}.required=true`);
      if (opts.autoApprove) args.push("-c", `${mcpKey}.default_tools_approval_mode="approve"`);
      if (mcp.headers?.["X-ORC-Turn"]) {
        env.ORC_CODEX_TURN = mcp.headers["X-ORC-Turn"];
        args.push("-c", `${mcpKey}.env_http_headers={"X-ORC-Turn"="ORC_CODEX_TURN"}`);
      }
      if (mcp.headers?.Authorization)
        args.push("-c", `${mcpKey}.bearer_token_env_var="ORC_CODEX_MCP_TOKEN"`);
    }
    if (opts.model) args.push("--model", opts.model);
    args.push("-");

    const handle = await hostSpawn(this.host, args, {
      cwd: this.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
      passEnv: ["ORC_CODEX_MCP_TOKEN", "ORC_CODEX_TURN", ...Object.keys(this.opts.env ?? {})],
    });
    this.proc = handle.proc;
    this.killProc = handle.kill;
    // Codex exec has no system slot: the instructions ride in the first prompt
    // that reaches the agent. The caller keeps offering them until a turn
    // confirms delivery, so a failed first turn is offered them again.
    const append =
      this.systemPromptPending && !opts.systemPromptDelivered ? opts.systemPromptAppend : undefined;
    if (append) this.systemPromptPending = false;
    writeToStdin(
      this.proc.stdin,
      new TextEncoder().encode([append, prompt].filter(Boolean).join("\n\n")),
    );
    endStdin(this.proc.stdin);

    this.drainOutput = readProcessOutput(this.proc, {
      stdout: (line) => {
        try {
          this.handleLine(JSON.parse(line) as Record<string, unknown>);
        } catch {}
      },
      stderr: (line) => {
        this.stderrLines.push(line);
        if (this.stderrLines.length > 100) this.stderrLines.shift();
      },
      onError: (err, stream) => logger.error(`Error reading Codex ${stream}`, { err }),
    });

    void this.watchExit();
  }

  private handleLine(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? "");

    if (type === "thread.started") {
      this.runtimeSessionId = String(msg.thread_id);
      return;
    }
    if (type === "turn.failed" || type === "error") {
      const error = msg.error as { message?: string } | undefined;
      this.push({
        type: "error",
        data: error?.message ?? String(msg.message ?? "Codex turn failed"),
      });
      return;
    }
    if (type === "item.started" || type === "item.completed") {
      const item = msg.item as Record<string, unknown> | undefined;
      if (!item) return;
      const id = String(item.id ?? ulid());
      if (item.type === "agent_message" && type === "item.completed") {
        this.push({ type: "text", data: String(item.text ?? "") });
      } else if (item.type === "reasoning" && type === "item.completed") {
        this.push({ type: "thinking", data: String(item.text ?? "") });
      } else if (item.type === "command_execution" || item.type === "mcp_tool_call") {
        if (type === "item.started") {
          this.push({
            type: "tool_use",
            data: {
              id,
              name: String(item.tool ?? item.type),
              input: JSON.stringify(item.arguments ?? item.command),
            },
          });
        } else {
          this.push({
            type: "tool_result",
            data: {
              toolUseId: id,
              content: JSON.stringify(item.result ?? item.aggregated_output ?? item.error),
              isError: codexToolFailed(item.status, item.exit_code),
            },
          });
        }
      }
      return;
    }
    if (type === "turn.completed") {
      this.state.hasReceivedResult = true;
      this.push({
        type: "result",
        data: { runtimeSessionId: this.runtimeSessionId, usage: msg.usage },
      });
      return;
    }
  }

  private async watchExit(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    const drainOutput = this.drainOutput;
    const code = await proc.exited;
    await drainOutput();
    // A follow-up send() may have replaced this process meanwhile; its turn is not ours to end.
    if (this.proc !== proc) return;
    if (code !== 0 && !this.state.hasReceivedResult) {
      const stderr = this.stderrLines.join("\n").trim();
      this.push({
        type: "error",
        data: stderr || `codex exited with code ${code}`,
      });
    }
    this.done = true;
    this.resolveNext?.();
    this.resolveNext = null;
  }

  private push(event: AgentEvent): void {
    this.eventQueue.push(event);
    this.resolveNext?.();
    this.resolveNext = null;
  }

  async send(prompt: string): Promise<void> {
    if (this.proc && this.proc.exitCode === null) throw new Error("Codex turn is still running");
    this.done = false;
    this.state.hasReceivedResult = false;
    this.eventQueue.length = 0;
    this.stderrLines = [];
    await this.start({ ...this.opts, runtimeSessionId: this.runtimeSessionId }, prompt);
  }

  respondPermission(_requestId: string, _result: PermissionResult): void {}

  getRuntimeSessionId(): string | undefined {
    return this.runtimeSessionId;
  }

  async *events(): AsyncIterable<AgentEvent> {
    while (true) {
      // biome-ignore lint/style/noNonNullAssertion: array.shift() is safe inside while(length>0)
      while (this.eventQueue.length > 0) yield this.eventQueue.shift()!;
      if (this.done) break;
      await new Promise<void>((resolve) => {
        this.resolveNext = resolve;
      });
    }
    // biome-ignore lint/style/noNonNullAssertion: array.shift() is safe inside while(length>0)
    while (this.eventQueue.length > 0) yield this.eventQueue.shift()!;
  }

  alive(): boolean {
    return this.proc?.exitCode === null;
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    endStdin(this.proc.stdin);
    const timer = setTimeout(() => this.killProc?.(), GRACE_TIMEOUT_MS);
    try {
      await this.proc.exited;
    } finally {
      clearTimeout(timer);
    }
    this.proc = null;
    this.killProc = null;
    this.done = true;
    this.resolveNext?.();
    this.resolveNext = null;
  }
}

function createCodexBackend(): AgentBackend {
  return {
    name: "codex-cli",
    suggestTitle: (opening, providerId, cwd) =>
      suggestSessionTitle("codex", opening, providerId, cwd),
    capabilities: CODEX_CAPABILITIES,
    profileCapabilities: { model: true, toolAllowlist: false },

    async preflight(opts = {}) {
      const host = sessionExecHost(opts);
      try {
        if (opts.providerExecutable || (await hostBinary(host, "codex"))) {
          const launch = await codexCommand(host, opts.providerExecutable);
          if (opts.env?.OPENAI_API_KEY) return { ok: true };
          const status = await hostExec(host, [...launch, "login", "status"], {
            timeoutMs: 15000,
            env: providerProcessEnvironment(opts.env),
            passEnv: Object.keys(opts.env ?? {}),
          });
          return status.code === 0
            ? { ok: true }
            : {
                ok: false,
                error:
                  "Codex CLI is installed but not authenticated; run codex login or configure OPENAI_API_KEY",
              };
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      return {
        ok: false,
        error:
          host.kind === "ssh"
            ? `codex CLI not found on ${host.alias} (npm i -g @openai/codex there)`
            : "codex CLI not found on PATH (npm i -g @openai/codex)",
      };
    },

    async describe(): Promise<BackendDescription> {
      const host = resolveExecHost();
      const profile = providerForAgent("codex", undefined, true);
      const custom = host.kind === "local" ? providerExecutable(profile) : undefined;
      const path = custom ? Bun.which(custom) : await hostBinary(host, "codex").catch(() => null);
      let version: string | null = null;
      if (path) {
        try {
          const environment = resolveProviderEnvironment(profile).env;
          const command = host.kind === "local" ? resolveCodexLaunch(path) : [path];
          const result = await hostExec(host, [...command, "--version"], {
            timeoutMs: 5_000,
            env: buildCodexEnv(environment),
            passEnv: Object.keys(environment),
          });
          if (result.code === 0 && result.stdout.length < 1000)
            version =
              /^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:[+.-][A-Za-z0-9.-]+)?)$/.exec(
                result.stdout.trim(),
              )?.[1] ?? null;
        } catch {}
      }
      let requires = "the codex CLI on PATH";
      let source = path ? "path" : null;
      if (host.kind === "ssh") {
        requires = `the codex CLI on ${host.alias}`;
        source = path ? "ssh" : null;
      } else if (custom) {
        requires = "the configured codex CLI";
        source = path ? "config" : null;
      }
      return {
        kind: "cli",
        requires,
        target: path && host.kind === "ssh" ? `${host.alias}:${path}` : (path ?? null),
        source,
        version,
      };
    },

    async startSession(opts) {
      if (opts.interactive) return new CodexAppSession(opts, sessionExecHost(opts));
      const session = new CodexSession(opts, sessionExecHost(opts));
      return session;
    },

    async resumeSession(runtimeSessionId, opts) {
      if (opts.interactive)
        return new CodexAppSession({ ...opts, runtimeSessionId }, sessionExecHost(opts));
      const session = new CodexSession({ ...opts, runtimeSessionId }, sessionExecHost(opts));
      return session;
    },

    async forkSession(sourceRuntimeId, opts) {
      if (!opts.interactive)
        throw new Error("Codex exec cannot fork a native session; use chat for native forks.");
      return new CodexAppSession(
        { ...opts, forkSourceRuntimeId: sourceRuntimeId },
        sessionExecHost(opts),
      );
    },

    async stop() {},
  };
}

registerBackend("codex-cli", createCodexBackend);

export async function startCodexSession(
  opts: SessionOpts,
  initialPrompt: string,
): Promise<CodexSession> {
  const session = new CodexSession(opts);
  await session.start(opts, initialPrompt);
  return session;
}
