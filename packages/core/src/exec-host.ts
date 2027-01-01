import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { localClaudeStarter, REMOTE_CLAUDE_STARTER, starterFromRemote } from "./claude-starter.js";
import { CODING_AGENTS } from "./coding-agents.js";
import { configuredApiSecret, loadConfig, localAgentBinary, type OrcConfig } from "./config.js";
import { ConflictError, OrcError, ValidationError } from "./errors.js";
import { orcHome, userHome } from "./home.js";
import { ulid } from "./ids.js";
import { createLogger } from "./logger.js";

export interface SshExecHost {
  kind: "ssh";
  alias: string;
  remotePort: number;
  automaticPort?: boolean;
  apiTarget: string;
  secret: string | undefined;
  connectTimeoutSecs: number;
}

export type ExecHost = { kind: "local" } | SshExecHost;

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  bytes?: Uint8Array;
}

export interface HostProbe {
  os: string;
  home: string;
  dataHome: string;
  shell: string;
  binaries: Record<string, string | null>;
}

export interface HostProcess {
  proc: ReturnType<typeof Bun.spawn>;
  kill(): void;
}

export interface HostFileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
}

export interface HostRuntime {
  readonly host: ExecHost;
  exec(argv: readonly string[], opts?: HostExecOptions): Promise<ExecResult>;
  spawn(argv: readonly string[], opts?: HostSpawnOptions): Promise<HostProcess>;
  home(): Promise<string>;
  binary(name: string): Promise<string | null>;
  isDirectory(path: string): Promise<boolean>;
  isFile(path: string): Promise<boolean>;
  stat(path: string): Promise<HostFileInfo | null>;
  readFile(path: string, maxBytes: number): Promise<Uint8Array>;
  listFiles(path: string, maxFiles?: number): Promise<HostFileInfo[]>;
  processAlive(pid: number): Promise<boolean>;
  claudeStarter(pid: number, startedAt: string): Promise<string | undefined>;
  sqliteQuery<T extends object>(path: string, sql: string): Promise<T[]>;
}

export interface HostSpawnOptions {
  cwd?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  passEnv?: readonly string[] | undefined;
  stdin?: "pipe" | "ignore" | Uint8Array | undefined;
  stdout?: "pipe" | "ignore" | undefined;
  stderr?: "pipe" | "ignore" | undefined;
}

export interface HostExecOptions {
  /** Stop the local process or transport. The remote command may still have effects. */
  signal?: AbortSignal | undefined;
  passEnv?: readonly string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  input?: string | Uint8Array | undefined;
  /** For SSH, includes channel queueing and connection setup. */
  timeoutMs?: number | undefined;
  login?: boolean | undefined;
}

export class SshError extends OrcError {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message, "SSH_FAILED", 502);
    this.name = "SshError";
  }
}

export const LOCAL_HOST: ExecHost = { kind: "local" };

export const ALIAS_PATTERN = /^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/;

const PROBE_BINARIES = [
  ...new Set([
    ...CODING_AGENTS.flatMap((agent) => agent.binaries),
    "acpx",
    "git",
    "bun",
    "node",
    "python3",
    "rg",
  ]),
];

const FORWARD_PREFIXES = ["ANTHROPIC_", "OPENAI_", "GEMINI_", "GOOGLE_GENAI_"];
const FORWARD_KEYS = new Set([
  "GOOGLE_API_KEY",
  "ORC_ACTIVE_PROJECT",
  "ORC_PROJECT",
  "ORC_AGENT",
  "ORC_SESSION_ID",
  "ORC_JOB_RUN_ID",
  "ORC_RULE_ACTION",
  "COLORTERM",
  "TERM_PROGRAM",
]);

const LOGIN_SHELL =
  'case "$SHELL" in */bash|*/zsh|*/ksh|*/sh|*/dash) exec "$SHELL" -lc "$0" ;; *) exec /bin/sh -lc "$0" ;; esac';

const VERIFY_TTL_MS = 5_000;
const PROBE_TTL_MS = 30_000;
const MASTER_IDLE_MS = 60_000;
// OpenSSH commonly permits ten sessions per connection. Leave headroom for
// health checks and tunnel management while adapters fan out filesystem reads.
const MAX_SHARED_SESSIONS = 8;
const SSH_ATTEMPTS = 3;
const logger = createLogger("core:ssh");

const pendingMasters = new Map<string, { key: string; promise: Promise<void> }>();
const closingMasters = new Map<string, Promise<void>>();
const verifiedMasters = new Map<string, number>();
// Late results from a replaced connection must not invalidate its successor.
const masterGenerations = new Map<string, symbol>();
const probes = new Map<string, { at: number; probe: Promise<HostProbe> }>();
const liveProcesses = new Map<string, number>();
const activeCommands = new Map<string, number>();
const commandWaiters = new Map<string, Array<() => void>>();
const idleMasters = new Map<string, ReturnType<typeof setTimeout>>();
const retiring = new Set<string>();
const allocatedPorts = new Map<string, number>();

export function resolveExecHost(config: OrcConfig = loadConfig()): ExecHost {
  return execHostFor(config.ssh.host ?? null, config);
}

export function execHostFor(alias: string | null, config: OrcConfig = loadConfig()): ExecHost {
  if (!alias) return LOCAL_HOST;
  if (!ALIAS_PATTERN.test(alias)) throw new ValidationError(`Invalid SSH host alias: ${alias}`);
  const bind = config.api.host;
  const target = ["0.0.0.0", "::", "", "localhost"].includes(bind) ? "127.0.0.1" : bind;
  const apiTarget = `${target.includes(":") ? `[${target}]` : target}:${config.api.port}`;
  return {
    kind: "ssh",
    alias,
    automaticPort: config.ssh.remote_port === undefined,
    remotePort: config.ssh.remote_port ?? allocatedPorts.get(`${alias}|${apiTarget}`) ?? 0,
    apiTarget,
    secret: configuredApiSecret(config.api.secret),
    connectTimeoutSecs: config.ssh.connect_timeout_secs,
  };
}

export function hostAlias(host: ExecHost): string | null {
  return host.kind === "ssh" ? host.alias : null;
}

export function resolveProjectHost(
  projectHost: string | null | undefined,
  config: OrcConfig = loadConfig(),
): string | null {
  if (projectHost === "local") return null;
  if (projectHost) return projectHost;
  return hostAlias(resolveExecHost(config));
}

export function projectHostKey(
  projectHost: string | null | undefined,
  config: OrcConfig = loadConfig(),
): string {
  return resolveProjectHost(projectHost, config) ?? "local";
}

export function hostPlatform(host: ExecHost): NodeJS.Platform {
  return host.kind === "ssh" ? "linux" : process.platform;
}

export function orcUrlOnHost(host: SshExecHost): string {
  if (!host.remotePort)
    throw new SshError("SSH tunnel must be connected before configuring the agent callback");
  return `http://127.0.0.1:${host.remotePort}`;
}

