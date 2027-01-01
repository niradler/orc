import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes, type ResourceChange } from "@orcai/core/changes";
import { LOCAL_HOST } from "@orcai/core/exec-host";
import { getSqlite } from "@orcai/db/client";
import { REMOTE_WATCH } from "../realtime/host-watch.js";
import { watchProcessExit } from "../realtime/process-watch.js";
import {
  observeCheckout,
  retainChangeSources,
  scheduleGithubRechecks,
  watchResourcePath,
} from "../realtime/sources.js";
import { startSessionWatcher, syncNow } from "../session-watcher.js";
import { removeTempTree, setupTestApp, teardownTestApp } from "./helpers.js";

async function waitForChange(
  count: () => number,
  previous: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (count() <= previous && Date.now() < deadline) await Bun.sleep(20);
  expect(count()).toBeGreaterThan(previous);
}

async function waitForQuiet(count: () => number, quietMs = 400, timeoutMs = 3000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let settled: number;
  do {
    settled = count();
    await Bun.sleep(quietMs);
  } while (count() !== settled && Date.now() < deadline);
  expect(count()).toBe(settled);
  return settled;
}

test("should watch a missing resource directory and its later file changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "orc-resource-watch-"));
  const target = join(root, "skills");
  let events = 0;
  const stop = watchResourcePath(target, () => {
    events++;
  });
  try {
    mkdirSync(target);
    writeFileSync(join(target, "SKILL.md"), "First");
    await waitForChange(() => events, 0);
    const previous = events;
    writeFileSync(join(target, "SKILL.md"), "Second");
    await waitForChange(() => events, previous);
    const settled = events;
    await Bun.sleep(250);
    expect(events).toBe(settled);
  } finally {
    stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("resource directories created in the registration turn each get a live watch", async () => {
  const root = mkdtempSync(join(tmpdir(), "orc-registration-"));
  const stops: Array<() => void> = [];
  const targets = Array.from({ length: 12 }, (_, i) => join(root, String(i), "skills"));
  const changed = new Set<string>();
  const updated = new Set<string>();
  try {
    for (const [i, target] of targets.entries()) {
      mkdirSync(join(root, String(i)));
      stops.push(
        watchResourcePath(target, () => {
          if (changed.has(target)) {
            updated.add(target);
            return;
          }
          changed.add(target);
          // A subscriber may write immediately in response to discovery.
          writeFileSync(join(target, "SKILL.md"), "Second");
        }),
      );
      mkdirSync(target);
      writeFileSync(join(target, "SKILL.md"), "First");
    }
    await waitForChange(() => changed.size, targets.length - 1);
    await waitForChange(() => updated.size, targets.length - 1);
  } finally {
    for (const stop of stops) stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test("should detect local process exit", async () => {
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 800)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stop = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("No process exit event")), 5000);
      stop = watchProcessExit(LOCAL_HOST, child.pid, resolve);
    });
    expect(await child.exited).toBe(0);
  } finally {
    clearTimeout(timeout);
    stop();
    if (child.exitCode === null) child.kill();
  }
});

test("should report a process that already exited as exited", async () => {
  const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stop = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("No exit event for an exited process")), 4000);
      stop = watchProcessExit(LOCAL_HOST, child.pid, resolve);
    });
  } finally {
    clearTimeout(timeout);
    stop();
  }
});

test("registry writes refresh Claude immediately without forcing unrelated session scans", async () => {
  setupTestApp();
  const root = join(process.env.ORC_HOME ?? "", "registry");
  mkdirSync(root);
  const calls: string[] = [];
  const stop = startSessionWatcher({
    adapters: ["claude", "codex"].map((backend) => ({
      backend,
      minIntervalMs: 60_000,
      async list() {
        calls.push(backend);
        return [];
      },
    })),
    registryDir: root,
    liveRegistryDir: null,
  });
  try {
    await waitForChange(() => calls.length, 1);
    writeFileSync(join(root, "changed.json"), "{}");
    await waitForChange(() => calls.length, 2);
    await syncNow();
    expect(calls).toEqual(["claude", "codex", "claude", "claude", "codex"]);
  } finally {
    stop();
    teardownTestApp();
  }
});

