import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { reserveLoopbackPort, withRunningApis } from "./api-fixture.js";
import { stopOwnedProcess } from "./stop-process";
import { resolveTestDatabasePath } from "./test-database.js";
import { configureTestShell } from "./test-shell.js";

const commands = new Set<Bun.Subprocess>();

async function waitForReady(url: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      /* not ready yet */
    }
    await Bun.sleep(200);
  }
  throw new Error(`Server at ${url} did not become ready within ${timeoutMs}ms`);
}

async function run(cmd: string[], env: Record<string, string>, timeoutMs: number): Promise<void> {
  const exitCode = await runExit(cmd, env, timeoutMs);
  if (exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} exited with code ${exitCode}`);
  }
}

const playwrightArgs = process.argv.slice(2);

function shardCount(playwrightArguments: string[]): number {
  if (
    playwrightArguments.includes("--ui") ||
    playwrightArguments.some((argument) => argument.startsWith("--shard"))
  ) {
    return 1;
  }
  if (process.env.PW_SHARDS) {
    const count = Number(process.env.PW_SHARDS);
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`PW_SHARDS must be a positive integer, got ${process.env.PW_SHARDS}`);
    }
    return count;
  }
  if (
    playwrightArguments.some((argument) => argument === "--grep" || argument.startsWith("--grep="))
  ) {
    return 1;
  }
  // Leave headroom for loopback connections during concurrent Chromium launches on Windows.
  return process.platform === "win32" ? 3 : 4;
}

// Isolate ORC state without hiding the browser installed before this process starts.
const browserCache =
  process.env.PLAYWRIGHT_BROWSERS_PATH ??
  join(
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Caches")
        : (process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache")),
    "ms-playwright",
  );

type Shard = {
  reservation: Awaited<ReturnType<typeof reserveLoopbackPort>>;
  port: string;
  dbPath: string;
  home: string;
  env: Record<string, string>;
  api: Bun.Subprocess | undefined;
};

// Provider detection is PATH presence only (Bun.which), and the suite asserts the
// controls for installed agents. Every agent binary is stubbed so CI and developer
// machines run the same deterministic flows, without a login or a real agent.
const AGENT_BINARIES = ["codex", "claude", "cursor-agent", "gemini", "opencode"];

function agentPath(home: string): string {
  const inherited = process.env.PATH ?? process.env.Path ?? "";
  const stubDir = join(home, ".agent-stubs");
  const extension = process.platform === "win32" ? ".cmd" : "";
  const source = process.platform === "win32" ? "@echo 0.0.0\r\n" : "#!/bin/sh\necho 0.0.0\n";
  mkdirSync(stubDir, { recursive: true });
  for (const binary of AGENT_BINARIES)
    writeFileSync(join(stubDir, `${binary}${extension}`), source, { mode: 0o755 });
  return `${stubDir}${delimiter}${inherited}`;
}

function pathKey(): string {
  return Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

async function createShard(index: number): Promise<Shard> {
  const reservation = await reserveLoopbackPort(Number(process.env.PW_API_PORT ?? 0));
  const port = String(reservation.port);
  let home: string;
  try {
    home = realpathSync(mkdtempSync(join(tmpdir(), "orc-pw-home-")));
  } catch (error) {
    await reservation.release();
    throw error;
  }
  try {
    configureTestShell(home);
  } catch (error) {
    await reservation.release();
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
  const dbPath = explicitDb ?? join(home, "state.db");
  const inherited = { ...process.env };
  for (const key of ["ORC_RELEASE_APP", "ORC_RELEASE_WORKDIR", "ORC_LOG_FILE"])
    delete inherited[key];
  return {
    reservation,
    port,
    dbPath,
    home,
    api: undefined,
    env: {
      ...inherited,
      [pathKey()]: agentPath(home),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      XDG_CONFIG_HOME: join(home, ".config"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CODEX_HOME: join(home, ".codex"),
      PLAYWRIGHT_BROWSERS_PATH: browserCache,
      ORC_API_HOST: "127.0.0.1",
      PW_API_PORT: port,
      PW_DB_PATH: dbPath,
      PW_TERMINAL_ROOT: home,
      ORC_API_PORT: port,
      ORC_DB_PATH: dbPath,
      ORC_KNOWLEDGE_ROOT: join(home, "knowledge"),
      // The runner can itself be an ORC agent; keep its identity out of the fixture API.
      ORC_HOME: join(home, ".orc"),
      ORC_SESSION_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      ORC_API_BASE: `http://127.0.0.1:${port}`,
      ORC_SUPERVISED_SERVER: "",
      ORC_DESKTOP_LAUNCH_ID: "",
      ORC_API_SECRET: "dev",
      ORC_E2E_CHAT_MOCK: "1",
      ORC_E2E_GOAL_FIXTURE: "1",
      // The owned Windows config must win over a personal shell override.
      ORC_TERMINALS_SHELL:
        process.platform === "win32" ? "" : (process.env.ORC_TERMINALS_SHELL ?? ""),
      ORC_TERMINALS_ENABLED: "1",
      ORC_TERMINALS_ALLOW_WITHOUT_SECRET: "1",
      PW_NO_SERVER: "1",
      PW_OUTPUT_DIR: join(outputRoot, `shard-${index + 1}`),
      ORC_WEB_DIST: webDist,
      PWTEST_CACHE_DIR: join(home, "playwright-transform-cache"),
    },
  };
}

