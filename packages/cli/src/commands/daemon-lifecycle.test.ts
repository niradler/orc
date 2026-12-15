import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPath, isProcessAlive, readDaemonRuntime } from "@orcai/core/daemon-runtime";

const CLI = join(import.meta.dir, "..", "index.ts");
const SECRET = "daemon-lifecycle-secret";

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

function portIsFree(port: number): boolean {
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
}

async function until<T>(read: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value || Date.now() > deadline) return value;
    await Bun.sleep(100);
  }
}

test("orc daemon start, status and stop on an isolated home release the port", async () => {
  const home = mkdtempSync(join(tmpdir(), "orc-daemon-lifecycle-"));
  const port = freePort();
  const db = join(home, "orc.db");
  const env = { ...process.env, ORC_HOME: home, ORC_API_SECRET: SECRET };
  const global = ["--port", String(port), "--host", "127.0.0.1", "--db", db];
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", CLI, ...global, ...args], {
      env,
      timeout: 60_000,
      windowsHide: true,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { stdout, stderr, exitCode: await proc.exited };
  };
  const log = join(home, "start.log");
  const daemon = Bun.spawn(["bun", CLI, ...global, "daemon", "start"], {
    env,
    windowsHide: true,
    timeout: 175_000,
    stdout: Bun.file(log),
    stderr: Bun.file(log),
  });
  let daemonPid: number | undefined;
  try {
    const runtime = await until(() => readDaemonRuntime(home), 60_000);
    if (!runtime) throw new Error(`daemon never wrote its runtime record:\n${readFileSync(log)}`);
    daemonPid = runtime.pid;
    expect(runtime).toMatchObject({
      port,
      db_path: canonicalPath(db),
      config_path: canonicalPath(join(home, "config.json")),
      auth_enabled: true,
    });
    expect(Number(readFileSync(join(home, "daemon.pid"), "utf8"))).toBe(runtime.pid);
    expect(isProcessAlive(runtime.pid)).toBe(true);
    expect(portIsFree(port)).toBe(false);

    const health = await until(
      () =>
        fetch(`http://127.0.0.1:${port}/api/health`, {
          headers: { Authorization: `Bearer ${SECRET}` },
        }).then(
          (r) => r.ok,
          () => false,
        ),
      30_000,
    );
    expect(health).toBe(true);

    const status = await cli("daemon", "status");
    expect(status.stderr).toBe("");
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("memory-digest");
    expect(status.stdout).not.toContain("morning-brief");
    const jobsUrl = `http://127.0.0.1:${port}/api/jobs`;
    const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };
    const list = await fetch(jobsUrl, { headers, signal: AbortSignal.timeout(5000) });
    expect(list.ok).toBe(true);
    const { jobs } = (await list.json()) as {
      jobs: { id: string; name: string; enabled: boolean }[];
    };
    expect(jobs.filter((job) => job.name === "memory-digest")).toHaveLength(1);
    expect(jobs.find((job) => job.name === "morning-brief")?.enabled).toBe(false);
    for (const job of jobs.filter((job) => job.enabled)) {
      const paused = await fetch(`${jobsUrl}/${job.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: false }),
        signal: AbortSignal.timeout(5000),
      });
      expect(paused.ok).toBe(true);
    }
    const idle = await cli("daemon", "status");
    expect(idle.exitCode).toBe(0);
    expect(idle.stdout).toContain("No scheduled jobs defined.");

    const second = await cli("daemon", "start");
    expect(second.exitCode).toBe(1);
    expect(second.stderr).toContain(`daemon already running (pid ${runtime.pid})`);

    const stopped = await cli("daemon", "stop");
    expect(stopped.stderr).toBe("");
    expect(stopped.exitCode).toBe(0);
    expect(stopped.stdout).toContain(`Daemon stopped (pid ${runtime.pid})`);
    expect(await Promise.race([daemon.exited, Bun.sleep(15_000).then(() => "timeout")])).toBe(0);
    expect(isProcessAlive(runtime.pid)).toBe(false);
    expect(existsSync(join(home, "daemon.json"))).toBe(false);
    expect(existsSync(join(home, "daemon.pid"))).toBe(false);
    expect(await until(() => portIsFree(port), 10_000)).toBe(true);

    const again = await cli("daemon", "stop");
    expect(again.stdout).toContain("No daemon running");
  } finally {
    if (daemonPid && isProcessAlive(daemonPid)) {
      await cli("daemon", "stop");
      if (isProcessAlive(daemonPid)) process.kill(daemonPid, "SIGKILL");
      await until(() => !isProcessAlive(daemonPid as number), 5000);
    }
    daemon.kill("SIGKILL");
    await daemon.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 180_000);
