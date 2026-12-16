import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { userHome } from "@orcai/core/home";

const MARK = "__ORC_PATH__";
const MAX_OUTPUT = 128 * 1024;

export function mergePaths(login: string, current: string): string {
  return [
    ...new Set([...login.split(delimiter), ...current.split(delimiter)].filter(Boolean)),
  ].join(delimiter);
}

function shellPath(value: string): string {
  return value
    .split(delimiter)
    .filter((part) => isAbsolute(part) && !/[\r\n\0]/.test(part))
    .join(delimiter);
}

function cachedPath(file: string, shell: string): string {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.shell === shell && saved.home === userHome() && typeof saved.path === "string")
      return shellPath(saved.path);
  } catch {
    // A missing or unreadable cache is a cold start.
  }
  return "";
}

function savePath(file: string, shell: string, path: string): void {
  const staging = `${file}.${crypto.randomUUID()}`;
  try {
    writeFileSync(staging, JSON.stringify({ shell, home: userHome(), path }), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(staging, file);
  } catch {
    try {
      unlinkSync(staging);
    } catch {}
  }
}

export function discoverAgentPath(directory: string, timeoutMs = 120_000) {
  if (process.platform === "win32") return;
  const shell = [
    process.env.SHELL,
    userInfo().shell,
    process.platform === "darwin" ? "/bin/zsh" : "/bin/bash",
    "/bin/sh",
  ].find(
    (candidate): candidate is string =>
      !!candidate && isAbsolute(candidate) && existsSync(candidate),
  );
  if (!shell) return;

  const file = join(directory, "login-path.json");
  const inherited = process.env.PATH ?? "";
  const fallback = [
    join(userHome(), ".local/bin"),
    join(userHome(), ".bun/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].join(delimiter);
  const initial = mergePaths(inherited, fallback);
  process.env.PATH = mergePaths(cachedPath(file, shell), initial);

  // A synchronous shell can block well beyond its timeout when descendants
  // inherit the output pipe. Own the process group and close our end on abort.
  let child: ChildProcessByStdio<null, Readable, null>;
  try {
    child = spawn(shell, ["-ilc", `printf '${MARK}%s${MARK}' "$PATH"`], {
      detached: true,
      env: { ...process.env, PATH: inherited },
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return;
  }
  let stopped = false;
  let output = "";
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    child.stdout.destroy();
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  };
  const timer = setTimeout(cancel, timeoutMs);
  timer.unref();
  const ready = new Promise<void>((resolve) => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_OUTPUT) cancel();
    });
    child.stdout.once("error", cancel);
    child.once("error", () => {
      clearTimeout(timer);
      stopped = true;
      resolve();
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!stopped && code === 0) {
        const parts = output.split(MARK);
        const path = parts.length >= 3 ? shellPath(parts.at(-2) ?? "") : "";
        if (path) {
          process.env.PATH = mergePaths(path, initial);
          savePath(file, shell, path);
        }
      }
      stopped = true;
      resolve();
    });
  });
  return {
    ready,
    stop: () => {
      cancel();
      return ready;
    },
  };
}
