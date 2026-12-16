import {
  type ExecHost,
  hostBinary,
  hostExec,
  hostSpawn,
  resolveExecHost,
} from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import { ACPX_CAPABILITIES } from "./capabilities.js";
import { sessionExecHost } from "./execution-host.js";
import { endStdin, readProcessOutput, writeToStdin } from "./io.js";
import {
  keepsUserMcp,
  ORC_TOOLS_RULE,
  type OrcMcpConfigFile,
  writeOrcMcpConfigFile,
} from "./orc-mcp.js";
import { registerBackend } from "./registry.js";
import type {
  AgentBackend,
  AgentEvent,
  AgentSession,
  BackendDescription,
  PermissionResult,
  SessionOpts,
} from "./types.js";

const logger = createLogger("agent-runtime:claude");

const GRACE_TIMEOUT_MS = 8_000;
const STDERR_RING = 200;

type ClaudeStdinMsg =
  | { type: "user"; message: { role: "user"; content: string } }
  | { type: "control_response"; id: string; result: "approve" | "deny" };

type ContentBlock = {
  type: string;
  text?: string | undefined;
  thinking?: string | undefined;
};

type ClaudeStdoutMsg = {
  type: string;
  subtype?: string | undefined;
  message?: { content?: ContentBlock[] | undefined } | undefined;
  content?: string | ContentBlock[] | undefined;
  result?: string | undefined;
  session_id?: string | undefined;
  tool_use_id?: string | undefined;
  tool_id?: string | undefined;
  id?: string | undefined;
  name?: string | undefined;
  input?: unknown;
  is_error?: boolean | undefined;
  usage?: unknown;
  duration_ms?: number | undefined;
};

type StreamState = {
  hasReceivedResult: boolean;
  hasStreamedText: boolean;
  lastAssistantText: string;
};

function buildClaudeEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const allowed = new Set([
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "HOME",
    "USER",
    "PATH",
    "SHELL",
    "TERM",
    "LANG",
    "LC_ALL",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "XDG_RUNTIME_DIR",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
  ]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (allowed.has(k) || k.startsWith("ANTHROPIC_"))) {
      env[k] = v;
    }
  }
  return { ...env, ...overrides };
}

async function findClaudeCli(host: ExecHost, override?: string): Promise<string | null> {
  if (host.kind === "local" && override)
    return Bun.which(override, { PATH: process.env.PATH ?? "" });
  const found = await hostBinary(host, "claude");
  if (!found) return null;
  return found.replaceAll("\\", "/");
}

function claudeMissing(host: ExecHost): string {
  return host.kind === "ssh"
    ? `claude CLI not found on ${host.alias} (npm i -g @anthropic-ai/claude-code there)`
    : "claude CLI not found on PATH";
}

function isAuthError(text: string): boolean {
  return /auth|api.key|invalid.key|401|unauthorized/i.test(text);
}

function contentToText(content: ClaudeStdoutMsg["content"]): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content.map((c) => c.text ?? c.thinking ?? "").join("");
}

export class ClaudeSession implements AgentSession {
  readonly id = ulid();

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private killProc: (() => void) | null = null;
  private readonly eventQueue: AgentEvent[] = [];
  private resolveNext: (() => void) | null = null;
  private done = false;
  private readonly state: StreamState = {
    hasReceivedResult: false,
    hasStreamedText: false,
    lastAssistantText: "",
  };
  private readonly permissionResolvers = new Map<string, (result: PermissionResult) => void>();
  private stderrRing: string[] = [];
  private drainOutput: () => Promise<void> = async () => {};
  private cwd: string;
  private runtimeSessionId: string | undefined;
  /** The first send resumes the source with `--fork-session`; later sends resume the new id. */
  private forkPending: boolean;
  private readonly claudePath: string;
  private readonly autoApprove: boolean;
  private readonly model: string | undefined;
  private readonly toolAllowlist: string[] | undefined;
  private readonly useOrcMcp: boolean;
  private readonly orcMcpProject: string | undefined;
  private readonly orcMcpMode: SessionOpts["orcMcpMode"];
  private readonly previewSession: string | undefined;
  private readonly host: ExecHost;

  constructor(
    private readonly opts: SessionOpts,
    claudePath: string,
    host: ExecHost,
  ) {
    this.host = host;
    this.cwd = opts.cwd;
    this.runtimeSessionId = opts.runtimeSessionId;
    this.forkPending = !!opts.forkSourceRuntimeId;
    this.claudePath = claudePath;
    this.autoApprove = opts.autoApprove ?? false;
    this.model = opts.model;
    this.toolAllowlist = opts.toolAllowlist;
    this.useOrcMcp = opts.orcMcp ?? false;
    this.orcMcpProject = opts.orcMcpProject;
    this.orcMcpMode = opts.orcMcpMode;
    this.previewSession = opts.orcPreviewSessionId ?? opts.attentionContext?.chatThreadId;
  }

  private mcpConfig: OrcMcpConfigFile | null = null;

  private releaseMcpConfig(): void {
    this.mcpConfig?.cleanup();
    this.mcpConfig = null;
  }

