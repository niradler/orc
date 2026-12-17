import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { type HostRuntime, hostRuntime } from "@orcai/core/exec-host";
import { readRegistrations, writeRegistration } from "@orcai/core/live-session";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { getSqlite } from "@orcai/db/client";
import webpush from "web-push";
import { runSync, startSessionWatcher } from "../session-watcher.js";
import { claudeAdapter } from "../sessions/claude.js";
import { codexAdapter } from "../sessions/codex.js";
import { cursorAgentAdapter } from "../sessions/cursor-agent.js";
import { geminiAdapter } from "../sessions/gemini.js";
import { withLifecycle } from "../sessions/lifecycle.js";
import { hasWriter, remoteWriters } from "../sessions/ownership.js";
import { readTranscript } from "../sessions/transcript.js";
import type { SessionAdapter } from "../sessions/types.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "orc-live-lifecycle-"));
let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(() => {
  teardownTestApp();
  Bun.gc(true);
  // Bun 1.4.4 ignores rmSync maxRetries, and Windows releases sqlite/child
  // handles lazily under load, so retry explicitly until the home removes.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt >= 40) throw error;
      Bun.sleepSync(50);
    }
  }
});

describe("native ownership", () => {
  test("refreshes local ownership and Attention after a silent writer exit", async () => {
    const child = Bun.spawn(
      ["bun", join(import.meta.dir, "../../scripts/verify-codex-silent-exit.ts")],
      {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 45000,
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("silent local writer exit clears status and Attention");
  }, 50000);

  test("should ignore stale lock files and release every shared probe", () => {
    const path = join(root, "stale.lock");
    writeFileSync(path, "");
    expect(hasWriter(path)).toBe(false);
    expect(hasWriter(path)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("");
    expect(hasWriter(join(root, "missing.lock"))).toBe(false);
  });

  test("should detect a held native lock and then observe graceful release", async () => {
    const path = join(root, "owned.lock");
    writeFileSync(path, "");
    const command =
      process.platform === "win32"
        ? [
            "powershell.exe",
            "-NoProfile",
            "-Command",
            "$file=[System.IO.File]::Open($env:ORC_TEST_LOCK,'Open','ReadWrite','ReadWrite'); $file.Lock(0,1); [Console]::WriteLine('ready'); [Console]::In.ReadLine() | Out-Null; $file.Unlock(0,1); $file.Dispose()",
          ]
        : [
            "python3",
            "-c",
            "import fcntl, os, sys\nfd = os.open(os.environ['ORC_TEST_LOCK'], os.O_RDONLY)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('ready', flush=True)\nsys.stdin.readline()",
          ];
    const child = Bun.spawn(command, {
      env: { ...process.env, ORC_TEST_LOCK: path },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    try {
      const reader = child.stdout.getReader();
      const ready = await reader.read();
      expect(new TextDecoder().decode(ready.value)).toContain("ready");
      reader.releaseLock();
      expect(hasWriter(path)).toBe(true);
    } finally {
      child.stdin.write("release\n");
      child.stdin.end();
      expect(await child.exited).toBe(0);
    }
    expect(hasWriter(path)).toBe(false);
  });
});

describe("lifecycle parity", () => {
  test("a scoped refresh preserves native state for a provider skipped during its cooldown", async () => {
    const registry = join(root, "scoped");
    const record = {
      backend: "codex",
      externalId: "scoped-native",
      pid: process.pid,
      status: "idle" as const,
      title: "Registry",
      createdAt: 1000,
      updatedAt: 1000,
    };
    writeRegistration(record, registry);
    const adapter = withLifecycle(
      {
        backend: "codex",
        minIntervalMs: 60_000,
        async list() {
          return [
            {
              backend: "codex",
              externalId: record.externalId,
              title: "Native",
              status: "running" as const,
              createdAt: new Date(1000),
              lastActivityAt: new Date(10000),
            },
          ];
        },
      },
      registry,
    );
    const stop = startSessionWatcher({
      adapters: [adapter],
      registryDir: null,
      liveRegistryDir: registry,
    });
    try {
      const stored = () =>
        getSqlite()
          .query(
            "SELECT title,status,last_activity_at FROM gateway_sessions WHERE runtime_session_id = ?",
          )
          .get(record.externalId);
      await runSync([adapter], { force: true });
      const native = { title: "Native", status: "running", last_activity_at: 10 };
      expect(stored()).toEqual(native);
      expect(await runSync([adapter], { changedBackends: new Set(["claude"]) })).toEqual([]);
      expect(stored()).toEqual(native);
    } finally {
      stop();
    }
  });

  test("a native pass after a failed one restores the fields the registration overwrote", async () => {
    const registry = join(root, "failed-native");
    const record = {
      backend: "codex",
      externalId: "failed-native",
      pid: process.pid,
      status: "idle" as const,
      title: "Registry",
      createdAt: 1000,
      updatedAt: 1000,
    };
    writeRegistration(record, registry);
    let failing = false;
    const adapter = withLifecycle(
      {
        backend: "codex",
        minIntervalMs: 60_000,
        async list() {
          if (failing) throw new Error("state database busy");
          return [
            {
              backend: "codex",
              externalId: record.externalId,
              title: "Native",
              status: "running" as const,
              createdAt: new Date(1000),
              lastActivityAt: new Date(10000),
            },
          ];
        },
      },
      registry,
    );
    const stop = startSessionWatcher({
      adapters: [adapter],
      registryDir: null,
      liveRegistryDir: registry,
    });
    try {
      const stored = () =>
        getSqlite()
          .query("SELECT title,status FROM gateway_sessions WHERE runtime_session_id = ?")
          .get(record.externalId);
      await runSync([adapter], { force: true });
      expect(stored()).toEqual({ title: "Native", status: "running" });
      failing = true;
      await runSync([adapter], { force: true });
      expect(stored()).toEqual({ title: "Registry", status: "idle" });
      failing = false;
      await runSync([adapter], {
        changedBackends: new Set(["codex"]),
        changedPaths: new Map([["codex", new Set<string>()]]),
      });
      expect(stored()).toEqual({ title: "Native", status: "running" });
    } finally {
      stop();
    }
  });

  test.each(["claude", "codex", "cursor", "cursor-agent", "gemini", "pi"])(
    "should keep %s waiting without activity and stop on exit",
    async (backend) => {
      const registry = join(root, backend);
      const now = Date.now() - 3_600_000;
      const record = {
        backend,
        externalId: "session-one",
        pid: process.pid,
        status: "idle" as const,
        title: "Waiting session",
        createdAt: now,
        updatedAt: now,
      };
      writeRegistration(record, registry);
      const adapter: SessionAdapter = withLifecycle(
        {
          backend,
          minIntervalMs: 0,
          async list() {
            return [];
          },
        },
        registry,
      );
      await runSync([adapter], { force: true });
      const response = await req(app, "GET", `/sessions/live?agent=${backend}`);
      expect((await response.json()).sessions).toMatchObject([
        { session_id: "session-one", status: "idle" },
      ]);
      const task = await (await req(app, "POST", "/tasks", { title: "Agent task" })).json();
      const row = (await (await req(app, "GET", `/sessions/live?agent=${backend}`)).json())
        .sessions[0];
      expect(
        (
          await req(app, "PATCH", `/sessions/live/${row.id}`, {
            association: { target: { kind: "task", id: task.id } },
          })
        ).status,
      ).toBe(200);
      writeRegistration({ ...record, status: "running" }, registry);
      await runSync([adapter], { force: true });
      expect(
        (await (await req(app, "GET", `/sessions/live?agent=${backend}`)).json()).sessions[0],
      ).toMatchObject({ status: "running", task: { id: task.id } });
      writeRegistration({ ...record, pid: 2_000_000_000 }, registry);
      await runSync([adapter], { force: true });
      expect(
        (await (await req(app, "GET", `/sessions/live?agent=${backend}`)).json()).sessions,
      ).toEqual([]);
    },
  );

  test("should discover a newly registered agent without an adapter or server restart", async () => {
    const registry = join(root, "dynamic");
    const stop = startSessionWatcher({
      adapters: [],
      registryDir: null,
      liveRegistryDir: registry,
    });
    try {
      writeRegistration(
        {
          backend: "custom-agent",
          externalId: "custom-one",
          pid: process.pid,
          title: "Custom agent",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        registry,
      );
      let sessions: { session_id: string }[] = [];
      for (let i = 0; i < 20 && !sessions.length; i++) {
        await Bun.sleep(50);
        sessions = (await (await req(app, "GET", "/sessions/live?agent=custom-agent")).json())
          .sessions;
      }
      expect(sessions).toMatchObject([{ session_id: "custom-one" }]);
    } finally {
      stop();
    }
  });

  test("should reject registry identities that escape the directory", () => {
    expect(() =>
      writeRegistration(
        {
          backend: "gemini",
          externalId: "../escape",
          pid: process.pid,
          title: "bad",
          status: "idle",
          createdAt: 1,
          updatedAt: 1,
        },
        root,
      ),
    ).toThrow();
  });

  test("a live Claude registration stays idle when the stored session is reported to settle usage", async () => {
    const registry = join(root, "claude-settle");
    const claudeHome = join(root, "claude-settle-home");
    mkdirSync(claudeHome, { recursive: true });
    const now = Date.now();
    writeRegistration(
      {
        backend: "claude",
        externalId: "claude-settle",
        pid: process.pid,
        title: "Claude settle",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
      registry,
    );
    const adapter = withLifecycle(
      {
        ...claudeAdapter({ registry: claudeHome, desktop: null, projects: claudeHome }),
        minIntervalMs: 0,
      },
      registry,
    );
    const status = async () =>
      (
        (await (await req(app, "GET", "/sessions/live?agent=claude&active=false")).json())
          .sessions as {
          session_id: string;
          status: string;
        }[]
      ).find((row) => row.session_id === "claude-settle")?.status;
    await runSync([adapter], { force: true });
    expect(await status()).toBe("idle");
    await runSync([adapter], { force: true });
    expect(await status()).toBe("idle");
  });
});

test("should use ownership and turn state for Codex independently of stale file times", async () => {
  const home = join(root, "codex");
  mkdirSync(join(home, "thread-writer-locks"), { recursive: true });
  const rollout = join(home, "rollout.jsonl");
  writeFileSync(rollout, "");
  utimesSync(rollout, 1, 1);
  const path = join(home, "state_5.sqlite");
  const db = new Database(path);
  db.exec(
    "CREATE TABLE threads (id TEXT, title TEXT, name TEXT, cwd TEXT, preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT, created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER)",
  );
  db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    "native-one",
    "Native",
    null,
    "/tmp",
    "",
    "",
    10,
    rollout,
    1000,
    1,
    1000,
    1,
    0,
  );
  db.close();
  const history = new Database(join(home, "thread_history_1.sqlite"));
  history.exec("CREATE TABLE thread_turns (thread_id TEXT, status TEXT, rollout_ordinal INTEGER)");
  history.exec("INSERT INTO thread_turns VALUES ('native-one', 'inProgress', 1)");
  let owned = true;
  const adapter = codexAdapter(path, { writer: () => owned });
  expect((await adapter.list(new Map()))[0]?.status).toBe("running");
  history.exec("INSERT INTO thread_turns VALUES ('native-one', 'completed', 2)");
  expect((await adapter.list(new Map()))[0]?.status).toBe("idle");
  owned = false;
  expect((await adapter.list(new Map()))[0]?.status).toBe("stopped");
  history.close();
});

test("remote Codex sessions use writer ownership rather than stale in-progress history", async () => {
  const local = hostRuntime();
  const runtime: HostRuntime = {
    ...local,
    host: {
      kind: "ssh",
      alias: "fixture",
      remotePort: 0,
      apiTarget: "127.0.0.1:7701",
      secret: undefined,
      connectTimeoutSecs: 5,
    },
    home: async () => "/home/test",
    binary: async () => "/usr/bin/python3",
    isFile: async () => true,
    isDirectory: async () => true,
    stat: async () => null,
    sqliteQuery: async <T extends object>(path: string): Promise<T[]> =>
      (path.includes("thread_history")
        ? [
            { thread_id: "stale", status: "inProgress" },
            { thread_id: "active", status: "inProgress" },
            { thread_id: "idle", status: "completed" },
          ]
        : ["stale", "active", "idle"].map((id) => ({
            id,
            title: id,
            name: null,
            cwd: "/work",
            preview: "",
            first_user_message: "",
            tokens_used: 0,
            rollout_path: `/home/test/${id}.jsonl`,
            created_at_ms: 1000,
            created_at: 1,
            updated_at_ms: 1000,
            updated_at: 1,
          }))) as T[],
    exec: async () => ({
      code: 0,
      stdout: JSON.stringify({ stale: false, active: true, idle: true }),
      stderr: "",
    }),
  };
  const rows = await codexAdapter(undefined, { runtime }).list(new Map());
  expect(rows.map(({ externalId, status }) => [externalId, status])).toEqual([
    ["stale", "stopped"],
    ["active", "running"],
    ["idle", "idle"],
  ]);
  const legacy = await codexAdapter(undefined, {
    runtime: { ...runtime, isDirectory: async () => false },
  }).list(new Map());
  expect(legacy.every((row) => row.status === "stopped")).toBe(true);
});

test("oversized Codex rollouts keep an estimated lifetime total instead of failing the index", async () => {
  let reads = 0;
  const runtime: HostRuntime = {
    ...hostRuntime(),
    isFile: async () => true,
    isDirectory: async () => false,
    stat: async () => ({
      path: "/rollout.jsonl",
      size: 64 * 1024 * 1024,
      mtimeMs: 5000,
      birthtimeMs: 1000,
    }),
    readFile: async () => {
      reads += 1;
      throw new Error("File is too large to read");
    },
    sqliteQuery: async <T extends object>(): Promise<T[]> =>
      [
        {
          id: "big",
          title: "Big",
          name: null,
          cwd: "/work",
          preview: "",
          first_user_message: "",
          tokens_used: 1234,
          rollout_path: "/rollout.jsonl",
          created_at_ms: 1000,
          created_at: 1,
          updated_at_ms: 5000,
          updated_at: 5,
        },
      ] as T[],
  };
  const [record] = await codexAdapter(undefined, { runtime }).list(new Map());
  expect(record?.usageVersion).toBe(USAGE_EVENT_VERSION);
  const usage = await record?.usage?.();
  expect(reads).toBe(0);
  expect(usage?.tokens).toBe(1234);
  expect(usage?.events).toEqual([
    {
      key: "session",
      ts: 5000,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      otherTokens: 1234,
      estimated: true,
    },
  ]);
});

test("reads a rotated Codex rollout and keeps its per-request usage", async () => {
  const lines = [
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-10-01T00:00:00Z",
      payload: { model: "gpt-6" },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-10-01T00:01:00Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30 },
        },
      },
    }),
  ].join("\n");
  const compressed = zstdCompressSync(new TextEncoder().encode(lines));
  let reads = 0;
  const runtime: HostRuntime = {
    ...hostRuntime(),
    isFile: async () => true,
    isDirectory: async () => false,
    stat: async (path) =>
      path.endsWith(".zst")
        ? { path, size: compressed.length, mtimeMs: 5000, birthtimeMs: 1000 }
        : null,
    readFile: async () => {
      reads += 1;
      return compressed;
    },
    sqliteQuery: async <T extends object>(path: string): Promise<T[]> =>
      (path.includes("thread_history")
        ? []
        : [
            {
              id: "rotated",
              title: "Rotated",
              name: null,
              cwd: "/work",
              preview: "",
              first_user_message: "",
              tokens_used: 130,
              rollout_path: "/rollout.jsonl",
              created_at_ms: 1000,
              created_at: 1,
              updated_at_ms: 5000,
              updated_at: 5,
            },
          ]) as T[],
  };
  const [record] = await codexAdapter(undefined, { runtime }).list(new Map());
  expect(record?.usageVersion).toBe(USAGE_EVENT_VERSION);
  const usage = await record?.usage?.();
  expect(reads).toBe(1);
  expect(usage?.tokens).toBe(130);
  expect(usage?.model).toBe("gpt-6");
  expect(usage?.events).toHaveLength(1);
});

test("a Codex session whose rollout is gone settles with its lifetime total", async () => {
  let reads = 0;
  const runtime: HostRuntime = {
    ...hostRuntime(),
    isFile: async () => true,
    isDirectory: async () => false,
    stat: async () => null,
    readFile: async () => {
      reads += 1;
      throw new Error("rollout is gone");
    },
    sqliteQuery: async <T extends object>(path: string): Promise<T[]> =>
      (path.includes("thread_history")
        ? []
        : [
            {
              id: "pruned",
              title: "Pruned",
              name: null,
              cwd: "/work",
              preview: "",
              first_user_message: "",
              tokens_used: 777,
              rollout_path: "/rollout.jsonl",
              created_at_ms: 1000,
              created_at: 1,
              updated_at_ms: 5000,
              updated_at: 5,
            },
          ]) as T[],
  };
  const [record] = await codexAdapter(undefined, { runtime }).list(new Map());
  expect(record?.usageVersion).toBe(USAGE_EVENT_VERSION);
  const usage = await record?.usage?.();
  expect(reads).toBe(0);
  expect(usage?.tokens).toBe(777);
  expect(usage?.events).toEqual([
    {
      key: "session",
      ts: 5000,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      otherTokens: 777,
      estimated: true,
    },
  ]);
});

test("remote writer inspection fails closed on invalid input or incomplete results", async () => {
  const runtime = {
    ...hostRuntime(),
    binary: async () => "/usr/bin/python3",
    exec: async () => ({ code: 0, stdout: "{}", stderr: "" }),
  };
  await expect(
    remoteWriters(runtime, "/home/test/.codex/thread-writer-locks", ["../escape"]),
  ).rejects.toThrow("Invalid Codex session identity");
  await expect(
    remoteWriters(runtime, "/home/test/.codex/thread-writer-locks", ["active"]),
  ).rejects.toThrow("Incomplete remote Codex writer-lock result");
  await expect(
    remoteWriters(
      { ...runtime, exec: async () => ({ code: 1, stdout: "", stderr: "failure" }) },
      "/home/test/.codex/thread-writer-locks",
      ["active"],
    ),
  ).rejects.toThrow("writer-lock inspection failed");
});

test("a failed remote writer probe preserves the previously active session", async () => {
  const now = new Date();
  await runSync(
    [
      {
        backend: "codex",
        minIntervalMs: 0,
        list: async () => [
          {
            backend: "codex",
            externalId: "probe-failure",
            title: "Active",
            status: "running",
            createdAt: now,
            lastActivityAt: now,
          },
        ],
      },
    ],
    { force: true },
  );
  const runtime: HostRuntime = {
    ...hostRuntime(),
    host: {
      kind: "ssh",
      alias: "fixture",
      remotePort: 0,
      apiTarget: "",
      secret: undefined,
      connectTimeoutSecs: 5,
    },
    home: async () => "/home/test",
    binary: async () => "/usr/bin/python3",
    isFile: async () => true,
    isDirectory: async () => true,
    sqliteQuery: async <T extends object>(path: string): Promise<T[]> =>
      (path.includes("thread_history")
        ? [{ thread_id: "probe-failure", status: "inProgress" }]
        : [
            {
              id: "probe-failure",
              title: "Active",
              name: null,
              cwd: "/work",
              preview: "",
              first_user_message: "",
              tokens_used: 0,
              rollout_path: "/work/session.jsonl",
              created_at_ms: 1000,
              created_at: 1,
              updated_at_ms: 1000,
              updated_at: 1,
            },
          ]) as T[],
    exec: async () => ({ code: 1, stdout: "", stderr: "probe failed" }),
  };
  const [result] = await runSync([codexAdapter(undefined, { runtime })], { force: true });
  expect(result?.error).toContain("writer-lock inspection failed");
  const response = await req(app, "GET", "/sessions/live?agent=codex&active=true");
  expect((await response.json()).sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session_id: "probe-failure", status: "running" }),
    ]),
  );
});

