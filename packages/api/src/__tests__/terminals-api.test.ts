import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { loadConfig, OrcConfigSchema, resetConfig } from "@orcai/core/config";
import { getDb, getSqlite } from "@orcai/db/client";
import { RuleStore } from "@orcai/db/rules";
import { bridge_chats, gateway_sessions } from "@orcai/db/schema";
import { z } from "zod";
import { createApp } from "../server.js";
import { LIVE_CHAT_ID } from "../session-watcher.js";
import { type TerminalInfo, TerminalManager } from "../terminals/manager.js";
import {
  getTerminalManager,
  setTerminalManager,
  terminalsAvailability,
} from "../terminals/service.js";
import type { PtyHandle, SpawnOptions } from "../terminals/spawn.js";
import {
  handleTerminalUpgrade,
  parseControl,
  type TerminalSocketData,
  terminalSocketTarget,
  terminalWebsocket,
} from "../terminals/ws.js";
import { removeTempTree, req, setupTestApp, teardownTestApp } from "./helpers.js";

class FakePty implements PtyHandle {
  pid = 7;
  written: string[] = [];
  sizes: [number, number][] = [];
  killed = 0;
  private finish!: (code: number | null) => void;
  exited = new Promise<number | null>((resolve) => {
    this.finish = resolve;
  });

  constructor(
    readonly argv: string[],
    readonly options: SpawnOptions,
  ) {}

  write(data: string | Uint8Array) {
    this.written.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killed++;
    this.finish(137);
  }
  emit(text: string) {
    this.options.onData(new TextEncoder().encode(text));
  }
}

const ptys: FakePty[] = [];
const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-terminals-")));
const binDir = join(root, "bin");
const originalPath = process.env.PATH;
const originalSshHost = process.env.ORC_SSH_HOST;
let app: ReturnType<typeof createApp>;

function installFakeBinary(name: string, exitCode = 0) {
  const file = join(binDir, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    file,
    process.platform === "win32"
      ? `@echo off\r\nexit /b ${exitCode}\r\n`
      : `#!/bin/sh\nexit ${exitCode}\n`,
  );
  if (process.platform !== "win32") chmodSync(file, 0o755);
}

async function seedLive(
  id: string,
  over: Partial<typeof gateway_sessions.$inferInsert> = {},
): Promise<void> {
  await getDb()
    .insert(gateway_sessions)
    .values({
      id,
      chat_id: LIVE_CHAT_ID,
      backend: "claude",
      mode: "live",
      runtime_session_id: `sess-${id}`,
      cwd: root,
      title: `title ${id}`,
      ...over,
    });
}

beforeAll(async () => {
  process.env.ORC_TERMINALS_ENABLED = "1";
  resetConfig();
  app = setupTestApp();
  resetConfig();
  require("node:fs").mkdirSync(binDir, { recursive: true });
  installFakeBinary("claude");
  installFakeBinary("codex");
  installFakeBinary("opencode");
  // The remote-unavailable case must not depend on real DNS or SSH timing.
  installFakeBinary("ssh", 255);
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  await getDb()
    .insert(bridge_chats)
    .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: "live" })
    .onConflictDoNothing();
  setTerminalManager(
    new TerminalManager({
      spawn: (argv, options) => {
        const pty = new FakePty(argv, options);
        ptys.push(pty);
        return pty;
      },
      env: { PATH: "/bin" },
      max: 8,
      scrollbackBytes: 4096,
    }),
  );
});

afterAll(async () => {
  getTerminalManager().shutdown();
  setTerminalManager(null);
  process.env.PATH = originalPath;
  delete process.env.ORC_TERMINALS_ENABLED;
  teardownTestApp();
  resetConfig();
  // Executed probe binaries can keep Windows handles open past exit under
  // load; Bun ignores rmSync maxRetries, so retry EBUSY explicitly.
  await removeTempTree(root);
});