test("should scan OpenCode sessions after every write while OpenCode stays open, not after its own read", async () => {
  setupTestApp();
  const root = mkdtempSync(join(tmpdir(), "orc-opencode-watch-"));
  const isolated = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    XDG_DATA_HOME: root,
    CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
  };
  const original = Object.keys(isolated).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, isolated);
  const live = join(root, "live.db");
  const path = join(root, "opencode", "opencode.db");
  mkdirSync(join(root, "opencode"));
  const setup = new Database(live);
  setup.run("PRAGMA journal_mode = WAL");
  setup.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT,
    time_created INTEGER, time_updated INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
  const insert = "INSERT INTO session VALUES (?, NULL, '/work', 'Session', 1, 2, 0, 0, 0)";
  setup.run(insert, ["ses_old"]);
  // Copied while open: an OpenCode that did not exit cleanly leaves its -wal and -shm files.
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(live + suffix, path + suffix);
  setup.close();
  let reads = 0;
  const watcher = watch(join(root, "opencode"), (_event, name) => {
    if (name === "opencode.db-shm") reads++;
  });
  const stop = startSessionWatcher({ registryDir: null, liveRegistryDir: null });
  let writer: Bun.Subprocess<"pipe", "ignore", "inherit"> | undefined;
  const found = (id: string) => () =>
    getSqlite().query("SELECT 1 FROM gateway_sessions WHERE runtime_session_id = ?").all(id).length;
  try {
    await waitForChange(found("ses_old"), 0, 10_000);
    expect(await waitForQuiet(() => reads, 3000, 20_000)).toBeGreaterThan(0);
    // OpenCode also uses NORMAL: with FULL, Windows reports each flushed commit and hides the gap.
    writer = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
        const db = new Database(process.env.WRITER_DB);
        db.run("PRAGMA synchronous = NORMAL");
        for await (const id of console) db.run(process.env.WRITER_SQL, [id]);`,
      ],
      {
        env: { ...process.env, WRITER_DB: path, WRITER_SQL: insert },
        stdin: "pipe",
        stdout: "ignore",
        stderr: "inherit",
        windowsHide: true,
      },
    );
    for (const id of ["ses_first", "ses_second", "ses_third"]) {
      writer.stdin.write(`${id}\n`);
      writer.stdin.flush();
      await waitForChange(found(id), 0, 15_000);
      await waitForQuiet(() => reads, 3000, 20_000);
    }
    expect(writer.exitCode).toBeNull();
  } finally {
    writer?.kill();
    await writer?.exited;
    stop();
    watcher.close();
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    teardownTestApp();
    await removeTempTree(root);
  }
}, 90_000);

test.skipIf(process.platform !== "linux")(
  "should report a write to a database on an SSH host, not a read of it",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "orc-remote-watch-"));
    const path = join(root, "sessions.db");
    const setup = new Database(path);
    setup.run("PRAGMA journal_mode = WAL");
    setup.run("CREATE TABLE session (id TEXT)");
    setup.close();
    const watcher = Bun.spawn(
      ["python3", "-u", "-c", REMOTE_WATCH, JSON.stringify([path, `${path}-wal`])],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    let output = "";
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of watcher.stdout) output += decoder.decode(chunk);
    })();
    const changed = () => output.split("change").length - 1;
    const query = (mode: string, sql: string) =>
      Bun.$`python3 -c ${`import sqlite3, sys
db = sqlite3.connect(sys.argv[1], uri=True, isolation_level=None)
db.execute(sys.argv[2]).fetchall()
db.close()`} ${`file:${path}?mode=${mode}`} ${sql}`.quiet();
    try {
      await waitForChange(() => output.length, 0, 10_000);
      await query("ro", "SELECT * FROM session");
      await Bun.sleep(500);
      const settled = changed();
      await query("ro", "SELECT * FROM session");
      await Bun.sleep(500);
      expect(changed()).toBe(settled);
      await query("rw", "INSERT INTO session VALUES ('new')");
      await waitForChange(changed, settled, 10_000);
    } finally {
      watcher.stdin.end();
      await watcher.exited;
      await reading;
      await removeTempTree(root);
    }
  },
  30_000,
);

test("should name only the session whose transcript changed when its metadata does not change", async () => {
  setupTestApp();
  const root = mkdtempSync(join(tmpdir(), "orc-transcript-watch-"));
  const transcript = join(root, "transcript.jsonl");
  writeFileSync(transcript, "{}\n");
  const stop = startSessionWatcher({
    adapters: [
      {
        backend: "claude",
        minIntervalMs: 0,
        list: async () => [
          {
            backend: "claude",
            externalId: "native-unchanged",
            title: "Unchanged",
            status: "stopped",
            createdAt: new Date(0),
            lastActivityAt: new Date(0),
            transcriptPath: transcript,
          },
        ],
      },
    ],
    registryDir: root,
    liveRegistryDir: null,
  });
  const events: ResourceChange[] = [];
  let unsubscribe = (): void => {};
  try {
    for (
      let i = 0;
      i < 40 &&
      !getSqlite()
        .query("SELECT 1 FROM gateway_sessions WHERE runtime_session_id = 'native-unchanged'")
        .get();
      i++
    )
      await Bun.sleep(50);
    await Bun.sleep(300);
    unsubscribe = changes.subscribe((event) => {
      if (event.resources.some((resource) => resource.startsWith("session"))) events.push(event);
    });
    writeFileSync(join(root, "unrelated.json"), "{}");
    await Bun.sleep(800);
    expect(events).toEqual([]);
    writeFileSync(transcript, '{"message":"new output"}\n');
    await Bun.sleep(800);
    expect(events.length).toBeGreaterThan(0);
    expect(events).toContainEqual({
      resources: ["session-activity"],
      sessions: expect.arrayContaining(["native-unchanged"]),
    });
    expect(events.every((event) => event.resources[0] === "session-activity")).toBe(true);
  } finally {
    unsubscribe();
    stop();
    teardownTestApp();
    rmSync(root, { recursive: true, force: true });
  }
});

test("should name a session whose activity moved and its token count when no changed path is known", async () => {
  setupTestApp();
  const root = mkdtempSync(join(tmpdir(), "orc-activity-watch-"));

  const stop = startSessionWatcher({
    adapters: [
      {
        backend: "claude",
        minIntervalMs: 0,
        list: async () => [
          {
            backend: "claude",
            externalId: "native-moving",
            title: "Moving",
            status: "stopped",
            createdAt: new Date(0),
            lastActivityAt: new Date(Date.now() + performance.now()),
            tokensVersion: 1,
            tokens: async () => 42,
          },
        ],
      },
    ],
    registryDir: root,
    liveRegistryDir: null,
  });
  const events: ResourceChange[] = [];
  let unsubscribe = (): void => {};
  try {
    for (
      let i = 0;
      i < 40 &&
      !getSqlite()
        .query("SELECT 1 FROM gateway_sessions WHERE runtime_session_id = 'native-moving'")
        .get();
      i++
    )
      await Bun.sleep(50);
    await Bun.sleep(300);
    unsubscribe = changes.subscribe((event) => {
      if (event.resources.some((resource) => resource.startsWith("session"))) events.push(event);
    });
    writeFileSync(join(root, "unrelated.json"), "{}");
    await Bun.sleep(800);
    expect(events).toContainEqual({
      resources: ["session-activity"],
      sessions: expect.arrayContaining(["native-moving"]),
    });
    expect(events.some((event) => event.resources.includes("sessions") && !event.sessions)).toBe(
      false,
    );
    expect(
      getSqlite()
        .query<{ tokens_used: number }, [string]>(
          "SELECT tokens_used FROM gateway_sessions WHERE runtime_session_id = ?",
        )
        .get("native-moving")?.tokens_used,
    ).toBe(42);
  } finally {
    unsubscribe();
    stop();
    teardownTestApp();
    rmSync(root, { recursive: true, force: true });
  }
});

test("should report which paths changed so a pushed remote ref can be recognized", async () => {
  const root = mkdtempSync(join(tmpdir(), "orc-ref-watch-"));
  mkdirSync(join(root, ".git", "refs", "remotes", "origin"), { recursive: true });
  const seen: string[] = [];
  const stop = watchResourcePath(root, (paths) => {
    seen.push(...paths);
  });
  try {
    const ref = /(^|\/)refs\/remotes\/origin\/main$/;
    const deadline = Date.now() + 8000;
    while (!seen.some((path) => ref.test(path)) && Date.now() < deadline) {
      writeFileSync(join(root, ".git", "refs", "remotes", "origin", "main"), `${Date.now()}\n`);
      await Bun.sleep(200);
    }
    expect(seen.some((path) => ref.test(path))).toBe(true);
  } finally {
    stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("should recheck GitHub a fixed number of times after a push and restart on a new push", async () => {
  let github = 0;
  const unsubscribe = changes.subscribe((change) => {
    if (change.resources.includes("github")) github++;
  });
  try {
    scheduleGithubRechecks("checkout:test", [40, 80, 120]);
    await Bun.sleep(60);
    scheduleGithubRechecks("checkout:test", [40, 80, 120]);
    await Bun.sleep(250);
    expect(github).toBe(4);
    await Bun.sleep(150);
    expect(github).toBe(4);
  } finally {
    unsubscribe();
  }
});

test("should watch a plain folder shallowly and a Git work tree recursively", async () => {
  setupTestApp();
  const plain = mkdtempSync(join(tmpdir(), "orc-plain-watch-"));
  const repo = mkdtempSync(join(tmpdir(), "orc-repo-watch-"));
  mkdirSync(join(plain, "deep", "nested"), { recursive: true });
  mkdirSync(join(repo, "deep", "nested"), { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  let files = 0;
  const unsubscribe = changes.subscribe((change) => {
    if (change.resources.includes("files")) files++;
  });
  let release = retainChangeSources();
  try {
    await observeCheckout(LOCAL_HOST, plain);
    // Checkouts observed by earlier suites reopen here and report ready asynchronously.
    const before = await waitForQuiet(() => files);
    writeFileSync(join(plain, "deep", "direct-child.txt"), "x");
    writeFileSync(join(plain, "deep", "nested", "ignored.txt"), "x");
    await Bun.sleep(400);
    expect(files).toBe(before);
    writeFileSync(join(plain, "top.txt"), "x");
    await waitForChange(() => files, before);
    const beforeNewDirectory = await waitForQuiet(() => files);
    mkdirSync(join(plain, "visible"));
    await waitForChange(() => files, beforeNewDirectory);
    const nested = join(repo, ".orc", "worktrees", "feature");
    mkdirSync(nested, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", nested]).exitCode).toBe(0);
    const refs = join(repo, ".git", "refs", "remotes", "origin");
    mkdirSync(refs, { recursive: true });
    const beforeScan = files;
    await observeCheckout(LOCAL_HOST, repo);
    await waitForChange(() => files, beforeScan);
    await observeCheckout(LOCAL_HOST, `${repo.replaceAll("\\", "/")}/.`);
    // The initial refresh can precede native registration and queued .git changes.
    // Require a real nested write, then a quiet window before testing ignored paths.
    const registered = files;
    writeFileSync(join(repo, "deep", "nested", "ready.txt"), "ready");
    await waitForChange(() => files, registered);
    const shallow = await waitForQuiet(() => files);
    writeFileSync(join(nested, "ignored.txt"), "x");
    writeFileSync(join(repo, ".git", "objects", "ignored"), "x");
    writeFileSync(join(refs, "main.lock"), "x");
    await Bun.sleep(400);
    expect(files).toBe(shallow);
    writeFileSync(join(repo, "deep", "nested", "seen.txt"), "x");
    await waitForChange(() => files, shallow);
    const beforeDirectory = files;
    mkdirSync(join(repo, "deep", "added"));
    await waitForChange(() => files, beforeDirectory);
    const beforeRef = files;
    writeFileSync(join(refs, "main"), "a".repeat(40));
    await waitForChange(() => files, beforeRef);

    release();
    release = retainChangeSources();
    await observeCheckout(LOCAL_HOST, nested);
    const reopened = files;
    writeFileSync(join(nested, "ignored.txt"), "updated");
    await waitForChange(() => files, reopened);
  } finally {
    release();
    unsubscribe();
    teardownTestApp();
    rmSync(plain, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.platform === "linux")(
  "should keep the event loop responsive while watching and releasing a large checkout",
  async () => {
    setupTestApp();
    const repo = mkdtempSync(join(tmpdir(), "orc-large-watch-"));
    for (let index = 0; index < 1000; index++)
      mkdirSync(join(repo, `package-${index % 20}`, `folder-${index}`), { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    let files = 0;
    const unsubscribe = changes.subscribe((change) => {
      if (change.resources.includes("files")) files++;
    });
    let last = performance.now();
    let longest = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    let release = retainChangeSources();
    try {
      await observeCheckout(LOCAL_HOST, repo);
      const before = await waitForQuiet(() => files);
      writeFileSync(join(repo, "package-19", "folder-999", "seen.txt"), "x");
      await waitForChange(() => files, before);
      release();
      await Bun.sleep(50);
      release = retainChangeSources();
      expect(longest).toBeLessThan(250);
    } finally {
      release();
      clearInterval(heartbeat);
      unsubscribe();
      teardownTestApp();
      rmSync(repo, { recursive: true, force: true });
    }
  },
  30_000,
);