test("session notices appear for a pending question and clear when the session continues", async () => {
  const now = new Date();
  let pendingHuman = true;
  const adapter: SessionAdapter = {
    backend: "codex",
    minIntervalMs: 0,
    list: async () => [
      {
        backend: "codex",
        externalId: "question-notice",
        title: "Question session",
        status: "running",
        pendingHuman,
        createdAt: now,
        lastActivityAt: now,
      },
    ],
  };
  await runSync([adapter], { force: true });
  let result = await (await req(app, "GET", "/sessions/live?agent=codex&active=true")).json();
  expect(result.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session_id: "question-notice", waiting_for_human: true }),
    ]),
  );
  pendingHuman = false;
  await runSync([adapter], { force: true });
  result = await (await req(app, "GET", "/sessions/live?agent=codex&active=true")).json();
  expect(result.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session_id: "question-notice", waiting_for_human: false }),
    ]),
  );
});

test.each(["claude", "gemini"])(
  "opted-in external sessions show hooked %s waits and push once per episode across watcher restarts",
  async (backend) => {
    expect((await req(app, "PATCH", "/settings", { notify_external_sessions: true })).status).toBe(
      200,
    );
    const registry = join(root, `${backend}-waiting`);
    const now = new Date();
    writeRegistration(
      {
        backend,
        externalId: "claude-wait",
        pid: process.pid,
        title: "Hook",
        status: "idle",
        waiting: true,
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
      },
      registry,
    );
    const adapter = withLifecycle(
      {
        backend,
        minIntervalMs: 0,
        async list() {
          return [
            {
              backend,
              externalId: "claude-wait",
              title: "Native title",
              status: "running" as const,
              createdAt: now,
              lastActivityAt: now,
            },
          ];
        },
      },
      registry,
    );
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    const browserKeys = webpush.generateVAPIDKeys();
    const subscribed = await req(app, "POST", "/push/subscriptions", {
      endpoint: "https://fcm.googleapis.com/fcm/send/waiting-device",
      keys: {
        p256dh: browserKeys.publicKey,
        auth: Buffer.alloc(16, 7).toString("base64url"),
      },
      label: "Phone",
      topics: ["attention"],
    });
    expect(subscribed.status).toBe(200);
    let stop = startSessionWatcher({
      adapters: [adapter],
      registryDir: null,
      liveRegistryDir: registry,
    });
    try {
      await runSync([adapter], { force: true });
      const listed = async () =>
        (await (await req(app, "GET", `/sessions/live?agent=${backend}`)).json()).sessions.find(
          (row: { session_id: string }) => row.session_id === "claude-wait",
        );
      expect(await listed()).toMatchObject({
        status: backend === "claude" ? "running" : "idle",
        waiting_for_human: true,
        name: "Native title",
      });
      const notes = () =>
        getSqlite()
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM notifications WHERE type='agent.question' AND requires_action=1 AND body LIKE ?",
          )
          .get(`${backend} %`);
      for (let attempt = 0; attempt < 20 && !notes()?.count; attempt++) await Bun.sleep(100);
      expect(notes()?.count).toBe(1);
      expect(calls.filter((url) => url.includes("fcm.googleapis.com"))).toHaveLength(1);
      stop();
      stop = startSessionWatcher({
        adapters: [adapter],
        registryDir: null,
        liveRegistryDir: registry,
      });
      await runSync([adapter], { force: true });
      await Bun.sleep(1200);
      expect(notes()?.count).toBe(1);
      expect(calls.filter((url) => url.includes("fcm.googleapis.com"))).toHaveLength(1);
      writeRegistration(
        {
          backend,
          externalId: "claude-wait",
          pid: process.pid,
          title: "Hook",
          status: "idle",
          waiting: false,
          createdAt: now.getTime(),
          updatedAt: Date.now(),
        },
        registry,
      );
      await runSync([adapter], { force: true });
      const cleared = await listed();
      expect(cleared?.waiting_for_human).toBe(false);
      expect(cleared?.status).toBe(backend === "claude" ? "running" : "idle");
      await Bun.sleep(1200);
      expect(notes()?.count).toBe(0);
      expect(calls.filter((url) => url.includes("fcm.googleapis.com"))).toHaveLength(1);
      const registration = readRegistrations(registry)[0];
      if (!registration) throw new Error("Missing waiting registration fixture");
      writeRegistration({ ...registration, waiting: true, updatedAt: Date.now() }, registry);
      await runSync([adapter], { force: true });
      for (let attempt = 0; attempt < 20 && !notes()?.count; attempt++) await Bun.sleep(100);
      expect(notes()?.count).toBe(1);
      expect(calls.filter((url) => url.includes("fcm.googleapis.com"))).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
      stop();
      await req(app, "PATCH", "/settings", { notify_external_sessions: false });
    }
  },
  15000,
);

