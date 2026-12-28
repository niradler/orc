import { statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type OrcConfig } from "@orcai/core/config";
import { ConflictError, ForbiddenError, ValidationError } from "@orcai/core/errors";
import {
  type ExecHost,
  ensureSshMaster,
  envScript,
  execHostFor,
  forwardedEnv,
  hostExec,
  hostIsDirectory,
  hostMakeDirectory,
  LOCAL_HOST,
  probeHost,
  remoteCommand,
  remoteTempPath,
  resolveExecHost,
  sshArgv,
  writeHostFile,
} from "@orcai/core/exec-host";
import { orcHome, userHome } from "@orcai/core/home";
import { ulid } from "@orcai/core/ids";
import { resolvePackageAgentBinary } from "@orcai/core/package-launch";
import { excludeOrcWorktrees, gitRunner, type SessionDirDeps } from "@orcai/core/session-dir";
import { forgetPreview, recordPreview } from "../workspaces/service.js";
import type { Launch, LaunchDeps } from "./launch.js";
import { TerminalManager } from "./manager.js";
import { folderPickerLaunch, pickFolder } from "./pick-folder.js";
import { buildPtyEnv } from "./pty-env.js";
import { MIN_BUN_VERSION, spawnPty } from "./spawn.js";

export interface Availability {
  ready: boolean;
  reason: string | null;
}

let manager: TerminalManager | null = null;

export function terminalsAvailability(
  config: OrcConfig,
  bunVersion: string = Bun.version,
): Availability {
  if (!config.terminals.enabled) {
    return {
      ready: false,
      reason:
        "Terminals are disabled. Set terminals.enabled to true in config, or ORC_TERMINALS_ENABLED=1.",
    };
  }
  if (!Bun.semver.satisfies(bunVersion, `>=${MIN_BUN_VERSION}`)) {
    return {
      ready: false,
      reason: `Terminals need Bun ${MIN_BUN_VERSION} or newer (running ${bunVersion}).`,
    };
  }
  return { ready: true, reason: null };
}

export function requireTerminals(config: OrcConfig): void {
  const { ready, reason } = terminalsAvailability(config);
  if (!ready) throw new ForbiddenError(reason ?? "Terminals unavailable", "TERMINALS_UNAVAILABLE");
}

export async function launchDeps(
  config: OrcConfig,
  host: ExecHost = resolveExecHost(config),
): Promise<LaunchDeps> {
  if (host.kind === "ssh") {
    const probe = await probeHost(host);
    return {
      platform: "linux",
      env: { SHELL: probe.shell },
      which: (command) => probe.binaries[command] ?? null,
      isDirectory: (path) => hostIsDirectory(host, path),
      home: probe.home,
    };
  }
  return {
    platform: process.platform,
    env: process.env,
    // Pass PATH explicitly: on Linux Bun.which can use the PATH from process start, ignoring
    // later changes to process.env.PATH.
    which: (command) => resolvePackageAgentBinary(command),
    isDirectory: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    home: userHome(),
    shell: config.terminals.shell,
  };
}

export function sessionDirDeps(deps: LaunchDeps, host: ExecHost = LOCAL_HOST): SessionDirDeps {
  return {
    isDirectory: deps.isDirectory,
    home: deps.home,
    runGit: gitRunner(host),
    makeDirectory: (path) => hostMakeDirectory(host, path),
    excludeWorktrees: (root) => excludeOrcWorktrees(host, root),
    newId: ulid,
  };
}

async function openCodeTerminal(host: ExecHost, launch: Launch): Promise<Launch> {
  if (!launch.openCode) return launch;
  const { argv, ...overrides } = launch.openCode;
  const binary = argv[0];
  if (!binary) throw new ValidationError("OpenCode executable is missing");
  const version = await hostExec(host, [binary, "--version"], { timeoutMs: 5000 });
  if (version.code !== 0 || !/^(?:opencode\s+)?v?2\./i.test(version.stdout.trim())) return launch;

  // OpenCode 2's shared server ignores per-process config, and its TUI rejects --model and --agent.
  const raw =
    launch.env?.OPENCODE_CONFIG_CONTENT ??
    (host.kind === "local" ? process.env.OPENCODE_CONFIG_CONTENT : undefined);
  let base: unknown;
  try {
    base = raw?.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new ValidationError("OPENCODE_CONFIG_CONTENT must be a JSON object");
  }
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    throw new ValidationError("OPENCODE_CONFIG_CONTENT must be a JSON object");
  }
  return {
    ...launch,
    argv: [...argv, "--standalone"],
    env: { ...launch.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, ...overrides }) },
  };
}

export async function launchOnHost(host: ExecHost, input: Launch): Promise<Launch> {
  const launch = await openCodeTerminal(host, input);
  if (host.kind === "local") return { ...launch, host: null };
  await ensureSshMaster(host);
  const envFile = remoteTempPath(".env");
  await writeHostFile(
    host,
    envFile,
    envScript(
      forwardedEnv(
        host,
        buildPtyEnv({ ...process.env, ...launch.env }),
        Object.keys(launch.env ?? {}),
      ),
    ),
  );
  return {
    ...launch,
    host: host.alias,
    spawnArgv: sshArgv(host, remoteCommand(launch.argv, { cwd: launch.cwd, envFile }), {
      tty: true,
    }),
  };
}

export function terminalHost(id: string): {
  host: ExecHost;
  cwd: string | null;
} {
  const info = getTerminalManager().get(id);
  return { host: execHostFor(info.host), cwd: info.cwd };
}

let picking = false;

// One native dialog at a time: a second click while one is open would stack hidden dialogs.
export async function pickFolderOnce(
  initial: string | undefined,
  host: ExecHost = resolveExecHost(),
): Promise<string | null> {
  if (host.kind === "ssh")
    throw new ValidationError(
      "An SSH host is selected, so folders live on that host. Browse its folders instead of the native dialog.",
    );
  if (picking) throw new ConflictError("A folder dialog is already open");
  picking = true;
  try {
    return await pickFolder(
      folderPickerLaunch({
        platform: process.platform,
        which: (command) => Bun.which(command, { PATH: process.env.PATH ?? "" }),
        initial,
      }),
    );
  } finally {
    picking = false;
  }
}

export function getTerminalManager(): TerminalManager {
  if (!manager) {
    const { terminals } = loadConfig();
    manager = new TerminalManager({
      spawn: spawnPty,
      env: process.env,
      max: terminals.max,
      scrollbackBytes: terminals.scrollback_bytes,
      answerDeviceAttributes: process.platform !== "win32",
      onPreviewUrl: recordPreview,
      onTerminalClosed: forgetPreview,
      statePath: join(orcHome(), "terminals.json"),
    });
  }
  return manager;
}

export function setTerminalManager(next: TerminalManager | null): void {
  manager = next;
}

export function shutdownTerminals(): void {
  manager?.shutdown();
  manager = null;
}