describe("per-terminal hosts", () => {
  afterEach(() => {
    if (originalSshHost === undefined) delete process.env.ORC_SSH_HOST;
    else process.env.ORC_SSH_HOST = originalSshHost;
    resetConfig();
  });
  test("should not inspect another host's recorded session folders in the local checkout registry", async () => {
    const remoteFolder = "/remote-only/checkout/host-registry-regression";
    await seedLive("host-registry-regression", { cwd: remoteFolder, execution_host: "other-host" });
    const response = await req(app, "GET", "/git/registry");
    expect(response.status).toBe(200);
    const result = await response.json<{ errors: { cwd: string }[] }>();
    expect(result.errors.some((error) => error.cwd === remoteFolder)).toBe(false);
  });

  test("should keep explicit local launches and folder queries local despite the global SSH default", async () => {
    const previous = process.env.ORC_SSH_HOST;
    process.env.ORC_SSH_HOST = "unreachable-default-for-host-test";
    resetConfig();
    let id: string | undefined;
    try {
      const listed = await req(app, "GET", "/terminals?host=");
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ ready: true, host: null });
      const remote = await req(app, "GET", "/terminals?host=unreachable-default-for-host-test");
      expect(remote.status).toBe(200);
      const unreachable = await remote.json();
      expect(unreachable).toMatchObject({
        ready: false,
        host: "unreachable-default-for-host-test",
        launchers: [],
      });
      expect(unreachable.reason).not.toContain("Windows does not support");
      const browsed = await req(
        app,
        "GET",
        `/terminals/browse?host=&path=${encodeURIComponent(root)}`,
      );
      expect(browsed.status).toBe(200);
      expect(await browsed.json()).toMatchObject({ host: null, path: root });
      const worktrees = await req(
        app,
        "GET",
        `/git/worktrees?host=&cwd=${encodeURIComponent(root)}`,
      );
      expect(worktrees.status).toBe(200);
      const created = await req(app, "POST", "/terminals", {
        kind: "shell",
        host: null,
        cwd: root,
      });
      expect(created.status).toBe(201);
      const terminal = await created.json<TerminalInfo>();
      id = terminal.id;
      expect(terminal.host).toBeNull();
      expect(terminal.cwd).toBe(root);
      expect(loadConfig().ssh.host).toBe("unreachable-default-for-host-test");
    } finally {
      if (id) getTerminalManager().remove(id);
      if (previous === undefined) delete process.env.ORC_SSH_HOST;
      else process.env.ORC_SSH_HOST = previous;
      resetConfig();
    }
  });

  test("should reject malformed and unconfigured host selections before spawning", async () => {
    const before = ptys.length;
    for (const host of ["-option", "server;echo injected", "unconfigured-test-host-928391"]) {
      expect((await req(app, "POST", "/terminals", { kind: "shell", host })).status).toBe(400);
      expect((await req(app, "GET", `/terminals?host=${encodeURIComponent(host)}`)).status).toBe(
        400,
      );
      expect(
        (await req(app, "GET", `/terminals/browse?host=${encodeURIComponent(host)}`)).status,
      ).toBe(400);
      expect(
        (
          await req(
            app,
            "GET",
            `/git/worktrees?host=${encodeURIComponent(host)}&cwd=${encodeURIComponent(root)}`,
          )
        ).status,
      ).toBe(400);
    }
    expect(ptys).toHaveLength(before);
  });

  test("browse filters before paging and keeps folders beyond the first thousand reachable", async () => {
    const parent = join(root, "large-listing");
    mkdirSync(parent);
    for (let i = 0; i < 1001; i++) mkdirSync(join(parent, `project-${String(i).padStart(4, "0")}`));
    mkdirSync(join(parent, ".hidden"));
    writeFileSync(join(parent, "project-file"), "");
    const url = `/terminals/browse?host=&path=${encodeURIComponent(parent)}`;
    const first = await (await req(app, "GET", url)).json<{
      directories: string[];
      total: number;
    }>();
    expect(first.total).toBe(1001);
    expect(first.directories).toHaveLength(1000);
    expect(first.directories.at(-1)).toBe("project-0999");
    expect(await (await req(app, "GET", `${url}&offset=1000`)).json()).toMatchObject({
      total: 1001,
      directories: ["project-1000"],
    });
    expect(await (await req(app, "GET", `${url}&filter=JECT-1000`)).json()).toMatchObject({
      total: 1,
      directories: ["project-1000"],
    });
    for (const invalid of ["offset=-1", "offset=0.5", "offset=abc", `filter=${"a".repeat(256)}`])
      expect((await req(app, "GET", `${url}&${invalid}`)).status).toBe(400);
  });

  test("should create one new folder in the browsed folder and reject bad names and duplicates", async () => {
    const parent = join(root, "new-folder-parent");
    mkdirSync(parent, { recursive: true });
    const created = await req(app, "POST", "/terminals/browse/folders", {
      host: null,
      parent,
      name: " reports ",
    });
    expect(created.status).toBe(201);
    expect(await created.json<{ path: string }>()).toEqual({ path: join(parent, "reports") });
    expect(existsSync(join(parent, "reports"))).toBe(true);
    const listed = await req(
      app,
      "GET",
      `/terminals/browse?host=&path=${encodeURIComponent(parent)}`,
    );
    expect((await listed.json<{ directories: string[] }>()).directories).toContain("reports");
    const create = (name: string) =>
      req(app, "POST", "/terminals/browse/folders", { host: null, parent, name });
    expect((await create("reports")).status).toBe(409);
    for (const name of ["..", "a/b", "a\\b"]) expect((await create(name)).status).toBe(400);
    expect(existsSync(join(root, "b"))).toBe(false);
  });

  test("should reject overriding a resumed session's saved host", async () => {
    const response = await req(app, "POST", "/terminals", {
      kind: "claude",
      live_session_id: "host-resume",
      host: null,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "A resumed session keeps its own host" });
  });
});

describe("terminal rename", () => {
  test("should rename without restarting and reject invalid or unauthorized updates", async () => {
    const manager = getTerminalManager();
    const terminal = manager.create({
      launch: { kind: "shell", argv: ["shell"], cwd: root, resume: false },
    });
    const pty = ptys[ptys.length - 1];
    if (!pty) throw new Error("Expected a spawned terminal");
    const path = `/terminals/${terminal.id}`;
    const response = await req(app, "PATCH", path, { name: "  Friendly session ✨  " });
    expect(response.status).toBe(200);
    const renamed = await response.json<TerminalInfo>();
    expect(renamed).toEqual({ ...terminal, name: "Friendly session ✨" });
    expect(manager.list().find((item) => item.id === terminal.id)?.name).toBe(
      "Friendly session ✨",
    );
    expect(pty.killed).toBe(0);
    for (const body of [
      { name: "  " },
      { name: "x".repeat(121) },
      {},
      { name: 42 },
      { name: "ok", cwd: root },
    ]) {
      expect((await req(app, "PATCH", path, body)).status).toBe(400);
    }
    expect(
      (await req(app, "PATCH", path, { name: "Denied" }, { Authorization: "Bearer invalid" }))
        .status,
    ).toBe(401);
    expect((await req(app, "PATCH", "/terminals/missing", { name: "Missing" })).status).toBe(404);
    expect(manager.get(terminal.id).name).toBe("Friendly session ✨");
    manager.stop(terminal.id);
    await Promise.resolve();
    expect((await req(app, "PATCH", path, { name: "Finished session" })).status).toBe(200);
  });
});