test("should discover Cursor CLI chat metadata", async () => {
  const rootPath = join(root, "cursor-cli", "workspace", "chat-one");
  mkdirSync(rootPath, { recursive: true });
  writeFileSync(
    join(rootPath, "meta.json"),
    JSON.stringify({
      title: "CLI chat",
      cwd: root,
      createdAtMs: 1000,
      updatedAtMs: 2000,
    }),
  );
  expect(await cursorAgentAdapter(join(root, "cursor-cli")).list(new Map())).toMatchObject([
    {
      backend: "cursor-agent",
      externalId: "chat-one",
      title: "CLI chat",
      cwd: root,
    },
  ]);
});

test("should discover and read Gemini native conversations and tool results", async () => {
  const directory = join(root, "gemini", "hash", "chats");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "session-one.json");
  writeFileSync(
    path,
    JSON.stringify({
      sessionId: "gemini-one",
      startTime: "2026-10-01T00:00:00Z",
      lastUpdated: "2026-10-01T00:01:00Z",
      directories: [root],
      messages: [
        { type: "user", content: [{ text: "Fix the build" }] },
        {
          type: "gemini",
          content: "Fixed",
          tokens: { total: 30 },
          toolCalls: [
            {
              id: "tool-one",
              name: "read_file",
              args: { path: "file.ts" },
              result: [{ text: "file contents" }],
            },
          ],
        },
      ],
    }),
  );
  expect(await geminiAdapter(join(root, "gemini")).list(new Map())).toMatchObject([
    {
      backend: "gemini",
      externalId: "gemini-one",
      tokensUsed: 30,
      title: "Fix the build",
      cwd: root,
    },
  ]);
  const transcript = await readTranscript(path, "gemini");
  expect(transcript.total).toBe(2);
  expect(transcript.turns[1]?.blocks[1]).toMatchObject({
    type: "tool_use",
    name: "read_file",
    result: "file contents",
  });
});
