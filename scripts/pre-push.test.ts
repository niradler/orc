import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validatePush } from "./pre-push.js";

const zero = "0".repeat(40);

test("preflight allows redaction and tooling metadata but rejects introduced reference names", () => {
  const directory = mkdtempSync(join(tmpdir(), "orc-preflight-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  const reference = "fixture-reference-project";
  const hiddenReference = ".fixture-hidden-project";
  const script = resolve(
    import.meta.dir,
    "../.agents/skills/orc-build/scripts/pr-preflight.sh",
  ).replaceAll("\\", "/");
  function git(...args: string[]): string {
    const result = spawnSync("git", args, {
      cwd: directory,
      env,
      timeout: 10_000,
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  function commit(message: string): void {
    git("add", ".");
    git("-c", "core.hooksPath=", "commit", "-m", message);
  }
  try {
    git("init", "--initial-branch=master");
    git("config", "user.name", "CI fixture");
    git("config", "user.email", "ci@example.invalid");
    for (const name of [reference, hiddenReference, ".claude"])
      mkdirSync(join(directory, ".examples", name), { recursive: true });
    writeFileSync(join(directory, ".gitignore"), "/.examples/\n");
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ scripts: { "ci:pr": "bun plan.cjs" } }),
    );
    writeFileSync(join(directory, "plan.cjs"), "process.exit(0);\n");
    writeFileSync(join(directory, "source.txt"), `${reference}\n`);
    commit("fixture base");
    const bash =
      process.platform === "win32"
        ? resolve(git("--exec-path"), "../../..", "bin/bash.exe")
        : "bash";
    const cases = [
      {
        branch: "redaction",
        body: ".claude/docs/handoff.md\n",
        message: "remove old reference",
        code: 0,
      },
      {
        branch: "added-text",
        body: `${reference}\nnew ${reference.toUpperCase()}\n`,
        message: "add text",
        code: 1,
      },
      {
        branch: "added-path",
        body: "safe\n",
        message: "add file",
        path: `${reference}.txt`,
        code: 1,
      },
      { branch: "commit-message", body: "safe\n", message: `mention ${reference}`, code: 1 },
      {
        branch: "hidden-reference",
        body: `${hiddenReference}\n`,
        message: "add hidden reference",
        code: 1,
      },
      {
        branch: "approval-screenshot",
        body: "safe\n",
        message: "add an approval screenshot",
        path: "approval-SCREENSHOT.png",
        code: 1,
      },
      {
        branch: "unreferenced-doc-screenshot",
        body: "safe\n",
        message: "add a docs screenshot without a reference",
        path: "docs/public/screens/example.png",
        code: 1,
      },
    ];
    for (const scenario of cases) {
      git("switch", "-c", scenario.branch, "master");
      writeFileSync(join(directory, "source.txt"), scenario.body);
      if (scenario.path) {
        const file = join(directory, scenario.path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "safe\n");
      }
      commit(scenario.message);
      const result = spawnSync(bash, [script, "master"], {
        cwd: directory,
        env,
        timeout: 20_000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${scenario.branch}:\n${result.stdout}\n${result.stderr}`).toBe(
        scenario.code,
      );
      expect(result.stdout.toString().includes("[fail]")).toBe(scenario.code !== 0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

test("should leave ref-only deletions and empty pushes without a CI run", () => {
  expect(validatePush("unused", "")).toBe(false);
  expect(validatePush("unused", `(delete) ${zero} refs/heads/old ${"a".repeat(40)}\n`)).toBe(false);
});

test("should reject malformed ref input before invoking Git", () => {
  for (const records of [
    "HEAD invalid",
    `HEAD --help refs/heads/main ${zero}`,
    `HEAD ${zero} refs/heads/main invalid`,
  ])
    expect(() => validatePush("unused", records)).toThrow("Invalid pre-push ref input");
});

test("should validate the actual pushed commits and reject dirty or unrelated checkouts", () => {
  const directory = mkdtempSync(join(tmpdir(), "orc-push-hook-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  function git(...args: string[]): string {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: directory,
      env,
      timeout: 10_000,
      windowsHide: true,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  try {
    git("init");
    git("config", "user.name", "CI fixture");
    git("config", "user.email", "ci@example.invalid");
    const file = join(directory, "source.ts");
    writeFileSync(file, "export const value = 1;\n");
    git("add", ".");
    git("-c", "core.hooksPath=", "commit", "-m", "first");
    const first = git("rev-parse", "HEAD");
    writeFileSync(file, "export const value = 2;\n");
    git("add", ".");
    git("-c", "core.hooksPath=", "commit", "-m", "second");
    const head = git("rev-parse", "HEAD");
    const records = `HEAD ${head} refs/heads/feature ${first}\n`;
    expect(validatePush(directory, records)).toBe(true);
    expect(validatePush(directory, `HEAD ${head} refs/heads/new ${zero}\n`)).toBe(true);
    git("tag", "-a", "candidate", "-m", "candidate");
    expect(
      validatePush(
        directory,
        `refs/tags/candidate ${git("rev-parse", "candidate")} refs/tags/candidate ${zero}\n`,
      ),
    ).toBe(true);
    const stale = `refs/heads/old ${first} refs/heads/old ${zero}\n`;
    expect(() => validatePush(directory, stale)).toThrow("checkout of its commit");
    expect(() => validatePush(directory, records + stale)).toThrow("checkout of its commit");
    writeFileSync(file, "export const value = 3;\n");
    expect(() => validatePush(directory, records)).toThrow("clean checkout");
    git("add", ".");
    expect(() => validatePush(directory, records)).toThrow("clean checkout");
    writeFileSync(file, "export const value = 2;\n");
    git("add", ".");
    expect(validatePush(directory, records)).toBe(true);
    writeFileSync(join(directory, "untracked.ts"), "export const hidden = true;\n");
    expect(() => validatePush(directory, records)).toThrow("clean checkout");
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  // The fixture spawns ~20 Git processes; that reaches bun's 5s default on Windows.
}, 30_000);