export function shQuote(value: string): string {
  if (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function shPath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${shQuote(path.slice(2))}`;
  return shQuote(path);
}

export interface RemoteCommandOptions {
  cwd?: string | undefined;
  envFile?: string | undefined;
  pidFile?: string | undefined;
  login?: boolean | undefined;
}

export function remoteCommand(argv: readonly string[], opts: RemoteCommandOptions = {}): string {
  const steps: string[] = [];
  if (opts.pidFile) steps.push(`echo $$ > ${shQuote(opts.pidFile)}`);
  if (opts.envFile) steps.push(`. ${shQuote(opts.envFile)}`, `rm -f ${shQuote(opts.envFile)}`);
  if (opts.cwd) steps.push(`cd ${shPath(opts.cwd)}`);
  steps.push(`exec ${argv.map(shQuote).join(" ")}`);
  const script = steps.join(" && ");
  if (opts.login === false) return `exec /bin/sh -c ${shQuote(script)}`;
  return `exec /bin/sh -c ${shQuote(LOGIN_SHELL)} ${shQuote(script)}`;
}

export function envScript(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(([key, value]) => `export ${key}=${shQuote(value)}\n`)
    .join("");
}

export function forwardedEnv(
  host: SshExecHost,
  env: Record<string, string | undefined>,
  passEnv: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      FORWARD_KEYS.has(key) ||
      passEnv.includes(key) ||
      FORWARD_PREFIXES.some((prefix) => key.startsWith(prefix))
    )
      out[key] = value;
  }
  out.ORC_API_BASE = orcUrlOnHost(host);
  if (host.secret) out.ORC_API_SECRET = host.secret;
  return out;
}

function sshDir(): string {
  return join(userHome(), ".orc", "ssh");
}

// Windows OpenSSH has no ControlMaster: orc keeps a plain tunnel process and runs each command
// on its own connection.
export function connectionSharing(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

export function sshBinary(): string {
  const bin = Bun.which("ssh", { PATH: process.env.PATH ?? "" });
  if (!bin) throw new ValidationError("The OpenSSH client (ssh) is not installed where orc runs");
  return bin;
}

function commonOptions(host: Pick<SshExecHost, "connectTimeoutSecs">): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${host.connectTimeoutSecs}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
  ];
}

function masterOptions(host: Pick<SshExecHost, "connectTimeoutSecs">): string[] {
  return [...commonOptions(host), "-o", `ControlPath=${join(sshDir(), "%C")}`];
}

export function sshArgv(
  host: SshExecHost,
  remote: string,
  opts: { tty?: boolean; shared?: boolean } = {},
): string[] {
  const connectionOptions =
    opts.shared && connectionSharing()
      ? [...masterOptions(host), "-o", "ControlMaster=no", "-o", "ProxyCommand=false"]
      : [...commonOptions(host), "-o", "ControlMaster=no", "-o", "ControlPath=none"];
  return [sshBinary(), ...connectionOptions, opts.tty ? "-tt" : "-T", host.alias, remote];
}

export function sshMasterArgv(host: SshExecHost, reverseForward: string | null): string[] {
  return [
    sshBinary(),
    ...masterOptions(host),
    "-o",
    "ControlMaster=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-f",
    "-N",
    ...(reverseForward ? ["-R", reverseForward] : []),
    host.alias,
  ];
}

async function collect(proc: ReturnType<typeof Bun.spawn>): Promise<ExecResult> {
  const [buffer, stderr, code] = await Promise.all([
    proc.stdout instanceof ReadableStream
      ? new Response(proc.stdout).arrayBuffer()
      : new ArrayBuffer(0),
    proc.stderr instanceof ReadableStream ? new Response(proc.stderr).text() : "",
    proc.exited,
  ]);
  const bytes = new Uint8Array(buffer);
  return { code, stdout: new TextDecoder().decode(bytes), stderr, bytes };
}

export function sshTunnelArgv(host: SshExecHost, reverseForward: string): string[] {
  return [
    sshBinary(),
    "-v",
    ...commonOptions(host),
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ExitOnForwardFailure=yes",
    "-N",
    "-R",
    reverseForward,
    host.alias,
  ];
}

export function parseTunnelReady(log: string): { ready: boolean; port: number | null } {
  const allocated = /Allocated port (\d+) for remote forward/.exec(log)?.[1];
  return {
    ready: /forwarding_success: all expected forwarding replies received/.test(log),
    port: allocated ? Number(allocated) : null,
  };
}

interface Tunnel {
  proc: ReturnType<typeof Bun.spawn> | null;
  forward: string;
  port: number | null;
}

const tunnels = new Map<string, Tunnel>();
let tunnelExitHook = false;

function tunnelPidFile(alias: string): string {
  return join(sshDir(), `${alias}.tunnel.pid`);
}

function tunnelAlive(alias: string): boolean {
  const tunnel = tunnels.get(alias);
  return Boolean(tunnel && (tunnel.proc === null || tunnel.proc.exitCode === null));
}

function closeTunnel(alias: string): void {
  const tunnel = tunnels.get(alias);
  tunnels.delete(alias);
  try {
    tunnel?.proc?.kill();
  } catch {}
  try {
    unlinkSync(tunnelPidFile(alias));
  } catch {}
}

function killOrphanTunnel(alias: string): void {
  if (!tunnels.has(alias)) killLeftoverSsh(tunnelPidFile(alias));
}

/** Stops the ssh process a killed daemon left behind, if that process ID is still an ssh. */
export function killLeftoverSsh(file: string): void {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8").trim());
  try {
    unlinkSync(file);
  } catch {}
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const list = Bun.spawnSync(
    process.platform === "win32"
      ? ["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]
      : ["ps", "-p", String(pid), "-o", "comm="],
    { stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 5_000 },
  );
  if (!/^"?(\S*\/)?ssh(\.exe)?("|$)/i.test(list.stdout.toString().trim())) return;
  try {
    process.kill(pid);
    logger.info("Stopped SSH connection left by a previous orc", { pid });
  } catch {}
}

async function waitForTunnel(
  proc: ReturnType<typeof Bun.spawn>,
  timeoutMs: number,
): Promise<{ ok: boolean; port: number | null; log: string }> {
  const stream = proc.stderr as ReadableStream<Uint8Array>;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let log = "";
  const deadline = Date.now() + timeoutMs;
  const result = await (async () => {
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(0, deadline - Date.now())).then(() => null),
      ]);
      if (chunk === null) break;
      if (chunk.done) return { ok: false, port: null, log };
      log = `${log}${decoder.decode(chunk.value, { stream: true })}`.slice(-64_000);
      const ready = parseTunnelReady(log);
      if (ready.ready) return { ok: true, port: ready.port, log };
    }
    return { ok: false, port: null, log: `${log}\nConnection timed out` };
  })();
  // Keep draining so a chatty -v connection never blocks on a full pipe.
  void (async () => {
    try {
      for (;;) if ((await reader.read()).done) return;
    } catch {}
  })();
  return result;
}

async function startTunnel(host: SshExecHost): Promise<void> {
  mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
  const forward = `${host.automaticPort ? "auto" : host.remotePort}:${host.apiTarget}`;
  const current = tunnels.get(host.alias);
  if (current && tunnelAlive(host.alias) && current.forward === forward) {
    if (current.port) {
      allocatedPorts.set(`${host.alias}|${host.apiTarget}`, current.port);
      host.remotePort = current.port;
    }
    return;
  }
  masterGenerations.set(host.alias, Symbol());
  closeTunnel(host.alias);
  killOrphanTunnel(host.alias);
  if (!host.automaticPort && (await remoteApiReachable(host))) {
    tunnels.set(host.alias, { proc: null, forward, port: null });
    return;
  }
  const spec = host.automaticPort
    ? `127.0.0.1:0:${host.apiTarget}`
    : `${host.remotePort}:${host.apiTarget}`;
  const proc = Bun.spawn(sshTunnelArgv(host, spec), {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    windowsHide: true,
  });
  const ready = await waitForTunnel(proc, (host.connectTimeoutSecs + 20) * 1000);
  if (!ready.ok || (host.automaticPort && !ready.port)) {
    try {
      proc.kill();
    } catch {}
    const failure = ready.log
      .split("\n")
      .filter((line) => !line.startsWith("debug"))
      .join("\n");
    throw new SshError(describeSshFailure(host.alias, failure), isSshTransportFailure(failure));
  }
  tunnels.set(host.alias, { proc, forward, port: ready.port });
  writeFileSync(tunnelPidFile(host.alias), String(proc.pid), { mode: 0o600 });
  if (!tunnelExitHook) {
    tunnelExitHook = true;
    process.once("exit", () => {
      for (const alias of [...tunnels.keys()]) closeTunnel(alias);
    });
  }
  void proc.exited.then(() => {
    if (tunnels.get(host.alias)?.proc !== proc) return;
    logger.warn("SSH tunnel closed", { alias: host.alias, code: proc.exitCode });
    closeTunnel(host.alias);
    masterGenerations.set(host.alias, Symbol());
    forgetHost(host.alias);
  });
  if (ready.port) {
    allocatedPorts.set(`${host.alias}|${host.apiTarget}`, ready.port);
    host.remotePort = ready.port;
  }
}

async function controlCommand(
  alias: string,
  command: "check" | "exit",
  connectTimeoutSecs = 10,
): Promise<boolean> {
  if (!connectionSharing()) {
    if (command === "check") return tunnelAlive(alias);
    closeTunnel(alias);
    return true;
  }
  const proc = Bun.spawn(
    [sshBinary(), ...masterOptions({ connectTimeoutSecs }), "-O", command, alias],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, windowsHide: true },
  );
  const result = await collect(proc);
  if (command === "check" && result.code !== 0) {
    const socket = /Control socket connect\((.+)\): Connection refused/.exec(result.stderr)?.[1];
    if (socket && resolve(dirname(socket)) === resolve(sshDir())) {
      try {
        if (lstatSync(socket).isSocket()) {
          unlinkSync(socket);
          logger.warn("Removed stale SSH control socket", { alias, reason: "connection_refused" });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return result.code === 0;
}

export function describeSshFailure(alias: string, log: string): string {
  const text = log.trim();
  if (/host key verification failed|no .* host key is known/i.test(text))
    return `The host key for ${alias} is not trusted yet. Run "ssh ${alias}" once where orc runs and accept it.`;
  if (/permission denied/i.test(text))
    return `${alias} rejected the login. orc cannot answer password prompts, so configure a key (IdentityFile in ~/.ssh/config or ssh-agent).`;
  if (/remote port forwarding failed/i.test(text))
    return `${alias} refused the reverse tunnel: its port is already in use. Clear the tunnel port override to choose an available port automatically.`;
  if (/could not resolve hostname/i.test(text))
    return `${alias} does not resolve. Check the HostName in ~/.ssh/config.`;
  if (/bad owner or permissions/i.test(text))
    return `ssh refuses to read your SSH config or key: ${text.split("\n").pop()}. Fix ownership and permissions (chmod 600).`;
  if (/connection timed out|operation timed out/i.test(text))
    return `Connecting to ${alias} timed out.`;
  const last = text.split("\n").filter(Boolean).slice(-3).join(" ");
  return `Could not connect to ${alias}${last ? `: ${last}` : ""}`;
}

async function startMaster(host: SshExecHost): Promise<void> {
  if (!connectionSharing()) return startTunnel(host);
  mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
  const forward = `${host.automaticPort ? "auto" : host.remotePort}:${host.apiTarget}`;
  const stateFile = join(sshDir(), `${host.alias}.forward`);
  const current = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "";
  if (await controlCommand(host.alias, "check")) {
    if (current === forward) return;
    if (!host.automaticPort && current === "direct" && (await remoteApiReachable(host, true)))
      return;
    if (host.automaticPort && current.startsWith(`${forward}|`)) {
      const port = Number(current.slice(forward.length + 1));
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        allocatedPorts.set(`${host.alias}|${host.apiTarget}`, port);
        host.remotePort = port;
        return;
      }
    }
    masterGenerations.set(host.alias, Symbol());
    await controlCommand(host.alias, "exit");
  }
  masterGenerations.set(host.alias, Symbol());
  const direct = !host.automaticPort && (await remoteApiReachable(host));
  const log = join(sshDir(), `${host.alias}.log`);
  writeFileSync(log, "", { mode: 0o600 });
  const proc = Bun.spawn(
    sshMasterArgv(
      host,
      host.automaticPort || direct ? null : `${host.remotePort}:${host.apiTarget}`,
    ),
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: Bun.file(log),
      timeout: (host.connectTimeoutSecs + 20) * 1000,
    },
  );
  if ((await proc.exited) !== 0) {
    let failure = readFileSync(log, "utf8");
    // The host API can become reachable between the preflight and a failed
    // reverse bind. Recover by establishing the same shared master without a
    // tunnel instead of falling back to unshared one-shot connections.
    if (
      !host.automaticPort &&
      !direct &&
      /remote port forwarding failed/i.test(failure) &&
      (await remoteApiReachable(host))
    ) {
      writeFileSync(log, "", { mode: 0o600 });
      const fallback = Bun.spawn(sshMasterArgv(host, null), {
        stdin: "ignore",
        stdout: "ignore",
        stderr: Bun.file(log),
        timeout: (host.connectTimeoutSecs + 20) * 1000,
      });
      if ((await fallback.exited) === 0) {
        if (!(await controlCommand(host.alias, "check")))
          throw new SshError(`SSH connection sharing could not start for ${host.alias}`, true);
        writeFileSync(stateFile, "direct", { mode: 0o600 });
        return;
      }
      failure = readFileSync(log, "utf8");
    }
    throw new SshError(describeSshFailure(host.alias, failure), isSshTransportFailure(failure));
  }
  if (!(await controlCommand(host.alias, "check")))
    throw new SshError(`SSH connection sharing could not start for ${host.alias}`, true);
  if (direct) {
    writeFileSync(stateFile, "direct", { mode: 0o600 });
    return;
  }
  if (host.automaticPort) {
    const allocation = await collect(
      Bun.spawn(
        [
          sshBinary(),
          ...masterOptions(host),
          "-O",
          "forward",
          "-R",
          `127.0.0.1:0:${host.apiTarget}`,
          host.alias,
        ],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: (host.connectTimeoutSecs + 5) * 1000,
        },
      ),
    );
    const port = Number(allocation.stdout.trim());
    if (allocation.code !== 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      await controlCommand(host.alias, "exit");
      throw new SshError(
        "SSH could not allocate an available callback port. Check that remote forwarding is allowed.",
      );
    }
    allocatedPorts.set(`${host.alias}|${host.apiTarget}`, port);
    host.remotePort = port;
    writeFileSync(stateFile, `${forward}|${port}`, { mode: 0o600 });
    return;
  }
  writeFileSync(stateFile, forward, { mode: 0o600 });
}

async function remoteApiReachable(host: SshExecHost, shared = false): Promise<boolean> {
  const result = Bun.spawn(
    sshArgv(
      host,
      remoteCommand(
        [
          "curl",
          "-fsS",
          "--max-time",
          "3",
          ...(host.secret ? ["-H", `Authorization: Bearer ${host.secret}`] : []),
          `${orcUrlOnHost(host)}/api/ssh`,
        ],
        { login: false },
      ),
      { shared },
    ),
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: (host.connectTimeoutSecs + 5) * 1000,
      windowsHide: true,
    },
  );
  return (await result.exited) === 0;
}

export async function ensureSshMaster(host: SshExecHost): Promise<void> {
  const key = `${host.alias}|${host.remotePort}|${host.apiTarget}`;
  await closingMasters.get(host.alias);
  const pending = pendingMasters.get(host.alias);
  if (pending) {
    await pending.promise;
    if (pending.key !== key) return ensureSshMaster(host);
  } else {
    const promise = (async () => {
      const recentlyVerified = (verifiedMasters.get(key) ?? 0) > Date.now() - VERIFY_TTL_MS;
      if (recentlyVerified && (await controlCommand(host.alias, "check"))) return;
      for (let attempt = 1; ; attempt++) {
        try {
          await startMaster(host);
          if (attempt > 1) logger.info("SSH connection recovered", { alias: host.alias, attempt });
          return;
        } catch (error) {
          if (!(error instanceof SshError) || !error.retryable || attempt >= SSH_ATTEMPTS) {
            logger.warn("SSH connection failed", {
              alias: host.alias,
              attempt,
              retryable: error instanceof SshError && error.retryable,
            });
            throw error;
          }
          logger.warn("Retrying SSH connection", {
            alias: host.alias,
            attempt,
            nextAttempt: attempt + 1,
            delayMs: 250 * attempt,
          });
          await Bun.sleep(250 * attempt);
        }
      }
    })();
    const entry = { key, promise };
    pendingMasters.set(host.alias, entry);
    try {
      await promise;
    } finally {
      if (pendingMasters.get(host.alias) === entry) pendingMasters.delete(host.alias);
    }
  }
  if (host.automaticPort)
    host.remotePort = allocatedPorts.get(`${host.alias}|${host.apiTarget}`) ?? 0;
  if (!masterGenerations.has(host.alias)) masterGenerations.set(host.alias, Symbol());
  verifiedMasters.set(key, Date.now());
  scheduleMasterIdle(host.alias);
}

function forgetHost(alias: string): void {
  for (const key of verifiedMasters.keys())
    if (key.startsWith(`${alias}|`)) verifiedMasters.delete(key);
  probes.delete(alias);
}

export function trackHostProcess(alias: string, exited: Promise<unknown>): void {
  clearMasterIdle(alias);
  liveProcesses.set(alias, (liveProcesses.get(alias) ?? 0) + 1);
  void exited.finally(() => {
    const left = (liveProcesses.get(alias) ?? 1) - 1;
    if (left > 0) {
      liveProcesses.set(alias, left);
      return;
    }
    liveProcesses.delete(alias);
    if (retiring.has(alias) && !masterInUse(alias)) void retireSshMaster(alias);
    else scheduleMasterIdle(alias);
  });
}

function masterInUse(alias: string): boolean {
  return Boolean(
    activeCommands.get(alias) || liveProcesses.get(alias) || commandWaiters.get(alias)?.length,
  );
}

function clearMasterIdle(alias: string): void {
  const timer = idleMasters.get(alias);
  if (timer) clearTimeout(timer);
  idleMasters.delete(alias);
}

function scheduleMasterIdle(alias: string): void {
  clearMasterIdle(alias);
  if (masterInUse(alias) || retiring.has(alias)) return;
  const timer = setTimeout(() => {
    idleMasters.delete(alias);
    if (!masterInUse(alias)) void retireSshMaster(alias);
  }, MASTER_IDLE_MS);
  timer.unref();
  idleMasters.set(alias, timer);
}

function commandTimeLeft(alias: string, deadline: number | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const left = Math.ceil(deadline - performance.now());
  if (left <= 0) throw new SshError(`SSH command on ${alias} timed out`);
  return left;
}

async function commandSetup(host: SshExecHost, deadline: number | undefined): Promise<void> {
  const timeoutMs = commandTimeLeft(host.alias, deadline);
  if (timeoutMs === undefined) return ensureSshMaster(host);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ensureSshMaster(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SshError(`SSH command on ${host.alias} timed out`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function beginHostCommand(alias: string, deadline: number | undefined): Promise<void> {
  const timeoutMs = commandTimeLeft(alias, deadline);
  clearMasterIdle(alias);
  const active = activeCommands.get(alias) ?? 0;
  if (active < MAX_SHARED_SESSIONS) {
    activeCommands.set(alias, active + 1);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const waiters = commandWaiters.get(alias) ?? [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = () => {
      clearTimeout(timer);
      resolve();
    };
    waiters.push(ready);
    commandWaiters.set(alias, waiters);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        const index = waiters.indexOf(ready);
        if (index < 0) return;
        waiters.splice(index, 1);
        if (waiters.length === 0) commandWaiters.delete(alias);
        reject(new SshError(`SSH command on ${alias} timed out`));
      }, timeoutMs);
    }
  });
}

function endHostCommand(alias: string): void {
  const waiters = commandWaiters.get(alias);
  const next = waiters?.shift();
  if (waiters?.length === 0) commandWaiters.delete(alias);
  if (next) {
    next();
    return;
  }
  const left = (activeCommands.get(alias) ?? 1) - 1;
  if (left > 0) activeCommands.set(alias, left);
  else activeCommands.delete(alias);
  if (retiring.has(alias) && !masterInUse(alias)) void retireSshMaster(alias);
  else scheduleMasterIdle(alias);
}

async function closeSshMaster(alias: string): Promise<void> {
  clearMasterIdle(alias);
  const existing = closingMasters.get(alias);
  if (existing) return existing;
  const closing = (async () => {
    retiring.delete(alias);
    masterGenerations.set(alias, Symbol());
    forgetHost(alias);
    try {
      await controlCommand(alias, "exit");
    } catch {}
  })().finally(() => closingMasters.delete(alias));
  closingMasters.set(alias, closing);
  return closing;
}

export async function retireSshMaster(alias: string): Promise<void> {
  if (masterInUse(alias)) {
    retiring.add(alias);
    forgetHost(alias);
    return;
  }
  const pending = pendingMasters.get(alias);
  if (pending) {
    retiring.add(alias);
    await pending.promise.catch(() => undefined);
    if (masterInUse(alias)) return;
  }
  await closeSshMaster(alias);
}

export function isSshTransportFailure(stderr: string): boolean {
  return /(?:control socket connect|mux_client_|kex_exchange_identification|connection (?:closed|reset) by|broken pipe|connection timed out|connect to host .*connection refused)/i.test(
    stderr,
  );
}

export async function hostExec(
  host: ExecHost,
  argv: readonly string[],
  opts: HostExecOptions = {},
): Promise<ExecResult> {
  opts.signal?.throwIfAborted();
  const input =
    opts.input === undefined
      ? "ignore"
      : typeof opts.input === "string"
        ? new TextEncoder().encode(opts.input)
        : opts.input;
  if (host.kind === "local") {
    return collect(
      Bun.spawn([...argv], {
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env: { ...process.env, ...opts.env },
        stdin: input,
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      }),
    );
  }
  if (opts.passEnv !== undefined) {
    const prepared = await prepareSshSpawn(host, opts);
    try {
      opts.signal?.throwIfAborted();
      const proc = Bun.spawn(prepared.argv(argv, opts.cwd), {
        ...(opts.signal ? { signal: opts.signal } : {}),
        env: process.env,
        stdin: input,
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      });
      prepared.track(proc.exited);
      return await collect(proc);
    } finally {
      await prepared.stop();
    }
  }
  const deadline = opts.timeoutMs ? performance.now() + opts.timeoutMs : undefined;
  await beginHostCommand(host.alias, deadline);
  try {
    for (let attempt = 1; ; attempt++) {
      await commandSetup(host, deadline);
      opts.signal?.throwIfAborted();
      const generation = masterGenerations.get(host.alias);
      const withEnv = opts.env
        ? ["env", ...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`), ...argv]
        : argv;
      const remainingTimeoutMs = commandTimeLeft(host.alias, deadline);
      const diagnosticsPath = join(sshDir(), `command-${randomUUID()}.log`);
      closeSync(openSync(diagnosticsPath, "wx", 0o600));
      let result: ExecResult;
      let diagnostics: string;
      try {
        const command = sshArgv(
          host,
          remoteCommand(withEnv, { cwd: opts.cwd, login: opts.login }),
          {
            shared: true,
          },
        );
        command.splice(1, 0, "-E", diagnosticsPath);
        result = await collect(
          Bun.spawn(command, {
            ...(opts.signal ? { signal: opts.signal } : {}),
            env: process.env,
            stdin: input,
            stdout: "pipe",
            stderr: "pipe",
            windowsHide: true,
            ...(remainingTimeoutMs !== undefined ? { timeout: remainingTimeoutMs } : {}),
          }),
        );
        opts.signal?.throwIfAborted();
        diagnostics = readFileSync(diagnosticsPath, "utf8");
      } finally {
        unlinkSync(diagnosticsPath);
      }
      if (diagnostics) result.stderr = `${diagnostics}${result.stderr}`;
      if (result.code === 255 && isSshTransportFailure(diagnostics)) {
        logger.warn("SSH transport failed", { alias: host.alias, attempt });
        if (masterGenerations.get(host.alias) === generation) await closeSshMaster(host.alias);
      }
      // With fallback disabled, a handshake failure precedes remote execution.
      // Session/stream failures are ambiguous and must never replay a command.
      if (
        result.code === 255 &&
        result.stdout.length === 0 &&
        /(?:^kex_exchange_identification:|^mux_client_hello_exchange:|^Connection closed by UNKNOWN port 65535\r?$)/im.test(
          diagnostics,
        )
      ) {
        if (attempt < SSH_ATTEMPTS) {
          logger.warn("Retrying SSH command before remote execution", {
            alias: host.alias,
            attempt,
          });
          const delay = Math.min(250 * attempt, commandTimeLeft(host.alias, deadline) ?? 500);
          await Bun.sleep(delay);
          continue;
        }
        logger.warn("SSH command connection failed", { alias: host.alias, attempt });
      } else if (attempt > 1) {
        logger.info("SSH command connection recovered", { alias: host.alias, attempt });
      }
      return result;
    }
  } finally {
    endHostCommand(host.alias);
  }
}

