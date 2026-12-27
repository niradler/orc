import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  assertUpdatePayload,
  parseUpdateInfo,
  updateInfoFileName,
} from "../packages/desktop/src/update-metadata.js";
import { gateEnv } from "./gate-env.js";

export const TARGETS = [
  { id: "windows-x64", os: "win", arch: "x64", runner: "windows-latest", extension: "exe" },
  { id: "mac-arm64", os: "mac", arch: "arm64", runner: "macos-latest", extension: "dmg" },
  { id: "linux-x64", os: "linux", arch: "x64", runner: "ubuntu-latest", extension: "AppImage" },
  {
    id: "linux-arm64",
    os: "linux",
    arch: "arm64",
    runner: "ubuntu-24.04-arm",
    extension: "AppImage",
  },
] as const;

export const BINARIES = [
  "orc-linux-x64",
  "orc-linux-arm64",
  "orc-mac-arm64",
  "orc-mac-x64",
  "orc-windows-x64.exe",
];

export function bumpPatch(version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected stable semver: ${version}`);
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${(patch ?? 0) + 1}`;
}

export function nextReleaseVersion(current: string, requested?: string): string {
  bumpPatch(current);
  const version = requested ?? bumpPatch(current);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected stable semver: ${version}`);
  const left = version.split(".").map(Number);
  const right = current.split(".").map(Number);
  const comparison = left.findIndex((part, index) => part !== right[index]);
  if (comparison === -1 || (left[comparison] ?? 0) < (right[comparison] ?? 0))
    throw new Error(`Release version ${version} must be newer than ${current}`);
  return version;
}

export function hostTarget(): string {
  const platform =
    process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux";
  return `${platform}-${process.arch}`;
}

export function installerName(version: string, target: string): string {
  const entry = TARGETS.find((item) => item.id === target);
  if (!entry) throw new Error(`Unsupported desktop target: ${target}`);
  bumpPatch(version);
  const artifactArch = entry.id === "linux-x64" ? "x86_64" : entry.arch;
  return `orc-${version}-${entry.os}-${artifactArch}.${entry.extension}`;
}

export function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function collectDesktopUpdateAssets(input: {
  version: string;
  directories: readonly { id: string; directory: string }[];
  included: ReadonlySet<string>;
  read: (path: string) => string;
  exists: (path: string) => boolean;
}): string[] {
  const added: string[] = [];
  const names = new Set(input.included);
  for (const entry of input.directories) {
    const metadataName = updateInfoFileName(entry.id, input.version);
    const metadataPath = join(entry.directory, metadataName);
    if (!input.exists(metadataPath))
      throw new Error(`Missing update metadata ${metadataName} for ${entry.id}`);
    const info = parseUpdateInfo(input.read(metadataPath));
    if (info.version !== input.version)
      throw new Error(
        `Update metadata ${metadataName} is ${info.version}, expected ${input.version}`,
      );
    assertUpdatePayload(entry.id, info);
    remember(names, added, metadataName, metadataPath);
    for (const file of info.files) {
      const payload = join(entry.directory, file.url);
      if (!input.exists(payload))
        throw new Error(`Update metadata references missing file ${file.url}`);
      remember(names, added, file.url, payload);
      // AppImage embeds its blockmap; blockMapSize does not imply a sidecar file.
      if (file.blockMapSize == null || file.url.endsWith(".AppImage")) continue;
      const blockmap = `${file.url}.blockmap`;
      const blockPath = join(entry.directory, blockmap);
      if (!input.exists(blockPath)) throw new Error(`Missing update blockmap ${blockmap}`);
      remember(names, added, blockmap, blockPath);
    }
  }
  return added.sort((left, right) => basename(left).localeCompare(basename(right)));
}

function remember(names: Set<string>, added: string[], name: string, path: string): void {
  if (names.has(name)) return;
  names.add(name);
  added.push(path);
}

export function desktopMatrix(
  version: string,
  target: string,
  expectedVersion: string,
): { include: (typeof TARGETS)[number][] } {
  bumpPatch(version);
  if (version !== expectedVersion || !TARGETS.some((entry) => entry.id === target))
    throw new Error("Invalid release build plan");
  return { include: TARGETS.filter((entry) => entry.id !== target) };
}

export async function completeStep(
  completed: string[],
  name: string,
  action: () => void | Promise<void>,
  save: () => void,
): Promise<void> {
  if (completed.includes(name)) return;
  await action();
  completed.push(name);
  save();
}

export function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    capture?: boolean;
    timeout?: number;
    quiet?: boolean;
    env?: Record<string, string>;
  } = {},
): string {
  let executable = command;
  let parameters = args;
  if (command === "npm" && process.platform === "win32") {
    const npm = Bun.which("npm");
    if (!npm) throw new Error("npm is missing from PATH");
    const directory = dirname(realpathSync(npm));
    const cli = [
      join(directory, "node_modules/npm/bin/npm-cli.js"),
      join(directory, "../node_modules/npm/bin/npm-cli.js"),
      join(directory, "npm-cli.js"),
    ].find(existsSync);
    if (!cli)
      throw new Error(
        "Cannot locate npm-cli.js beside npm; install a standard Node/npm distribution",
      );
    executable = "node";
    parameters = [cli, ...args];
  }
  if (!options.quiet) console.log(`$ ${command} ${args.join(" ")}`);
  const result = spawnSync(executable, parameters, {
    cwd: options.cwd,
    timeout: options.timeout ?? 30 * 60_000,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
    windowsHide: true,
    // Strip inherited ORC runtime overrides (ORC_HOME, ORC_API_SECRET, ...) from the base so
    // gates and builds cannot be redirected by the launching shell; explicit options.env wins.
    env: { ...gateEnv(process.env), ...options.env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args[0] ?? ""} failed (${result.status}): ${options.capture ? result.stderr.trim() : "see output above"}`,
    );
  }
  return options.capture ? result.stdout.trim() : "";
}
