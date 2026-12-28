import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runEntrypoint(setup: (legacy: string, data: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "orc-entrypoint-"));
  roots.push(root);
  const home = join(root, "home");
  const legacy = join(home, ".orc");
  const data = join(root, "data");
  const bin = join(root, "bin");
  mkdirSync(legacy, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "tini"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
  const script = readFileSync(resolve(import.meta.dir, "..", "docker-entrypoint.sh"), "utf8")
    .split("\n")
    .filter((line) => line !== "adopt_legacy /home/bun/.orc")
    .join("\n");
  writeFileSync(join(root, "entrypoint.sh"), script, { mode: 0o755 });
  setup(legacy, data);
  const result = spawnSync("sh", [join(root, "entrypoint.sh"), "true"], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ORC_HOME: data },
    encoding: "utf8",
  });
  return { ...result, legacy, data };
}

test("adopts legacy user flows, agents and packages into ORC_HOME", () => {
  const folders = [
    "flows",
    "agents",
    "packages",
    "skill-imports",
    "skill-local-imports",
    "agent-setups",
    "package-commands",
  ];
  const run = runEntrypoint((legacy) => {
    for (const folder of folders) {
      mkdirSync(join(legacy, folder, "x"), { recursive: true });
      writeFileSync(join(legacy, folder, "x", "file"), folder);
    }
  });
  expect(run.status).toBe(0);
  for (const folder of folders) {
    expect(readFileSync(join(run.data, folder, "x", "file"), "utf8")).toBe(folder);
    expect(existsSync(join(run.legacy, folder))).toBe(false);
  }
});

test("never overwrites a folder that already exists under ORC_HOME", () => {
  const run = runEntrypoint((legacy, data) => {
    mkdirSync(join(legacy, "flows", "old"), { recursive: true });
    writeFileSync(join(legacy, "flows", "old", "flow.json"), "legacy");
    mkdirSync(join(data, "flows", "current"), { recursive: true });
    writeFileSync(join(data, "flows", "current", "flow.json"), "current");
  });
  expect(run.status).toBe(0);
  expect(readFileSync(join(run.data, "flows", "current", "flow.json"), "utf8")).toBe("current");
  expect(existsSync(join(run.data, "flows", "old"))).toBe(false);
  expect(readFileSync(join(run.legacy, "flows", "old", "flow.json"), "utf8")).toBe("legacy");
});