export async function writeHostFile(
  host: SshExecHost,
  path: string,
  content: string,
): Promise<void> {
  const result = await hostExec(host, ["/bin/sh", "-c", 'umask 077 && cat > "$1"', "sh", path], {
    input: content,
    login: false,
  });
  if (result.code !== 0)
    throw new SshError(`Could not write ${path} on ${host.alias}: ${result.stderr.trim()}`);
}

export async function removeHostFile(host: SshExecHost, path: string): Promise<void> {
  await hostExec(host, ["rm", "-f", path], { login: false }).catch(() => undefined);
}

export function remoteTempPath(suffix: string): string {
  return `/tmp/orc-${ulid().toLowerCase()}${suffix}`;
}

export async function hostSpawn(
  host: ExecHost,
  argv: readonly string[],
  opts: HostSpawnOptions = {},
): Promise<HostProcess> {
  const stdio = {
    stdin: opts.stdin ?? "ignore",
    stdout: opts.stdout ?? "pipe",
    stderr: opts.stderr ?? "pipe",
  } as const;
  if (host.kind === "local") {
    const proc = Bun.spawn({
      cmd: [...argv],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env as Record<string, string> } : {}),
      ...stdio,
      windowsHide: true,
    }) as ReturnType<typeof Bun.spawn>;
    return {
      proc,
      kill: () => {
        try {
          proc.kill();
        } catch {}
      },
    };
  }
  const prepared = await prepareSshSpawn(host, opts);
  const proc = Bun.spawn({
    cmd: prepared.argv(argv, opts.cwd),
    env: process.env,
    ...stdio,
    windowsHide: true,
  }) as ReturnType<typeof Bun.spawn>;
  prepared.track(proc.exited);
  return {
    proc,
    kill: () => {
      void prepared.stop().finally(() => {
        try {
          proc.kill();
        } catch {}
      });
    },
  };
}