  private async spawn(extraArgs: string[] = [], printPrompt?: string | undefined): Promise<void> {
    this.releaseMcpConfig();
    if (this.toolAllowlist !== undefined || this.useOrcMcp)
      this.mcpConfig = await writeOrcMcpConfigFile(
        this.host,
        this.orcMcpProject,
        this.orcMcpMode,
        "claude",
        undefined,
        this.previewSession,
      );
    const args = [
      this.claudePath,
      "-p",
      printPrompt ?? "",
      "--output-format",
      "stream-json",
      "--verbose",
      ...(this.autoApprove && this.toolAllowlist === undefined
        ? ["--dangerously-skip-permissions"]
        : []),
      ...(this.model ? ["--model", this.model] : []),
      ...(this.toolAllowlist !== undefined
        ? [
            "--tools",
            this.toolAllowlist.join(","),
            ...(keepsUserMcp(this.toolAllowlist) ? [] : ["--strict-mcp-config"]),
            "--mcp-config",
            this.mcpConfig?.path ?? "",
            "--allowedTools",
            [...(this.autoApprove ? this.toolAllowlist : []), ORC_TOOLS_RULE].join(","),
          ]
        : this.mcpConfig
          ? ["--mcp-config", this.mcpConfig.path]
          : []),
      ...extraArgs,
    ];

    const handle = await hostSpawn(this.host, args, {
      cwd: this.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: buildClaudeEnv(this.opts.env),
      passEnv: Object.keys(this.opts.env ?? {}),
    });
    this.proc = handle.proc;
    this.killProc = handle.kill;

    this.drainOutput = readProcessOutput(this.proc, {
      stdout: (line) => {
        try {
          this.handleStdoutLine(JSON.parse(line) as ClaudeStdoutMsg);
        } catch {}
      },
      stderr: (line) => {
        this.stderrRing.push(line);
        if (this.stderrRing.length > STDERR_RING) this.stderrRing.shift();
      },
      onError: (err, stream) => logger.error(`Error reading Claude ${stream}`, { err }),
    });

    void this.watchExit();
  }

  private push(event: AgentEvent): void {
    this.eventQueue.push(event);
    this.resolveNext?.();
    this.resolveNext = null;
  }

  async start(_opts: SessionOpts): Promise<void> {
    // Spawn happens on first send() so the prompt can be passed as -p arg
  }

  private handleStdoutLine(msg: ClaudeStdoutMsg): void {
    if (msg.type === "assistant" && msg.message?.content) {
      for (const block of msg.message.content) {
        if (block.type === "text" && block.text) {
          this.state.hasStreamedText = true;
          this.state.lastAssistantText = block.text;
          this.push({ type: "text", data: block.text });
        }
        if (block.type === "thinking" && block.thinking) {
          this.push({ type: "thinking", data: block.thinking });
        }
      }
      return;
    }

    if (msg.type === "tool_use") {
      const id = msg.id ?? ulid();
      this.push({
        type: "tool_use",
        data: {
          id,
          name: msg.name ?? "",
          input: JSON.stringify(msg.input ?? {}),
        },
      });
      return;
    }

    if (msg.type === "tool_result") {
      this.push({
        type: "tool_result",
        data: {
          toolUseId: msg.tool_use_id ?? msg.tool_id ?? "",
          content: contentToText(msg.content),
          isError: msg.is_error ?? false,
        },
      });
      return;
    }

    if (msg.type === "control_request" || msg.type === "permission_request") {
      const requestId = msg.id ?? ulid();
      const tool = msg.name ?? contentToText(msg.content);
      const command =
        typeof msg.input === "object" && msg.input !== null
          ? JSON.stringify(msg.input)
          : String(msg.input ?? "");
      const permPromise = new Promise<PermissionResult>((resolve) => {
        this.permissionResolvers.set(requestId, resolve);
      });
      this.push({
        type: "permission_request",
        data: { requestId, tool, command },
      });
      void permPromise.then((result) => this.sendControlResponse(requestId, result));
      return;
    }

    if (msg.type === "result" || msg.subtype === "end_turn") {
      this.state.hasReceivedResult = true;
      if (msg.session_id) this.runtimeSessionId = msg.session_id;
      this.push({
        type: "result",
        data: {
          runtimeSessionId: this.runtimeSessionId,
          usage: msg.usage,
          durationMs: msg.duration_ms,
        },
      });
      this.done = true;
      this.resolveNext?.();
      this.resolveNext = null;
      return;
    }
  }