describe("availability", () => {
  test("should be on by default with or without an API secret", () => {
    expect(OrcConfigSchema.parse({}).terminals.enabled).toBe(true);
    const noSecret = terminalsAvailability(OrcConfigSchema.parse({}));
    expect(noSecret).toEqual({ ready: true, reason: null });
    const ok = terminalsAvailability(OrcConfigSchema.parse({ api: { secret: "s" } }));
    expect(ok).toEqual({
      ready: true,
      reason: null,
    });
  });

  test("should follow open mode regardless of host or the legacy opt-in flag", () => {
    for (const host of ["127.0.0.1", "::1", "localhost", "0.0.0.0"]) {
      for (const allow_without_secret of [true, false]) {
        expect(
          terminalsAvailability(
            OrcConfigSchema.parse({ api: { host }, terminals: { allow_without_secret } }),
            "1.4.2",
          ),
        ).toEqual({ ready: true, reason: null });
      }
    }
  });

  test("can be switched off", () => {
    const off = terminalsAvailability(
      OrcConfigSchema.parse({
        terminals: { enabled: false },
        api: { secret: "s" },
      }),
    );
    expect(off.ready).toBe(false);
    expect(off.reason).toContain("disabled");
  });

  test("needs a Bun that can attach a PTY", () => {
    const config = OrcConfigSchema.parse({ api: { secret: "s" } });
    expect(terminalsAvailability(config, "1.2.21")).toMatchObject({
      ready: false,
    });
    expect(terminalsAvailability(config, "1.2.21").reason).toContain("1.4.2");
    expect(terminalsAvailability(config, "1.4.2").ready).toBe(true);
    expect(terminalsAvailability(config, "1.5.0").ready).toBe(true);
  });

  test("the HTTP routes need the bearer secret like every other route", async () => {
    const res = await app.request("/api/terminals");
    expect(res.status).toBe(401);
    expect((await app.request("/api/agent-setups")).status).toBe(401);
  });
});

describe("POST /terminals", () => {
  test("should launch a shell and mint its socket ticket without a bearer token in open mode", async () => {
    try {
      process.env.ORC_API_SECRET = "";
      process.env.ORC_TERMINALS_ALLOW_WITHOUT_SECRET = "0";
      resetConfig();
      const openApp = createApp();
      const created = await openApp.request("/api/terminals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "shell", cwd: root }),
      });
      expect(created.status).toBe(201);
      const terminal = z.object({ id: z.string() }).parse(await created.json());
      expect(
        (await openApp.request(`/api/terminals/${terminal.id}/ticket`, { method: "POST" })).status,
      ).toBe(200);
      getTerminalManager().stop(terminal.id);
    } finally {
      process.env.ORC_API_SECRET = "test-secret";
      delete process.env.ORC_TERMINALS_ALLOW_WITHOUT_SECRET;
      resetConfig();
    }
  });
  test("protected workspaces refuse fresh, resumed and packaged agents but permit human shells", async () => {
    const fresh = await req(app, "POST", "/terminals", {
      kind: "claude",
      cwd: root,
    });
    expect(fresh.status).toBe(201);
    const terminal = await fresh.json();
    await seedLive("live-protected-existing", { pid: terminal.pid });
    getTerminalManager().linkLiveSession({
      id: "live-protected-existing",
      pid: terminal.pid,
      backend: "claude",
      createdAt: new Date(terminal.created_at),
      host: null,
    });
    await seedLive("live-protected-resume");
    await seedLive("live-protected-link", {
      pid: terminal.pid,
      cwd: tmpdir(),
      status: "idle",
    });
    const store = new RuleStore(getSqlite());
    const revision = store.activate(
      {
        workspace: root,
        project_id: null,
        rules: [
          {
            id: "files",
            kind: "event",
            enabled: true,
            reason: "Protect fixture",
            scope: { agents: "all", events: ["pre_tool"] },
            filter: {
              match: "all",
              conditions: [{ predicate: { field: "tool", operator: "in", value: ["Bash"] } }],
            },
            target: { type: "block" },
          },
        ],
      },
      null,
      "Protect isolated terminal fixture",
    );
    loadConfig({ rules: { enabled: true, retention_days: 30, max_decision_rows: 200_000 } });
    try {
      const before = ptys.length;
      for (const body of [
        { kind: "claude", cwd: root },
        { live_session_id: "live-protected-resume" },
        { live_session_id: "live-protected-existing" },
        { live_session_id: "live-protected-link" },
        {
          kind: "claude",
          setup: {
            name: "guarded",
            packages: ["not-imported"],
            backend: "claude",
            tool: "apm",
            cwd: root,
            prompt: "",
          },
        },
      ]) {
        const response = await req(app, "POST", "/terminals", body);
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("unverified hook coverage");
      }
      expect(ptys.length).toBe(before);
      expect(getTerminalManager().findByLiveSession("live-protected-link")).toBeNull();
      const shell = await req(app, "POST", "/terminals", {
        kind: "shell",
        cwd: root,
      });
      expect(shell.status).toBe(201);
      await req(app, "DELETE", `/terminals/${(await shell.json()).id}`);
    } finally {
      store.revert(revision.id, "End isolated terminal fixture");
      loadConfig({ rules: { enabled: false, retention_days: 30, max_decision_rows: 200_000 } });
      await req(app, "DELETE", `/terminals/${terminal.id}`);
    }
  });
  test("a revision whose rules are all disabled does not block agent terminals", async () => {
    const store = new RuleStore(getSqlite());
    const revision = store.activate(
      {
        workspace: root,
        project_id: null,
        rules: [
          {
            id: "dormant",
            kind: "event",
            enabled: false,
            reason: "Dormant fixture",
            scope: { agents: "all", events: ["pre_tool"] },
            filter: {
              match: "all",
              conditions: [{ predicate: { field: "tool", operator: "in", value: ["Bash"] } }],
            },
            target: { type: "block" },
          },
        ],
      },
      store.history(root).find((revision) => revision.current)?.id ?? null,
      "Dormant terminal fixture",
    );
    loadConfig({ rules: { enabled: true, retention_days: 30, max_decision_rows: 200_000 } });
    try {
      const res = await req(app, "POST", "/terminals", { kind: "claude", cwd: root });
      expect(res.status).toBe(201);
      await req(app, "DELETE", `/terminals/${(await res.json()).id}`);
    } finally {
      store.revert(revision.id, "End dormant terminal fixture");
      loadConfig({ rules: { enabled: false, retention_days: 30, max_decision_rows: 200_000 } });
    }
  });
  test("rejects unknown package configuration before spawning a PTY", async () => {
    const count = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      kind: "claude",
      setup: {
        name: "missing-package",
        packages: ["never-imported-package"],
        backend: "claude",
        tool: "apm",
        cwd: root,
        prompt: "",
      },
    });
    expect(res.status).toBe(404);
    expect(ptys.length).toBe(count);
  });
  test("starts a plain shell in a directory", async () => {
    const res = await req(app, "POST", "/terminals", {
      kind: "shell",
      cwd: root,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ kind: "shell", cwd: root, status: "running" });
    await req(app, "DELETE", `/terminals/${body.id}`);
  });

  test("starts in the project's folder when only the project is given", async () => {
    const scope = join(root, "project-default");
    mkdirSync(scope, { recursive: true });
    const project = await (
      await req(app, "POST", "/projects", { name: "terminal-default", scope })
    ).json();
    const res = await req(app, "POST", "/terminals", { kind: "shell", project_id: project.id });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ cwd: scope, project_id: project.id });
    await req(app, "DELETE", `/terminals/${body.id}`);
  });

  test("rejects a cwd that is not a directory", async () => {
    const res = await req(app, "POST", "/terminals", {
      kind: "shell",
      cwd: join(root, "nope"),
    });
    expect(res.status).toBe(400);
  });

  test("rejects an unknown kind", async () => {
    const res = await req(app, "POST", "/terminals", { kind: "rm -rf" });
    expect(res.status).toBe(400);
  });

  test("an unknown live session is 404 and nothing is spawned", async () => {
    const before = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "does-not-exist",
    });
    expect(res.status).toBe(404);
    expect(ptys.length).toBe(before);
  });

  test("an agent with no resume command is rejected", async () => {
    await seedLive("live-cursor", { backend: "cursor" });
    const before = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-cursor",
    });
    expect(res.status).toBe(400);
    expect(ptys.length).toBe(before);
  });

  test("a live session without an agent session id is rejected", async () => {
    await seedLive("live-noid", { runtime_session_id: null });
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-noid",
    });
    expect(res.status).toBe(400);
  });

  test("a malformed agent session id never reaches spawn", async () => {
    await seedLive("live-bad", { runtime_session_id: "x; rm -rf /" });
    const before = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-bad",
    });
    expect(res.status).toBe(400);
    expect(ptys.length).toBe(before);
  });

  test("resumes claude with server-built argv and the session cwd, and reattaches on repeat", async () => {
    await seedLive("live-ok");
    const first = await req(app, "POST", "/terminals", {
      live_session_id: "live-ok",
    });
    expect(first.status).toBe(201);
    const info = await first.json();
    const pty = ptys.at(-1);
    expect(pty?.argv.slice(1, 3)).toEqual(["--resume", "sess-live-ok"]);
    expect(pty?.argv[0]).toContain("claude");
    expect(pty?.options.cwd).toBe(root);
    expect(info.live_session_id).toBe("live-ok");

    const spawned = ptys.length;
    const again = await req(app, "POST", "/terminals", {
      live_session_id: "live-ok",
    });
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(info.id);
    expect(ptys.length).toBe(spawned);
    await req(app, "DELETE", `/terminals/${info.id}`);
  });

  test("resumes codex with the resume subcommand", async () => {
    await seedLive("live-codex", { backend: "codex" });
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-codex",
    });
    expect(res.status).toBe(201);
    expect(ptys.at(-1)?.argv.slice(1)).toEqual(["resume", "sess-live-codex"]);
    await req(app, "DELETE", `/terminals/${(await res.json()).id}`);
  });

  test("forks claude into a new terminal without claiming the source session", async () => {
    await seedLive("live-fork", { title: "original work" });
    const forked = await req(app, "POST", "/terminals", {
      live_session_id: "live-fork",
      fork: true,
    });
    expect(forked.status).toBe(201);
    const info = await forked.json();
    expect(ptys.at(-1)?.argv.slice(1, 4)).toEqual(["--resume", "sess-live-fork", "--fork-session"]);
    expect(info.live_session_id).toBeNull();
    expect(info.name).toBe("original work (fork)");
    expect(getTerminalManager().findByLiveSession("live-fork")).toBeNull();

    const resumed = await req(app, "POST", "/terminals", {
      live_session_id: "live-fork",
    });
    expect(resumed.status).toBe(201);
    const resumeInfo = await resumed.json();
    expect(resumeInfo.id).not.toBe(info.id);
    expect(resumeInfo.live_session_id).toBe("live-fork");
    expect(ptys.at(-1)?.argv.slice(1, 3)).toEqual(["--resume", "sess-live-fork"]);

    await req(app, "DELETE", `/terminals/${info.id}`);
    await req(app, "DELETE", `/terminals/${resumeInfo.id}`);
  });

  test("a backend without a CLI fork is refused before spawning", async () => {
    await seedLive("live-fork-codex", { backend: "codex" });
    const before = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-fork-codex",
      fork: true,
    });
    expect(res.status).toBe(400);
    expect(ptys.length).toBe(before);
  });

  test("a fork flag without a source session is refused", async () => {
    expect((await req(app, "POST", "/terminals", { kind: "claude", fork: true })).status).toBe(400);
  });
});