export interface PreparedSshSpawn {
  argv(command: readonly string[], cwd?: string | undefined): string[];
  track(exited: Promise<unknown>): void;
  stop(): Promise<void>;
}

export async function prepareSshSpawn(
  host: SshExecHost,
  opts: Pick<HostSpawnOptions, "env" | "passEnv"> = {},
): Promise<PreparedSshSpawn> {
  await ensureSshMaster(host);
  const envFile = remoteTempPath(".env");
  const pidFile = remoteTempPath(".pid");
  await writeHostFile(
    host,
    envFile,
    envScript(forwardedEnv(host, opts.env ?? process.env, opts.passEnv)),
  );
  let stopped = false;
  return {
    argv: (command, cwd) => sshArgv(host, remoteCommand(command, { cwd, envFile, pidFile })),
    track: (exited) => {
      trackHostProcess(host.alias, exited);
      void exited.then(() => {
        if (!stopped) void removeHostFile(host, pidFile);
      });
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await signalRemote(host, pidFile);
    },
  };
}

async function signalRemote(host: SshExecHost, pidFile: string): Promise<void> {
  await hostExec(
    host,
    [
      "/bin/sh",
      "-c",
      'p=$(cat "$1" 2>/dev/null) && { kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }; rm -f "$1"',
      "sh",
      pidFile,
    ],
    { login: false, timeoutMs: 10_000 },
  ).catch(() => undefined);
}