  private async watchExit(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    const config = this.mcpConfig;
    const drainOutput = this.drainOutput;
    const code = await proc.exited;
    // Decide only once both streams are read: stdout can close before the exit code and
    // the stderr that explains it arrive. A leftover child holding the pipes only delays it briefly.
    await drainOutput();
    config?.cleanup();
    // A follow-up send() may have replaced this process meanwhile; its turn is not ours to end.
    if (this.proc !== proc) return;
    if (this.state.hasReceivedResult || this.done) return;
    const stderr = this.stderrRing.join("\n");
    if (isAuthError(stderr)) {
      this.push({
        type: "error",
        data:
          this.host.kind === "ssh"
            ? `Authentication failed on ${this.host.alias} - run claude login there or set ANTHROPIC_API_KEY where orc runs`
            : "Authentication failed - check ANTHROPIC_API_KEY",
      });
    } else if (code !== 0) {
      const msg = stderr.trim() || `claude exited with code ${code}`;
      this.push({ type: "error", data: msg });
    }
    this.done = true;
    this.resolveNext?.();
    this.resolveNext = null;
  }

  private sendControlResponse(id: string, result: PermissionResult): void {
    const approve = result === "approved" || result === "session";
    const msg: ClaudeStdinMsg = {
      type: "control_response",
      id,
      result: approve ? "approve" : "deny",
    };
    writeToStdin(this.proc?.stdin, new TextEncoder().encode(`${JSON.stringify(msg)}\n`));
  }

  async send(prompt: string): Promise<void> {
    if (this.proc) {
      await this.close().catch(() => {});
    }
    const forkId =
      !this.runtimeSessionId && this.forkPending ? this.opts.forkSourceRuntimeId : undefined;
    const resumeArgs = this.runtimeSessionId
      ? ["--resume", this.runtimeSessionId]
      : forkId
        ? ["--resume", forkId, "--fork-session"]
        : [];
    this.forkPending = false;
    this.runtimeSessionId = undefined;
    this.done = false;
    this.state.hasReceivedResult = false;
    this.state.hasStreamedText = false;
    this.eventQueue.length = 0;
    await this.spawn(resumeArgs, prompt);
  }

  respondPermission(requestId: string, result: PermissionResult): void {
    const resolver = this.permissionResolvers.get(requestId);
    if (resolver) {
      this.permissionResolvers.delete(requestId);
      resolver(result);
    }
  }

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
    if (!this.proc) return false;
    return this.proc.exitCode === null;
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    endStdin(this.proc.stdin);
    const timer = setTimeout(() => this.killProc?.(), GRACE_TIMEOUT_MS);
    try {
      await this.proc.exited;
    } finally {
      clearTimeout(timer);
      this.releaseMcpConfig();
    }
    this.proc = null;
    this.killProc = null;
    this.done = true;
    this.resolveNext?.();
    this.resolveNext = null;
  }
}

function createClaudeBackend(): AgentBackend {
  return {
    name: "claude-cli",
    capabilities: { ...ACPX_CAPABILITIES, toolOutput: false, fork: true },
    profileCapabilities: { model: true, toolAllowlist: true },

    async describe(): Promise<BackendDescription> {
      const host = resolveExecHost();
      const path = await findClaudeCli(host).catch(() => null);
      return {
        kind: "cli",
        requires:
          host.kind === "ssh"
            ? `the claude CLI on ${host.alias}`
            : "the claude CLI on PATH (npm i -g @anthropic-ai/claude-code)",
        target: path && host.kind === "ssh" ? `${host.alias}:${path}` : (path ?? null),
        source: path ? (host.kind === "ssh" ? "ssh" : "path") : null,
        version: null,
      };
    },

    async preflight(opts = {}) {
      const host = sessionExecHost(opts);
      try {
        const path = await findClaudeCli(host, opts.providerExecutable);
        if (!path) return { ok: false, error: claudeMissing(host) };
        const result = await hostExec(host, [path, "--version"], {
          timeoutMs: 30_000,
        });
        const out = result.stdout;
        if (result.code !== 0) return { ok: false, error: "claude --version failed" };
        const match = /(\d+)\./.exec(out);
        const major = match ? Number(match[1]) : 0;
        if (major < 2)
          return {
            ok: false,
            error: `claude CLI too old (${out.trim()}), need >= 2.x`,
          };
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async startSession(opts) {
      const host = sessionExecHost(opts);
      const path = await findClaudeCli(host, opts.providerExecutable);
      if (!path) throw new Error(claudeMissing(host));
      const session = new ClaudeSession(opts, path, host);
      await session.start(opts);
      return session;
    },

    async resumeSession(runtimeSessionId, opts) {
      const host = sessionExecHost(opts);
      const path = await findClaudeCli(host, opts.providerExecutable);
      if (!path) throw new Error(claudeMissing(host));
      const session = new ClaudeSession({ ...opts, runtimeSessionId }, path, host);
      await session.start({ ...opts, runtimeSessionId });
      return session;
    },

    async forkSession(sourceRuntimeId, opts) {
      const host = sessionExecHost(opts);
      const path = await findClaudeCli(host, opts.providerExecutable);
      if (!path) throw new Error(claudeMissing(host));
      // The fork id is minted by the CLI on the first send, so start() stays lazy.
      const session = new ClaudeSession(
        { ...opts, forkSourceRuntimeId: sourceRuntimeId },
        path,
        host,
      );
      await session.start({ ...opts, forkSourceRuntimeId: sourceRuntimeId });
      return session;
    },

    async stop() {},
  };
}

registerBackend("claude-cli", createClaudeBackend);