test("should reopen a fresh agent terminal without spawning a resume", async () => {
  const created = await (
    await req(app, "POST", "/terminals", { kind: "claude", cwd: root })
  ).json();
  expect(created.live_session_id).toBeNull();
  await seedLive("live-fresh", {
    pid: created.pid,
    status: "idle",
    created_at: new Date(Date.parse(created.created_at) + 1),
  });
  const before = ptys.length;
  const response = await req(app, "POST", "/terminals", {
    live_session_id: "live-fresh",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    id: created.id,
    live_session_id: "live-fresh",
  });
  expect(ptys.length).toBe(before);
  expect(getTerminalManager().findByLiveSession("live-fresh")?.id).toBe(created.id);
  await req(app, "DELETE", `/terminals/${created.id}`);
});

describe("GET /terminals and tickets", () => {
  test("lists launchers and running terminals", async () => {
    const created = await (await req(app, "POST", "/terminals", { kind: "shell" })).json();
    const body = await (await req(app, "GET", "/terminals")).json();
    expect(body).toMatchObject({ enabled: true, ready: true, reason: null });
    expect(body.launchers).toContain("shell");
    expect(body.terminals.map((t: { id: string }) => t.id)).toContain(created.id);
    await req(app, "DELETE", `/terminals/${created.id}`);
  });

  test("a ticket is minted per terminal and unknown terminals are 404", async () => {
    const created = await (await req(app, "POST", "/terminals", { kind: "shell" })).json();
    const res = await req(app, "POST", `/terminals/${created.id}/ticket`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ticket.length).toBeGreaterThanOrEqual(32);
    expect(body.expires_in).toBeGreaterThan(0);
    expect((await req(app, "POST", "/terminals/nope/ticket")).status).toBe(404);
    await req(app, "DELETE", `/terminals/${created.id}`);
  });

  test("audits terminal creation and removal without the launch command", async () => {
    const created = await (
      await req(app, "POST", "/terminals", { kind: "shell" }, { "X-Orc-Actor-Name": "audit-agent" })
    ).json();
    await req(app, "DELETE", `/terminals/${created.id}`);
    const rows = getSqlite()
      .query<{ action: string; actor: string; snapshot: string }, [string]>(
        "SELECT a.action, a.actor, a.snapshot FROM audit_log a, json_each(a.subject_ids) s WHERE s.value=? ORDER BY a.rowid",
      )
      .all(created.id);
    expect(rows.map((row) => row.action)).toEqual(["terminal.created", "terminal.removed"]);
    expect(rows[0]?.actor).toBe("audit-agent");
    expect(JSON.parse(rows[0]?.snapshot ?? "{}")).toMatchObject({ kind: "shell" });
  });

  test("delete kills the process", async () => {
    const created = await (await req(app, "POST", "/terminals", { kind: "shell" })).json();
    const pty = ptys.at(-1);
    expect((await req(app, "DELETE", `/terminals/${created.id}`)).status).toBe(204);
    expect(pty?.killed).toBe(1);
    expect((await req(app, "GET", `/terminals/${created.id}`)).status).toBe(404);
  });
});