export function parseProbe(stdout: string): HostProbe {
  const probe: HostProbe = { os: "", home: "", dataHome: "", shell: "", binaries: {} };
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at < 0) continue;
    const key = line.slice(0, at);
    const value = line.slice(at + 1).trim();
    if (key === "os") probe.os = value;
    else if (key === "home") probe.home = value;
    else if (key === "data_home") probe.dataHome = value;
    else if (key === "shell") probe.shell = value;
    else if (key.startsWith("bin."))
      probe.binaries[key.slice(4)] = value.startsWith("/") ? value : null;
  }
  return probe;
}

async function runProbe(host: SshExecHost): Promise<HostProbe> {
  const script = [
    'printf "os=%s\\n" "$(uname -s)"',
    'printf "home=%s\\n" "$HOME"',
    'printf "data_home=%s\\n" "$XDG_DATA_HOME"',
    'printf "shell=%s\\n" "$SHELL"',
    `for b in ${PROBE_BINARIES.join(" ")}; do printf "bin.%s=%s\\n" "$b" "$(command -v "$b" 2>/dev/null)"; done`,
  ].join("; ");
  const result = await hostExec(host, ["/bin/sh", "-c", script], {
    timeoutMs: 30_000,
  });
  if (result.code !== 0)
    throw new SshError(describeSshFailure(host.alias, result.stderr || result.stdout));
  const probe = parseProbe(result.stdout);
  if (!/^(Linux|Darwin|FreeBSD|OpenBSD|NetBSD)$/.test(probe.os))
    throw new SshError(
      `${host.alias} reports OS "${probe.os || "unknown"}"; SSH host mode needs a Linux, macOS or BSD host`,
    );
  if (!probe.home.startsWith("/")) throw new SshError(`${host.alias} did not report a home folder`);
  return probe;
}

