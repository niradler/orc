import { createRequire } from "node:module";

/**
 * On Windows a console program started from a process without a console gets its
 * own console window, so a headless gate flashes shells, git, daemons or browsers
 * and steals focus from whoever is using the machine. Force `windowsHide` for
 * spawned children in test and gate processes only; product runtime is untouched.
 */
type Options = Record<string, unknown> | undefined;

function isOptions(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function withHiddenWindow(options: Options): Options {
  if (!options || typeof options !== "object") return { windowsHide: true };
  return "windowsHide" in options ? options : { ...options, windowsHide: true };
}

function patchArgs(args: unknown[]): unknown[] {
  const next = [...args];
  const optionsAt = next.findIndex((value) => isOptions(value));
  if (optionsAt !== -1) {
    next[optionsAt] = withHiddenWindow(next[optionsAt] as Options);
    return next;
  }
  // No options object: insert one before a trailing callback, or append it.
  const last = next.length - 1;
  if (last >= 0 && typeof next[last] === "function") next.splice(last, 0, { windowsHide: true });
  else next.push({ windowsHide: true });
  return next;
}

export function hideConsoleWindows(): void {
  if (process.platform !== "win32") return;
  const marker = Bun as typeof Bun & { __orcWindowsHidden?: boolean };
  if (marker.__orcWindowsHidden) return;
  marker.__orcWindowsHidden = true;

  const bunSpawn = Bun.spawn.bind(Bun);
  Bun.spawn = ((...args: unknown[]) =>
    bunSpawn(...(patchArgs(args) as Parameters<typeof Bun.spawn>))) as typeof Bun.spawn;

  const bunSpawnSync = Bun.spawnSync.bind(Bun);
  Bun.spawnSync = ((...args: unknown[]) =>
    bunSpawnSync(...(patchArgs(args) as Parameters<typeof Bun.spawnSync>))) as typeof Bun.spawnSync;

  // `createRequire` reaches the object Bun hands to `import` of the same module,
  // so the patch also applies to files that import these functions afterwards.
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process") as typeof import("node:child_process");

  for (const name of [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
  ] as const) {
    const original = childProcess[name].bind(childProcess) as (...args: unknown[]) => unknown;
    (childProcess as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
      original(...patchArgs(args));
  }

  const fork = childProcess.fork.bind(childProcess) as (...args: unknown[]) => unknown;
  (childProcess as unknown as Record<string, unknown>).fork = (...args: unknown[]) =>
    fork(...patchArgs(args));
}
