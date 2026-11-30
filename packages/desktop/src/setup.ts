import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

export function installCli(opts: {
  bin: string;
  version: string;
  home?: string;
  platform?: NodeJS.Platform;
}): { cli: string; binDir: string } {
  const home = opts.home ?? homedir();
  const win = (opts.platform ?? process.platform) === "win32";
  const binDir = join(home, ".orc", "bin");
  const cli = join(binDir, win ? "orc.exe" : "orc");
  const stamp = `${cli}.version`;

  const installed =
    existsSync(cli) && existsSync(stamp) && readFileSync(stamp, "utf-8") === opts.version;
  if (!installed) {
    mkdirSync(binDir, { recursive: true });
    const staging = `${cli}.tmp`;
    copyFileSync(opts.bin, staging);
    if (!win) chmodSync(staging, 0o755);
    renameSync(staging, cli);
    writeFileSync(stamp, opts.version);
  }
  return { cli, binDir };
}

const BLOCK_START = "# >>> orc >>>";
const BLOCK_END = "# <<< orc <<<";
const PATH_BLOCK = `${BLOCK_START}\nexport PATH="$HOME/.orc/bin:$PATH"\n${BLOCK_END}\n`;

export function loginShell(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.SHELL ?? "";
  let name = basename(fromEnv);
  if (!name) {
    try {
      name = basename(userInfo().shell ?? "");
    } catch {
      name = "";
    }
  }
  if (name === "zsh" || name === "bash" || name === "fish") return name;
  return process.platform === "darwin" ? "zsh" : "bash";
}

const PATH_MARK = "__ORC_PATH__";

export function mergePaths(first: string, second: string, separator = delimiter): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...first.split(separator), ...second.split(separator)]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged.join(separator);
}

export type ShellRunner = (shell: string, args: string[], timeoutMs: number) => Promise<string>;

const runShell: ShellRunner = (shell, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    // SIGKILL: an interactive login shell can ignore SIGTERM and hold the daemon launch.
    const child = execFile(
      shell,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, encoding: "utf-8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end();
  });

function shellExecutable(env: NodeJS.ProcessEnv): string {
  if (env.SHELL && isAbsolute(env.SHELL)) return env.SHELL;
  try {
    const shell = userInfo().shell;
    if (shell && isAbsolute(shell)) return shell;
  } catch {}
  return loginShell(env);
}

/**
 * The PATH a login shell would see. GUI apps launched by launchd after a macOS
 * reboot only get the bare system PATH, so tools installed via Homebrew, bun or
 * npm are missing. Returns null on Windows or when the shell fails or times out.
 */
export async function resolveLoginShellPath(
  opts: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    run?: ShellRunner;
    timeoutMs?: number;
  } = {},
): Promise<string | null> {
  if ((opts.platform ?? process.platform) === "win32") return null;
  try {
    const stdout = await (opts.run ?? runShell)(
      shellExecutable(opts.env ?? process.env),
      ["-ilc", `printf '${PATH_MARK}%s${PATH_MARK}' "$PATH"`],
      opts.timeoutMs ?? 5000,
    );
    return new RegExp(`${PATH_MARK}(.*)${PATH_MARK}`, "s").exec(stdout)?.[1] || null;
  } catch {
    return null;
  }
}

let cachedLoginPath: Promise<string | null> | undefined;

export function loginShellPath(): Promise<string | null> {
  cachedLoginPath ??= resolveLoginShellPath();
  return cachedLoginPath;
}

/**
 * The daemon's PATH: login-shell entries first, then the current ones. Undefined
 * when the login PATH is unavailable, so the spawn keeps the inherited PATH as is.
 */
export async function daemonPath(
  current: string | undefined = process.env.PATH,
  login: Promise<string | null> = loginShellPath(),
): Promise<string | undefined> {
  const resolved = await login;
  return resolved ? mergePaths(resolved, current ?? "") : undefined;
}

export function ensureOnPath(opts: {
  home?: string;
  platform?: NodeJS.Platform;
  shell?: string;
}): string[] {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return [];
  const shell = opts.shell ?? loginShell();

  if (shell === "fish") {
    const file = join(home, ".config", "fish", "conf.d", "orc.fish");
    if (existsSync(file)) return [];
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'fish_add_path -g "$HOME/.orc/bin"\n');
    return [file];
  }

  const names =
    shell === "zsh"
      ? [".zshenv"]
      : platform === "darwin"
        ? [".bash_profile", ".bashrc"]
        : [".bashrc", ".profile"];
  const changed: string[] = [];
  for (const [index, name] of names.entries()) {
    const file = join(home, name);
    const present = existsSync(file);
    if (index > 0 && !present) continue;
    const current = present ? readFileSync(file, "utf-8") : "";
    if (current.includes(BLOCK_START)) continue;
    writeFileSync(
      file,
      `${current}${current && !current.endsWith("\n") ? "\n" : ""}\n${PATH_BLOCK}`,
    );
    changed.push(file);
  }
  return changed;
}

export function ensureOnWindowsUserPath(binDir: string): boolean {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$dir = '${binDir.replaceAll("'", "''")}'`,
    "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    "$path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "if (($path -split ';') -contains $dir) { exit 3 }",
    "$kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }",
    "$updated = if ($path) { $path.TrimEnd(';') + ';' + $dir } else { $dir }",
    "$key.SetValue('Path', $updated, $kind)",
    "$key.Close()",
    // .NET's user-environment setter waits for each broadcast recipient, which can
    // stall desktop startup on a busy desktop. Persist first, then notify with
    // a short per-window deadline; unresponsive windows must not block setup.
    `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OrcEnvironmentNotification {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message,
    UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
}
'@`,
    "$result = [UIntPtr]::Zero",
    "[void][OrcEnvironmentNotification]::SendMessageTimeoutW([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 0x22, 100, [ref]$result)",
  ].join("\n");
  const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 15000,
  });
  return result.status === 0;
}

export function setLinuxAutostart(opts: { enabled: boolean; exec: string; home?: string }): void {
  const file = join(opts.home ?? homedir(), ".config", "autostart", "orc.desktop");
  if (!opts.enabled) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `[Desktop Entry]\nType=Application\nName=orc\nExec="${opts.exec}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
  );
}