export async function probeHost(host: SshExecHost, fresh = false): Promise<HostProbe> {
  const cached = probes.get(host.alias);
  if (!fresh && cached && cached.at > Date.now() - PROBE_TTL_MS) return cached.probe;
  const probe = runProbe(host);
  probes.set(host.alias, { at: Date.now(), probe });
  probe.catch(() => probes.delete(host.alias));
  return probe;
}

export async function hostBinary(host: ExecHost, name: string): Promise<string | null> {
  if (host.kind === "local") return localAgentBinary(name);
  return (await probeHost(host)).binaries[name] ?? null;
}

export async function expandHostPath(host: ExecHost, path: string): Promise<string> {
  if (path !== "~" && !path.startsWith("~/")) return path;
  if (host.kind === "local") return path === "~" ? userHome() : join(userHome(), path.slice(2));
  const { home } = await probeHost(host);
  return path === "~" ? home : `${home}/${path.slice(2)}`;
}

export async function hostHome(host: ExecHost): Promise<string> {
  return host.kind === "local" ? userHome() : (await probeHost(host)).home;
}

/**
 * A working folder that exists on the execution host. ORC's data home is
 * container-local when ORC runs in Docker, so an SSH host cannot cd into a folder
 * there (the Assistant's profile scope, or a job/digest pointed at it); such a
 * folder resolves to the host home instead. The prefix heuristic cannot tell Docker
 * from a native install, but the blast radius is confined to ORC's own data home.
 */
export async function hostWorkingDir(host: ExecHost, cwd: string): Promise<string> {
  if (host.kind !== "ssh") return cwd;
  const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const target = normalize(cwd);
  const home = normalize(orcHome());
  const containerLocal =
    target === home || target.startsWith(`${home}/`) || target.startsWith(`${home}\\`);
  return containerLocal ? hostHome(host) : cwd;
}

function pathCheckResult(host: SshExecHost, result: ExecResult): boolean {
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new SshError(describeSshFailure(host.alias, result.stderr || "Remote path check failed"));
}

export async function hostIsDirectory(host: ExecHost, path: string): Promise<boolean> {
  if (host.kind === "local") {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }
  const result = await hostExec(host, ["test", "-d", await expandHostPath(host, path)], {
    login: false,
    timeoutMs: 30_000,
  });
  return pathCheckResult(host, result);
}

export async function hostIsFile(host: ExecHost, path: string): Promise<boolean> {
  const target = await expandHostPath(host, path);
  if (host.kind === "local") {
    try {
      return statSync(target).isFile();
    } catch {
      return false;
    }
  }
  const result = await hostExec(host, ["test", "-f", target], {
    login: false,
    timeoutMs: 30_000,
  });
  return pathCheckResult(host, result);
}