describe("control frame parsing", () => {
  test("only an exact resize or stop object is a control frame", () => {
    expect(parseControl('{"type":"resize","cols":100,"rows":30}')).toEqual({
      type: "resize",
      cols: 100,
      rows: 30,
    });
    expect(parseControl('{"type":"stop"}')).toEqual({ type: "stop" });
    expect(parseControl('{"type":"ping"}')).toEqual({ type: "ping" });
    expect(parseControl('{"type":"reply","data":"\\u001b[1;1R"}')).toEqual({
      type: "reply",
      data: "\x1b[1;1R",
    });
  });

  test.each([
    "ls -la",
    "{",
    "null",
    '{"type":"resize","cols":"100","rows":30}',
    '{"type":"resize","cols":1,"rows":30}',
    '{"type":"resize","cols":100,"rows":9999}',
    '{"type":"resize","cols":100.5,"rows":30}',
    '{"type":"resize","cols":100,"rows":30,"x":1}',
    '{"type":"stop","force":true}',
    '{"type":"other"}',
    '{"type":"ping","x":1}',
    '{"type":"reply"}',
    '{"type":"reply","data":""}',
    '{"type":"reply","data":1}',
    `{"type":"reply","data":"${"x".repeat(4097)}"}`,
  ])("is not a control frame: %s", (text) => {
    expect(parseControl(text)).toBeNull();
  });

  test("socket path accepts the prefixed and proxied forms only", () => {
    expect(terminalSocketTarget("/api/terminals/abc/ws")).toBe("abc");
    expect(terminalSocketTarget("/terminals/abc/ws")).toBe("abc");
    expect(terminalSocketTarget("/api/terminals/abc/ticket")).toBeNull();
    expect(terminalSocketTarget("/api/terminals/a/b/ws")).toBeNull();
  });
});