async function runExit(
  cmd: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<number> {
  const proc = Bun.spawn({
    cmd,
    cwd: `${import.meta.dir}/..`,
    env,
    stdout: "inherit",
    stderr: "inherit",
    windowsHide: process.platform === "win32",
  });
  commands.add(proc);
  const timeout = setTimeout(() => void stopOwnedProcess(proc), timeoutMs);
  try {
    return await proc.exited;
  } finally {
    clearTimeout(timeout);
    commands.delete(proc);
  }
}

const count = shardCount(playwrightArgs);
const explicitPort = process.env.PW_API_PORT;
const explicitDb = resolveTestDatabasePath(process.env.PW_DB_PATH);
if (count > 1 && (explicitPort || explicitDb)) {
  throw new Error("PW_SHARDS greater than 1 cannot share PW_API_PORT or PW_DB_PATH");
}
if (count > 1 && playwrightArgs.some((argument) => argument.startsWith("--output"))) {
  throw new Error(
    "Parallel shards need separate output directories; omit --output or use PW_SHARDS=1",
  );
}
const shards: Shard[] = [];
const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "orc-e2e-run-")));
const webDist = join(runRoot, "dist");
const outputRoot = join(import.meta.dir, "../test-results", basename(runRoot));

async function cleanup(): Promise<void> {
  const failures: unknown[] = [];
  const stops = await Promise.allSettled([
    ...shards.map((shard) => shard.reservation.release()),
    ...[...commands].map((command) => stopOwnedProcess(command)),
    ...shards.flatMap((shard) => (shard.api ? [stopOwnedProcess(shard.api)] : [])),
  ]);
  for (const result of stops) if (result.status === "rejected") failures.push(result.reason);
  // Bun 1.4.4 ignores rmSync maxRetries, and Windows releases child-process file
  // handles asynchronously after exit, so retry explicitly until the tree removes.
  const removeTree = async (path: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(path, { recursive: true, force: true });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          (code !== "EBUSY" && !(process.platform === "win32" && code === "EPERM")) ||
          attempt >= 50
        )
          throw error;
        await Bun.sleep(200);
      }
    }
  };
  for (const shard of shards) {
    try {
      if (shard.api) await shard.api.exited;
      if (explicitDb) await removeTree(shard.dbPath);
    } catch (error) {
      failures.push(error);
    }
    try {
      await removeTree(shard.home);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await removeTree(runRoot);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) throw new AggregateError(failures, "Browser fixture cleanup failed");
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.once(signal, async () => {
    await cleanup();
    process.exit(code);
  });

const repoRoot = join(import.meta.dir, "../../..");
let exitCode = 0;
try {
  for (let index = 0; index < count; index += 1) shards.push(await createShard(index));
  const buildShard = shards[0];
  if (!buildShard) throw new Error("No browser shard was created");
  // One production build is shared. Each shard then gets its own API and database
  // so browser workers do not write one SQLite file at the same time.
  await run(
    ["bun", "x", "vite", "build", "--outDir", webDist, "--emptyOutDir"],
    buildShard.env,
    5 * 60_000,
  );
  for (const shard of shards) {
    await shard.reservation.release();
    shard.api = Bun.spawn({
      cmd: [process.execPath, "packages/api/src/index.ts"],
      cwd: repoRoot,
      env: shard.env,
      stdout: "inherit",
      stderr: "inherit",
      stdin: "ignore",
      // The API stops itself when this channel closes, so a killed run leaves no server behind.
      ipc: () => {},
      windowsHide: process.platform === "win32",
    });
  }
  await withRunningApis(
    shards.map((shard) => {
      if (!shard.api) throw new Error("Browser shard API was not started");
      return shard.api;
    }),
    async (signal) => {
      await Promise.all(
        shards.map((shard) =>
          waitForReady(`http://127.0.0.1:${shard.port}/api/health`, 30_000, signal),
        ),
      );
      signal.throwIfAborted();
      console.log(
        `Browser shards: ${shards.length} (${shards.map((shard) => shard.port).join(", ")})`,
      );
      const results = await Promise.all(
        shards.map((shard, index) => {
          const shardArgs =
            shards.length === 1
              ? playwrightArgs
              : [...playwrightArgs, `--shard=${index + 1}/${shards.length}`];
          const budgetMinutes = shards.length === 1 ? 50 : 25;
          // Started directly: behind `bun x`, Playwright outlives a killed run on Windows.
          return runExit(
            ["node", require.resolve("@playwright/test/cli"), "test", ...shardArgs],
            { ...shard.env, PW_SUITE_TIMEOUT_MS: String((budgetMinutes - 2) * 60_000) },
            budgetMinutes * 60_000,
          );
        }),
      );
      if (results.some((code) => code !== 0)) exitCode = 1;
    },
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  exitCode = 1;
} finally {
  await cleanup();
}

process.exit(exitCode);