export async function readHostFile(
  host: ExecHost,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const target = await expandHostPath(host, path);
  if (host.kind === "local") {
    const stat = statSync(target);
    if (!stat.isFile()) throw new ValidationError(`Not a readable file: ${target}`);
    if (stat.size > maxBytes) throw new ValidationError(`File is too large to read: ${target}`);
    return new Uint8Array(await Bun.file(target).arrayBuffer());
  }
  const size = await hostExec(host, ["wc", "-c", target], {
    login: false,
    timeoutMs: 30_000,
  });
  if (size.code !== 0) throw new ValidationError(`Not a readable file: ${target}`);
  const bytes = Number.parseInt(size.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (!Number.isFinite(bytes))
    throw new ValidationError(`Could not determine file size: ${target}`);
  if (bytes > maxBytes) throw new ValidationError(`File is too large to read: ${target}`);
  const result = await hostExec(host, ["cat", target], {
    login: false,
    timeoutMs: 60_000,
  });
  if (result.code !== 0) throw new ValidationError(`Could not read file: ${target}`);
  return result.bytes ?? new TextEncoder().encode(result.stdout);
}

const REMOTE_LIST_FILES = `
import json, os, sys
request = json.load(sys.stdin)
root = os.path.expanduser(request["path"])
limit = int(request["limit"])
out = []
if os.path.isdir(root):
  for current, dirs, files in os.walk(root, followlinks=False):
    dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(current, name))]
    for name in files:
      path = os.path.join(current, name)
      try:
        stat = os.stat(path, follow_symlinks=False)
        if not os.path.isfile(path) or os.path.islink(path):
          continue
        out.append({"path": path, "size": stat.st_size, "mtimeMs": stat.st_mtime * 1000,
                    "birthtimeMs": getattr(stat, "st_birthtime", stat.st_ctime) * 1000})
        if len(out) >= limit:
          print(json.dumps(out))
          raise SystemExit(0)
      except OSError:
        pass
print(json.dumps(out))
`;

const REMOTE_STAT = `
import json, os, sys
path = os.path.expanduser(json.load(sys.stdin)["path"])
try:
  stat = os.stat(path, follow_symlinks=False)
  if not os.path.isfile(path) or os.path.islink(path):
    print("null")
  else:
    print(json.dumps({"path": path, "size": stat.st_size, "mtimeMs": stat.st_mtime * 1000,
                      "birthtimeMs": getattr(stat, "st_birthtime", stat.st_ctime) * 1000}))
except OSError:
  print("null")
`;

const REMOTE_SQLITE_QUERY = `
import json, os, pathlib, sqlite3, sys
request = json.load(sys.stdin)
path = os.path.expanduser(request["path"])
uri = pathlib.Path(path).resolve().as_uri()
try:
  db = sqlite3.connect(uri + "?mode=ro", uri=True, timeout=2)
  db.execute("SELECT 1 FROM sqlite_master LIMIT 1")
except sqlite3.OperationalError as error:
  if "unable to open" not in str(error): raise
  db = sqlite3.connect(uri + "?immutable=1", uri=True, timeout=2)
db.row_factory = sqlite3.Row
try:
  print(json.dumps([dict(row) for row in db.execute(request["sql"]).fetchall()]))
finally:
  db.close()
`;

async function remotePythonJson<T>(
  host: SshExecHost,
  source: string,
  input: Record<string, unknown>,
): Promise<T> {
  const python = await hostBinary(host, "python3");
  if (!python)
    throw new ValidationError(
      `python3 is required on SSH host ${host.alias} for host filesystem and SQLite inspection`,
    );
  const result = await hostExec(host, [python, "-c", source], {
    input: JSON.stringify(input),
    login: false,
    timeoutMs: 60_000,
  });
  if (result.code !== 0)
    throw new SshError(result.stderr.trim() || `Host helper failed on ${host.alias}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new SshError(`Host helper on ${host.alias} returned invalid JSON`);
  }
}

export const LIST_FILES_LIMIT = 20_000;

export async function listHostFiles(
  host: ExecHost,
  path: string,
  maxFiles = LIST_FILES_LIMIT,
): Promise<HostFileInfo[]> {
  const target = await expandHostPath(host, path);
  if (host.kind === "ssh") {
    return remotePythonJson<HostFileInfo[]>(host, REMOTE_LIST_FILES, {
      path: target,
      limit: maxFiles,
    });
  }
  const files: HostFileInfo[] = [];
  const visit = (directory: string): void => {
    if (files.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, {
        withFileTypes: true,
        encoding: "utf8",
      });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles || entry.isSymbolicLink()) continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) {
        try {
          const stat = statSync(full);
          files.push({
            path: full,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            birthtimeMs: stat.birthtimeMs || stat.ctimeMs,
          });
        } catch {
          // Agents rotate transcripts mid-scan; a file deleted after readdir is skipped,
          // not fatal (same as the remote list helper).
        }
      }
    }
  };
  visit(target);
  return files;
}

export async function statHostFile(host: ExecHost, path: string): Promise<HostFileInfo | null> {
  const target = await expandHostPath(host, path);
  if (host.kind === "ssh")
    return remotePythonJson<HostFileInfo | null>(host, REMOTE_STAT, {
      path: target,
    });
  try {
    const stat = statSync(target);
    if (!stat.isFile()) return null;
    return {
      path: target,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      birthtimeMs: stat.birthtimeMs || stat.ctimeMs,
    };
  } catch {
    return null;
  }
}

export async function hostProcessAlive(host: ExecHost, pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (host.kind === "local") {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  return (await hostExec(host, ["kill", "-0", String(pid)], { login: false })).code === 0;
}

export async function hostClaudeStarter(
  host: ExecHost,
  pid: number,
  startedAt: string,
): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (host.kind === "local") return localClaudeStarter(pid, startedAt);
  const result = await hostExec(
    host,
    ["sh", "-c", REMOTE_CLAUDE_STARTER, "orc", String(pid), startedAt],
    { login: false, timeoutMs: 10_000 },
  );
  if (result.code !== 0) throw new Error("Cannot read the Claude starter on the remote host");
  return starterFromRemote(result.stdout);
}

export async function hostSqliteQuery<T extends object>(
  host: ExecHost,
  path: string,
  sql: string,
): Promise<T[]> {
  const target = await expandHostPath(host, path);
  if (host.kind === "ssh") {
    return remotePythonJson<T[]>(host, REMOTE_SQLITE_QUERY, {
      path: target,
      sql,
    });
  }
  const query = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return db.query<T, []>(sql).all();
    } finally {
      db.close();
    }
  };
  return retryTransientSqlite(() => {
    try {
      return query(target);
    } catch (error) {
      if ((error as { code?: string }).code !== "SQLITE_CANTOPEN" || !existsSync(target))
        throw error;
      return query(`file:${encodeURI(target).replace(/[?#]/g, encodeURIComponent)}?immutable=1`);
    }
  });
}

const TRANSIENT_SQLITE = /^SQLITE_(BUSY|LOCKED|IOERR)/;

export async function retryTransientSqlite<T>(
  read: () => T,
  attempts = 3,
  delayMs = 50,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return read();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (attempt >= attempts || typeof code !== "string" || !TRANSIENT_SQLITE.test(code))
        throw error;
      await Bun.sleep(delayMs * attempt);
    }
  }
}

export function hostRuntime(host: ExecHost = resolveExecHost()): HostRuntime {
  return {
    host,
    exec: (argv, opts) => hostExec(host, argv, opts),
    spawn: (argv, opts) => hostSpawn(host, argv, opts),
    home: () => hostHome(host),
    binary: (name) => hostBinary(host, name),
    isDirectory: (path) => hostIsDirectory(host, path),
    isFile: (path) => hostIsFile(host, path),
    stat: (path) => statHostFile(host, path),
    readFile: (path, maxBytes) => readHostFile(host, path, maxBytes),
    listFiles: (path, maxFiles) => listHostFiles(host, path, maxFiles),
    processAlive: (pid) => hostProcessAlive(host, pid),
    claudeStarter: (pid, startedAt) => hostClaudeStarter(host, pid, startedAt),
    sqliteQuery: <T extends object>(path: string, sql: string) =>
      hostSqliteQuery<T>(host, path, sql),
  };
}

