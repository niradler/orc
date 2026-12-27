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
  const script = readFileSync(resolve(import.meta.dir, "..", "docker-entrypoint.sh"), "utf8");
  writeFileSync(join(root, "entrypoint.sh"), script, { mode: 0o755 });
  setup(legacy, data);
  const result = spawnSync("sh", [join(root, "entrypoint.sh"), "printf", "started"], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ORC_HOME: data },
    encoding: "utf8",
  });
  return { ...result, legacy, data };
}

test("runs the command without moving legacy ~/.orc data into ORC_HOME", () => {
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
    writeFileSync(join(legacy, "orc.db"), "legacy");
    writeFileSync(join(legacy, "config.json"), "{}");
    writeFileSync(join(legacy, "secret.key"), "secret");
    for (const folder of folders) {
      mkdirSync(join(legacy, folder, "x"), { recursive: true });
      writeFileSync(join(legacy, folder, "x", "file"), folder);
    }
  });
  expect(run.status).toBe(0);
  expect(run.stdout).toBe("started");
  expect(existsSync(run.data)).toBe(false);
  for (const name of ["orc.db", "config.json", "secret.key", ...folders]) {
    expect(existsSync(join(run.legacy, name))).toBe(true);
    expect(existsSync(join(run.data, name))).toBe(false);
  }
  expect(readFileSync(join(run.legacy, "flows", "x", "file"), "utf8")).toBe("flows");
});
