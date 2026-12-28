import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "./release-lib.js";

const ROOT = resolve(import.meta.dir, "..");
const PLAN = join(ROOT, "scripts/release-plan.json");

type Manifest = { version: string; [key: string]: unknown };
function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
function writeJson(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
export function manifests(): string[] {
  return [
    join(ROOT, "package.json"),
    ...readdirSync(join(ROOT, "packages"))
      .map((name) => join(ROOT, "packages", name, "package.json"))
      .filter(existsSync),
  ];
}

/** Set every workspace manifest, the release plan and the lockfile to one version. */
export function bumpWorkspace(version: string, target: string): void {
  for (const file of manifests()) writeJson(file, { ...readJson<Manifest>(file), version });
  writeJson(PLAN, { version, target });
  run("bun", ["install", "--lockfile-only"], { cwd: ROOT });
}

if (import.meta.main) {
  const version = process.argv[2];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    console.error("usage: bun scripts/bump-version.ts <version> [target]");
    process.exit(1);
  }
  const target = process.argv[3] ?? readJson<{ target: string }>(PLAN).target;
  bumpWorkspace(version, target);
  console.log(`Workspace bumped to ${version} (${target}); review and commit the result.`);
}