export async function hostMakeDirectory(host: ExecHost, path: string): Promise<void> {
  if (host.kind === "local") {
    mkdirSync(path, { recursive: true });
    return;
  }
  const result = await hostExec(host, ["mkdir", "-p", "--", path], {
    login: false,
  });
  if (result.code !== 0) throw new ValidationError(result.stderr.trim() || `mkdir ${path} failed`);
}

/** Creates one new folder named `name` inside the existing folder `parent`; returns its path. */
export async function createHostFolder(
  host: ExecHost,
  parent: string,
  name: string,
): Promise<string> {
  const folder = name.trim();
  if (!folder || folder === "." || folder === ".." || /[/\\\0]/.test(folder))
    throw new ValidationError("Folder name cannot be empty or contain slashes");
  const base = await expandHostPath(host, parent);
  if (!isAbsolute(base)) throw new ValidationError("Choose an absolute folder path");
  if (host.kind === "local") {
    const path = join(base, folder);
    try {
      mkdirSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new ConflictError(`Folder already exists: ${path}`);
      throw new ValidationError(`Could not create ${path}: ${(error as Error).message}`);
    }
    return path;
  }
  const path = posix.join(base, folder);
  const result = await hostExec(host, ["mkdir", "--", path], { login: false });
  if (result.code !== 0) {
    const message = result.stderr.trim() || `mkdir ${path} failed`;
    if (/exists/i.test(message)) throw new ConflictError(`Folder already exists: ${path}`);
    throw new ValidationError(message);
  }
  return path;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: string[];
  total: number;
}

export async function listHostDirectories(
  host: ExecHost,
  path: string,
  { offset = 0, filter = "" }: { offset?: number; filter?: string } = {},
): Promise<DirectoryListing> {
  let canonical: string;
  let directories: string[];
  if (host.kind === "local") {
    const target = await expandHostPath(host, path || "~");
    if (!isAbsolute(target)) throw new ValidationError("Choose an absolute folder path");
    canonical = target;
    try {
      directories = (await readdir(target, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name);
    } catch {
      throw new ValidationError(`Not a readable folder: ${target}`);
    }
  } else {
    const target = path || "~";
    const home = target === "~" || target.startsWith("~/");
    if (!home && !posix.isAbsolute(target))
      throw new ValidationError("Choose an absolute folder path");
    // Resolve home in the listing command so a cold browse does not need a separate SSH probe.
    const script = [
      home ? 'dir="$HOME/$1"' : 'dir="$1"',
      'cd -P -- "$dir" 2>/dev/null || exit 3',
      'printf "%s\\0" "$PWD"',
      `for f in */; do f=\${f%/}; if [ -d "$f" ] && [ ! -L "$f" ]; then printf "%s\\0" "$f"; fi; done`,
    ].join("; ");
    const result = await hostExec(
      host,
      ["/bin/sh", "-c", script, "sh", home ? target.slice(2) : target],
      { login: false },
    );
    if (result.code !== 0) throw new ValidationError(`Not a readable folder: ${target}`);
    const [first, ...rest] = result.stdout.split("\0");
    if (!first || !posix.isAbsolute(first))
      throw new ValidationError(`Not a readable folder: ${target}`);
    canonical = first;
    directories = rest.filter(Boolean);
  }
  const needle = filter.toLowerCase();
  if (needle) directories = directories.filter((name) => name.toLowerCase().includes(needle));
  directories.sort((a, b) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0));
  const parent = host.kind === "local" ? dirname(canonical) : posix.dirname(canonical);
  return {
    path: canonical,
    parent: parent === canonical ? null : parent,
    directories: directories.slice(offset, offset + 1000),
    total: directories.length,
  };
}

export async function listHostEntries(
  host: ExecHost,
  path: string,
): Promise<{ name: string; directory: boolean }[]> {
  let entries: { name: string; directory: boolean }[];
  if (host.kind === "local") {
    try {
      entries = readdirSync(path, { withFileTypes: true }).map((entry) => {
        let directory = entry.isDirectory();
        if (entry.isSymbolicLink())
          try {
            directory = statSync(join(path, entry.name)).isDirectory();
          } catch {}
        return { name: entry.name, directory };
      });
    } catch {
      throw new ValidationError(`Not a readable folder: ${path}`);
    }
  } else {
    const result = await hostExec(
      host,
      [
        "/bin/sh",
        "-c",
        'cd -P -- "$1" 2>/dev/null || exit 3; for f in * .[!.]* ..?*; do if [ -d "$f" ]; then printf "d%s\\n" "$f"; elif [ -e "$f" ]; then printf "f%s\\n" "$f"; fi; done',
        "sh",
        path,
      ],
      { login: false },
    );
    if (result.code === 255)
      throw new SshError(
        describeSshFailure(host.alias, result.stderr),
        isSshTransportFailure(result.stderr),
      );
    if (result.code !== 0) throw new ValidationError(`Not a readable folder: ${path}`);
    entries = result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => ({ name: line.slice(1), directory: line.startsWith("d") }));
  }
  return entries
    .filter((entry) => entry.name !== ".git")
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 5000);
}

function expandSshPath(path: string): string {
  if (path === "~") return userHome();
  if (path.startsWith("~/")) return join(userHome(), path.slice(2));
  return isAbsolute(path) ? path : join(userHome(), ".ssh", path);
}

function includedFiles(pattern: string): string[] {
  const full = expandSshPath(pattern);
  const dir = dirname(full);
  const name = basename(full);
  if (!/[*?[]/.test(name)) return existsSync(full) ? [full] : [];
  try {
    const glob = new Bun.Glob(name);
    return readdirSync(dir)
      .filter((entry) => glob.match(entry))
      .sort()
      .map((entry) => join(dir, entry));
  } catch {
    return [];
  }
}

function unquote(token: string): string {
  return token.length > 1 && token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1)
    : token;
}

export function parseSshConfigHosts(
  text: string,
  include: (pattern: string) => string[] = () => [],
): string[] {
  const hosts: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const key = match[1].toLowerCase();
    const tokens = match[2].split(/\s+/).map(unquote);
    if (key === "include") {
      for (const pattern of tokens) hosts.push(...include(pattern));
      continue;
    }
    if (key !== "host") continue;
    for (const token of tokens) {
      if (/[*?!]/.test(token) || !ALIAS_PATTERN.test(token)) continue;
      hosts.push(token);
    }
  }
  return [...new Set(hosts)];
}

export function listSshConfigHosts(path = join(userHome(), ".ssh", "config")): string[] {
  const seen = new Set<string>();
  const read = (file: string, depth: number): string[] => {
    if (depth > 8 || seen.has(file)) return [];
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    return parseSshConfigHosts(text, (pattern) =>
      includedFiles(pattern).flatMap((included) => read(included, depth + 1)),
    );
  };
  return [...new Set(read(path, 0))];
}