describe("terminal WebSocket", () => {
  let server: ReturnType<typeof Bun.serve<TerminalSocketData>>;

  beforeAll(() => {
    server = Bun.serve<TerminalSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, srv) {
        const handled = handleTerminalUpgrade(request, srv);
        return handled === null ? new Response("not found", { status: 404 }) : handled;
      },
      websocket: terminalWebsocket,
    });
  });

  afterAll(() => {
    server.stop(true);
  });

  function connect(id: string, ticket: string, since?: number) {
    const query = since === undefined ? "" : `&since=${since}`;
    const ws = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/terminals/${id}/ws?ticket=${ticket}${query}`,
    );
    ws.binaryType = "arraybuffer";
    const binary: string[] = [];
    const text: string[] = [];
    const errors: string[] = [];
    ws.onmessage = (e) => {
      if (typeof e.data === "string") text.push(e.data);
      else binary.push(new TextDecoder().decode(e.data as ArrayBuffer));
    };
    const opened = new Promise<boolean>((resolve) => {
      ws.onopen = () => resolve(true);
      ws.onerror = (event) => {
        errors.push(event.message);
        resolve(false);
      };
    });
    const closed = new Promise<void>((resolve) => {
      ws.onclose = () => resolve();
    });
    return { ws, binary, text, errors, opened, closed };
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };

  test("rejects a missing, wrong, reused or cross-terminal ticket", async () => {
    const manager = getTerminalManager();
    const a = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const b = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    expect(await connect(a.id, "").opened).toBe(false);
    expect(await connect(a.id, "bogus").opened).toBe(false);
    const forB = manager.mintTicket(b.id).ticket;
    expect(await connect(a.id, forB).opened).toBe(false);
    const once = manager.mintTicket(a.id).ticket;
    const first = connect(a.id, once);
    expect(await first.opened).toBe(true);
    first.ws.close();
    expect(await connect(a.id, once).opened).toBe(false);
    manager.remove(a.id);
    manager.remove(b.id);
  });

  test("input, resize, detach-without-kill, reattach with scrollback, then stop", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const pty = ptys.at(-1) as FakePty;

    const one = connect(info.id, manager.mintTicket(info.id).ticket);
    expect(await one.opened).toBe(true);
    await until(() => one.text.includes('{"type":"replay-end"}'));
    pty.emit("prompt> ");
    await until(() => one.binary.join("") === "prompt> ");
    expect(one.text.map((frame) => JSON.parse(frame))).toEqual([
      { type: "replay", start: 0, reset: true },
      { type: "replay-end" },
    ]);

    // Keystrokes are binary frames; text frames are control messages only.
    one.ws.send(new TextEncoder().encode("ls\r"));
    one.ws.send('{"type":"resize","cols":90,"rows":25}');
    await until(() => pty.written.length === 1 && pty.sizes.length === 1);
    expect(pty.written).toEqual(["ls\r"]);
    expect(pty.sizes).toEqual([[90, 25]]);

    // Typed text that looks like JSON is input when binary, and never a control message.
    const lookalike = '{"type":"stop"}';
    one.ws.send(new TextEncoder().encode(lookalike));
    await until(() => pty.written.length === 2);
    expect(pty.written[1]).toBe(lookalike);
    expect(pty.killed).toBe(0);

    // A text frame that is not a control message is dropped, not written to the shell.
    one.ws.send("ls -la\r");
    one.ws.send('{"type":"resize","cols":"wide","rows":25}');
    // A pong confirms the server has processed both preceding frames.
    one.ws.send('{"type":"ping"}');
    await until(() => one.text.includes('{"type":"pong"}'));
    expect(pty.written).toHaveLength(2);
    expect(pty.sizes).toEqual([[90, 25]]);

    one.ws.close();
    await one.closed;
    expect(pty.killed).toBe(0);
    expect(manager.get(info.id).status).toBe("running");

    pty.emit("while away");
    const two = connect(info.id, manager.mintTicket(info.id).ticket);
    expect({ opened: await two.opened, errors: two.errors }).toEqual({ opened: true, errors: [] });
    await until(() => two.binary.join("") === "prompt> while away");
    // The scrollback is marked as history, so the client can mute terminal replies to it.
    await until(() => two.text.length > 1);
    expect(JSON.parse(two.text[1] as string)).toEqual({ type: "replay-end" });

    two.ws.send('{"type":"stop"}');
    await until(() => two.text.length > 2);
    expect(JSON.parse(two.text[2] as string)).toEqual({
      type: "exit",
      code: 137,
    });
    expect(pty.killed).toBe(1);
    expect(manager.get(info.id).status).toBe("exited");
    two.ws.close();
    manager.remove(info.id);
  });

  test("a reconnect from a retained revision receives only the bytes it missed", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const pty = ptys.at(-1) as FakePty;
    pty.emit("seen ");
    const one = connect(info.id, manager.mintTicket(info.id).ticket);
    expect(await one.opened).toBe(true);
    await until(() => one.binary.join("") === "seen ");
    one.ws.close();
    await one.closed;
    pty.emit("missed");
    const two = connect(info.id, manager.mintTicket(info.id).ticket, 5);
    expect(await two.opened).toBe(true);
    await until(() => two.text.length === 2);
    expect(two.binary.join("")).toBe("missed");
    expect(JSON.parse(two.text[0] as string)).toEqual({ type: "replay", start: 5, reset: false });
    two.ws.close();
    manager.remove(info.id);
  });

  test("one viewer answers terminal queries until it detaches, and a ping gets a pong", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const pty = ptys.at(-1) as FakePty;
    const one = connect(info.id, manager.mintTicket(info.id).ticket);
    const two = connect(info.id, manager.mintTicket(info.id).ticket);
    expect(await one.opened).toBe(true);
    expect(await two.opened).toBe(true);
    await until(() => one.text.length === 2 && two.text.length === 2);
    const reply = (ws: WebSocket, data: string) => ws.send(JSON.stringify({ type: "reply", data }));
    reply(two.ws, "two-first");
    reply(one.ws, "one-ignored");
    reply(two.ws, "two-again");
    await until(() => pty.written.length === 2);
    two.ws.close();
    await two.closed;
    await new Promise((r) => setTimeout(r, 30));
    reply(one.ws, "one-now");
    await until(() => pty.written.length === 3);
    expect(pty.written).toEqual(["two-first", "two-again", "one-now"]);
    one.ws.send('{"type":"ping"}');
    await until(() => one.text.includes('{"type":"pong"}'));
    one.ws.close();
    manager.remove(info.id);
  });

  function slowViewer(terminalId: string) {
    const frames: string[] = [];
    const state = { buffered: 0 };
    const data: TerminalSocketData = { terminalId, since: null, sent: 0, lagging: false };
    const ws = {
      data,
      getBufferedAmount: () => state.buffered,
      sendBinary: (bytes: Uint8Array) => {
        frames.push(new TextDecoder().decode(bytes));
        return bytes.length;
      },
      send: (text: string) => {
        frames.push(text);
        return text.length;
      },
      close: () => {},
    } as unknown as Parameters<NonNullable<typeof terminalWebsocket.open>>[0];
    terminalWebsocket.open?.(ws);
    return { ws, data, frames, state };
  }

  test("a viewer that falls behind skips live output and catches up with only what it missed", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const pty = ptys.at(-1) as FakePty;
    const viewer = slowViewer(info.id);
    pty.emit("one");
    viewer.state.buffered = 8 * 1024 * 1024;
    pty.emit("x".repeat(70_000));
    pty.emit("tail");
    manager.stop(info.id);
    await new Promise((r) => setTimeout(r, 0));
    expect(viewer.frames).toEqual([
      '{"type":"replay","start":0,"reset":true}',
      '{"type":"replay-end"}',
      "one",
    ]);
    expect(viewer.data.lagging).toBe(true);
    viewer.state.buffered = 0;
    terminalWebsocket.drain?.(viewer.ws);
    expect(viewer.frames.slice(3)).toEqual([
      '{"type":"replay","start":70003,"reset":true}',
      "tail",
      '{"type":"replay-end"}',
      '{"type":"exit","code":137}',
    ]);
    expect(viewer.data).toMatchObject({ lagging: false, sent: 70_007 });
    terminalWebsocket.close?.(viewer.ws, 1000, "");
    manager.remove(info.id);
  });

  test("a lagging viewer whose missed bytes are retained gets exactly those bytes", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const pty = ptys.at(-1) as FakePty;
    const viewer = slowViewer(info.id);
    pty.emit("one");
    viewer.state.buffered = 8 * 1024 * 1024;
    pty.emit("two");
    pty.emit("three");
    await new Promise((r) => setTimeout(r, 20));
    expect(viewer.frames).toHaveLength(3);
    viewer.state.buffered = 0;
    terminalWebsocket.drain?.(viewer.ws);
    expect(viewer.frames.slice(3)).toEqual([
      '{"type":"replay","start":3,"reset":false}',
      "twothree",
      '{"type":"replay-end"}',
    ]);
    pty.emit("live");
    await until(() => viewer.frames.length > 6);
    expect(viewer.frames.at(-1)).toBe("live");
    terminalWebsocket.close?.(viewer.ws, 1000, "");
    manager.remove(info.id);
  });

  test("removing a terminal closes its sockets", async () => {
    const manager = getTerminalManager();
    const info = manager.create({
      launch: { kind: "shell", argv: ["sh"], cwd: undefined, resume: false },
    });
    const one = connect(info.id, manager.mintTicket(info.id).ticket);
    expect(await one.opened).toBe(true);
    manager.remove(info.id);
    await Promise.race([
      one.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("socket stayed open")), 2000)),
    ]);
  });
});

describe("worktree terminals and /git/worktrees", () => {
  const repo = join(root, "wtrepo");
  const plain = join(root, "wtplain");
  const worktrees = join(repo, ".orc", "worktrees");

  async function git(args: string[], cwd: string): Promise<string> {
    const proc = Bun.spawn(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out;
  }

  const listing = (cwd: string) => req(app, "GET", `/git/worktrees?cwd=${encodeURIComponent(cwd)}`);

  beforeAll(async () => {
    mkdirSync(repo);
    mkdirSync(plain);
    await git(["init", "-b", "main"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await git(["config", "user.name", "test"], repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    await git(["add", "README.md"], repo);
    await git(["commit", "-m", "init"], repo);
  });

  test("a shell never gets a worktree", async () => {
    const before = ptys.length;
    const res = await req(app, "POST", "/terminals", {
      kind: "shell",
      cwd: repo,
      worktree: true,
    });
    expect(res.status).toBe(400);
    expect(ptys.length).toBe(before);
    expect(existsSync(worktrees)).toBe(false);
  });

  test("a resumed session cannot ask for a worktree", async () => {
    await seedLive("live-wt");
    const res = await req(app, "POST", "/terminals", {
      live_session_id: "live-wt",
      worktree: true,
    });
    expect(res.status).toBe(400);
  });

  test("an agent in a plain folder starts there without a worktree", async () => {
    const res = await req(app, "POST", "/terminals", {
      kind: "claude",
      cwd: plain,
      worktree: true,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.cwd).toBe(plain);
    await req(app, "DELETE", `/terminals/${body.id}`);
  });

  test("an agent in a repo starts in a new worktree that outlives the terminal", async () => {
    const res = await req(app, "POST", "/terminals", {
      kind: "claude",
      cwd: join(repo),
      worktree: true,
    });
    expect(res.status).toBe(201);
    const terminal = await res.json();
    expect(dirname(terminal.cwd)).toBe(worktrees);
    const id = terminal.cwd.slice(worktrees.length + 1);
    expect(terminal.name).toBe(`wtrepo ${id.slice(-6).toLowerCase()}`);
    expect((await git(["branch", "--show-current"], terminal.cwd)).trim()).toBe(`orc/${id}`);

    const list = await listing(repo);
    expect(list.status).toBe(200);
    const { root: repoRoot, worktrees: rows } = await list.json();
    expect(repoRoot).toBe(repo);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      path: repo,
      main: true,
      branch: "main",
      dirty: false,
    });
    expect(rows[1]).toMatchObject({
      path: terminal.cwd,
      main: false,
      branch: `orc/${id}`,
    });

    const busy = await req(app, "POST", "/git/worktrees/remove", {
      cwd: repo,
      path: terminal.cwd,
    });
    expect(busy.status).toBe(409);

    await req(app, "DELETE", `/terminals/${terminal.id}`);
    expect(existsSync(terminal.cwd)).toBe(true);

    writeFileSync(join(terminal.cwd, "wip.txt"), "wip\n");
    const dirty = await req(app, "POST", "/git/worktrees/remove", {
      cwd: repo,
      path: terminal.cwd,
    });
    expect(dirty.status).toBe(409);
    expect((await dirty.json()).code).toBe("WORKTREE_DIRTY");

    const forced = await req(app, "POST", "/git/worktrees/remove", {
      cwd: repo,
      path: terminal.cwd,
      force: true,
    });
    expect(forced.status).toBe(204);
    expect(existsSync(terminal.cwd)).toBe(false);
  });

  test("the main checkout and outside paths cannot be removed", async () => {
    const main = await req(app, "POST", "/git/worktrees/remove", {
      cwd: repo,
      path: repo,
    });
    expect(main.status).toBe(400);
    const outside = await req(app, "POST", "/git/worktrees/remove", {
      cwd: repo,
      path: plain,
    });
    expect(outside.status).toBe(400);
    expect(existsSync(plain)).toBe(true);
  });

  test("a protected derived worktree is refused before creating a branch or native terminal", async () => {
    const protectedRoot = dirname(worktrees);
    mkdirSync(protectedRoot, { recursive: true });
    const store = new RuleStore(getSqlite());
    const revision = store.activate(
      {
        workspace: protectedRoot,
        project_id: null,
        rules: [
          {
            id: "files",
            kind: "event",
            enabled: true,
            reason: "Protect derived workspaces",
            scope: { agents: "all", events: ["pre_tool"] },
            filter: {
              match: "all",
              conditions: [{ predicate: { field: "tool", operator: "in", value: ["Bash"] } }],
            },
            target: { type: "block" },
          },
        ],
      },
      null,
      "Isolated derived workspace regression",
    );
    loadConfig({ rules: { enabled: true, retention_days: 30, max_decision_rows: 200_000 } });
    try {
      expect(store.active(repo)).toHaveLength(0);
      const before = ptys.length;
      const branches = await git(["branch", "--format=%(refname)"], repo);
      const directories = await git(["worktree", "list", "--porcelain"], repo);
      const response = await req(app, "POST", "/terminals", {
        kind: "claude",
        cwd: repo,
        worktree: true,
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("unverified hook coverage");
      expect(ptys.length).toBe(before);
      expect(await git(["branch", "--format=%(refname)"], repo)).toBe(branches);
      expect(await git(["worktree", "list", "--porcelain"], repo)).toBe(directories);
    } finally {
      store.revert(revision.id, "End isolated derived workspace fixture");
      loadConfig({ rules: { enabled: false, retention_days: 30, max_decision_rows: 200_000 } });
    }
  });

  test("a plain folder lists nothing and a missing one is rejected", async () => {
    const res = await listing(plain);
    expect(await res.json()).toMatchObject({ root: null, worktrees: [] });
    expect((await listing(join(root, "missing"))).status).toBe(400);
  });

  test("the git routes need the bearer secret", async () => {
    const res = await app.request(`/api/git/worktrees?cwd=${encodeURIComponent(repo)}`);
    expect(res.status).toBe(401);
  });
});

test("native terminal provider environment and model stay out of metadata and plain shells", async () => {
  const previous = loadConfig();
  try {
    loadConfig({
      ...previous,
      providers: {
        default_id: "claude-proxy",
        instances: [
          {
            id: "claude-proxy",
            name: "Claude proxy",
            agent: "claude",
            enabled: true,
            executable: "",
            model: "gateway-model",
            environment: [
              { name: "PROVIDER_FIXTURE_ENDPOINT", value: "http://127.0.0.1:4000", secret: false },
            ],
          },
        ],
      },
    });
    const response = await req(app, "POST", "/terminals", {
      kind: "claude",
      providerId: "claude-proxy",
      cwd: root,
      host: null,
    });
    expect(response.status).toBe(201);
    expect(ptys.at(-1)?.argv.slice(-2)).toEqual(["--model", "gateway-model"]);
    expect(ptys.at(-1)?.options.env.PROVIDER_FIXTURE_ENDPOINT).toBe("http://127.0.0.1:4000");
    expect(await response.text()).not.toContain("PROVIDER_FIXTURE_ENDPOINT");
    expect(
      (
        await req(app, "POST", "/terminals", {
          kind: "shell",
          providerId: "claude-proxy",
          cwd: root,
          host: null,
        })
      ).status,
    ).toBe(400);
    const shell = await req(app, "POST", "/terminals", { kind: "shell", cwd: root, host: null });
    expect(shell.status).toBe(201);
    expect(ptys.at(-1)?.options.env.PROVIDER_FIXTURE_ENDPOINT).toBeUndefined();
    expect(
      (
        await req(app, "POST", "/terminals", {
          kind: "codex",
          providerId: "claude-proxy",
          cwd: root,
          host: null,
        })
      ).status,
    ).toBe(400);
  } finally {
    loadConfig(previous);
  }
});

test("should apply OpenCode 2 terminal options in a private server without changing defaults", async () => {
  const binary = join(binDir, process.platform === "win32" ? "opencode.cmd" : "opencode");
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  try {
    writeFileSync(
      binary,
      process.platform === "win32"
        ? "@echo opencode v2.4.1\r\n"
        : "#!/bin/sh\necho 'opencode v2.4.1'\n",
    );
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ theme: "dark", model: "old/model" });
    const input = {
      kind: "opencode",
      host: null,
      cwd: root,
      model: "provider/new",
      permissionMode: "plan",
    };
    const response = await req(app, "POST", "/terminals", input);
    expect(response.status).toBe(201);
    await req(app, "DELETE", `/terminals/${(await response.json()).id}`);
    const pty = ptys.at(-1);
    expect(pty?.argv.slice(1)).toEqual(["--standalone"]);
    expect(JSON.parse(pty?.options.env.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      theme: "dark",
      model: "provider/new",
      default_agent: "plan",
    });
    process.env.OPENCODE_CONFIG_CONTENT = "invalid";
    expect((await req(app, "POST", "/terminals", input)).status).toBe(400);
  } finally {
    installFakeBinary("opencode");
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  }
});

test("new agent terminals map model, effort and mode to each CLI's flags", async () => {
  const launch = (body: Record<string, unknown>) =>
    req(app, "POST", "/terminals", { cwd: root, host: null, ...body });
  const tail = async (body: Record<string, unknown>, length: number) => {
    const response = await launch(body);
    expect(response.status).toBe(201);
    await req(app, "DELETE", `/terminals/${(await response.json()).id}`);
    return ptys.at(-1)?.argv.slice(-length);
  };
  expect(
    await tail({ kind: "claude", model: "opus", effort: "max", permissionMode: "plan" }, 6),
  ).toEqual(["--model", "opus", "--effort", "max", "--permission-mode", "plan"]);
  expect(await tail({ kind: "claude", permissionMode: "default" }, 1)).not.toContain(
    "--permission-mode",
  );
  expect(
    await tail(
      { kind: "codex", model: "gpt-5.5", effort: "high", permissionMode: "acceptEdits" },
      8,
    ),
  ).toEqual([
    "--model",
    "gpt-5.5",
    "-c",
    'model_reasoning_effort="high"',
    "--sandbox",
    "workspace-write",
    "--ask-for-approval",
    "on-request",
  ]);
  expect(await tail({ kind: "codex", permissionMode: "default" }, 4)).toEqual([
    "--sandbox",
    "read-only",
    "--ask-for-approval",
    "on-request",
  ]);
  expect(await tail({ kind: "codex", permissionMode: "auto" }, 6)).toEqual([
    "--sandbox",
    "workspace-write",
    "--ask-for-approval",
    "on-request",
    "-c",
    'approvals_reviewer="auto_review"',
  ]);
  expect(await tail({ kind: "codex", permissionMode: "bypassPermissions" }, 4)).toEqual([
    "--sandbox",
    "danger-full-access",
    "--ask-for-approval",
    "never",
  ]);
  expect(
    await tail({ kind: "opencode", model: "openai/gpt-5", permissionMode: "plan" }, 4),
  ).toEqual(["--model", "openai/gpt-5", "--agent", "plan"]);
  for (const body of [
    { kind: "codex", permissionMode: "plan" },
    { kind: "opencode", effort: "high" },
    { kind: "claude", effort: "high; rm" },
    { kind: "claude", model: "-x" },
    { kind: "shell", model: "opus" },
    { kind: "shell", dev: true, permissionMode: "plan" },
  ]) {
    const count = ptys.length;
    expect((await launch(body)).status).toBe(400);
    expect(ptys.length).toBe(count);
  }
});
