import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSettingsSchema, ChatThreadSchema } from "@orcai/core/chat";
import { resetConfig } from "@orcai/core/config";
import { execHostFor, type HostRuntime, hostRuntime } from "@orcai/core/exec-host";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { publishNotification } from "@orcai/db/notification-producers";
import { NotificationStore } from "@orcai/db/notifications";
import { bridge_chats, gateway_sessions } from "@orcai/db/schema";
import { reconcileSessionProjects, runSync } from "../session-watcher.js";
import { invalidateProjectFolderCache, projectIdFor } from "../sessions/common.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
let root = "";
let nestedProjectFolder = "";
let worktreeProjectFolder = "";
let worktreeFolder = "";
let worktreeBase = "";

beforeAll(async () => {
  app = setupTestApp();
  root = realpathSync(mkdtempSync(join(tmpdir(), "orc-project-map-")));
  nestedProjectFolder = join(root, "nested");
  mkdirSync(nestedProjectFolder, { recursive: true });
  const main = join(root, "worktree-repo");
  worktreeProjectFolder = main;
  mkdirSync(main, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: main });
  execFileSync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    ],
    {
      cwd: main,
    },
  );
  worktreeBase = realpathSync(mkdtempSync(join(tmpdir(), "orc-worktree-")));
  worktreeFolder = join(worktreeBase, "checkout");
  execFileSync("git", ["worktree", "add", "-q", worktreeFolder], { cwd: main });
  expect((await req(app, "POST", "/projects", { name: "mapping-root", scope: root })).status).toBe(
    201,
  );
  expect(
    (await req(app, "POST", "/projects", { name: "mapping-nested", scope: nestedProjectFolder }))
      .status,
  ).toBe(201);
  expect(
    (
      await req(app, "POST", "/projects", {
        name: "mapping-worktree",
        scope: worktreeProjectFolder,
      })
    ).status,
  ).toBe(201);
  // Project routes re-map sessions in the background; drain that work before tests.
  await reconcileSessionProjects();
  invalidateProjectFolderCache();
});

afterAll(() => {
  teardownTestApp();
  if (root) rmSync(root, { recursive: true, force: true });
  if (worktreeBase) rmSync(worktreeBase, { recursive: true, force: true });
});

test("maps a folder to the most specific project and resolves a worktree to its checkout", async () => {
  const rootProject = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-root'")
    .get();
  const nested = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-nested'")
    .get();
  const worktree = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-worktree'")
    .get();
  expect(await projectIdFor(join(nestedProjectFolder, "child"))).toBe(nested?.id ?? null);
  expect(await projectIdFor(root)).toBe(rootProject?.id ?? null);
  expect(await projectIdFor(worktreeFolder)).toBe(worktree?.id ?? null);
});

test("missing local folders still match scopes without launching Git for unmatched paths", async () => {
  invalidateProjectFolderCache();
  let calls = 0;
  const local = hostRuntime(execHostFor(null));
  const runtime: HostRuntime = {
    ...local,
    exec(argv, opts) {
      calls++;
      return local.exec(argv, opts);
    },
  };
  const project = await projectIdFor(nestedProjectFolder, runtime);
  expect(project).toBeTruthy();
  expect(await projectIdFor(join(nestedProjectFolder, "gone"), runtime)).toBe(project);
  expect(await projectIdFor(join(worktreeBase, "gone"), runtime)).toBeNull();
  expect(calls).toBe(0);
  expect(await projectIdFor(worktreeFolder, runtime)).toBeTruthy();
  expect(calls).toBeGreaterThan(0);
});

test("reconciles an existing session and its notifications after a project folder is set", async () => {
  const project = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-nested'")
    .get();
  if (!project) throw new Error("Missing nested project");
  const now = new Date();
  await getDb()
    .insert(bridge_chats)
    .values({ id: "__live-sessions__", platform: "telegram", chat_id: "__live-sessions__" })
    .onConflictDoNothing();
  await getDb()
    .insert(gateway_sessions)
    .values({
      id: "mapping-session",
      chat_id: "__live-sessions__",
      backend: "mapping-agent",
      mode: "direct",
      runtime_session_id: "mapping-native",
      project_id: null,
      cwd: join(nestedProjectFolder, "child"),
      status: "stopped",
      title: "Mapping fixture",
      created_at: now,
      last_activity_at: now,
    });
  const store = new NotificationStore(getSqlite());
  const notification = store.publish({
    type: "agent.finished",
    source_key: "mapping:finished",
    source_id: "mapping-session",
    title: "Mapping fixture finished",
    level: "done",
    project_id: null,
    path: "/sessions?session=mapping-session",
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  if (!notification) throw new Error("Missing notification fixture");

  await reconcileSessionProjects();
  const row = getSqlite()
    .query<{ project_id: string | null }, [string]>(
      "SELECT project_id FROM gateway_sessions WHERE id=?",
    )
    .get("mapping-session");
  expect(row?.project_id).toBe(project.id);

  const scoped = await (
    await req(app, "GET", `/notifications?project_id=${encodeURIComponent(project.id)}`)
  ).json<{ notifications: { id: string }[]; unread: number }>();
  expect(scoped.notifications.some((item) => item.id === notification.id)).toBe(true);
  const other = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-root'")
    .get();
  const unrelated = await (
    await req(app, "GET", `/notifications?project_id=${encodeURIComponent(other?.id ?? "")}`)
  ).json<{ notifications: { id: string }[] }>();
  expect(unrelated.notifications.some((item) => item.id === notification.id)).toBe(false);
});

test("keeps a session's project after the project's scope moves", async () => {
  const movedBase = mkdtempSync(join(tmpdir(), "orc-project-moved-"));
  const oldScope = join(movedBase, "old");
  const newScope = join(movedBase, "new");
  mkdirSync(oldScope, { recursive: true });
  mkdirSync(newScope, { recursive: true });
  try {
    const created = await (
      await req(app, "POST", "/projects", { name: "mapping-moved", scope: oldScope })
    ).json<{ id: string }>();
    const now = new Date();
    await getDb()
      .insert(gateway_sessions)
      .values({
        id: "moved-session",
        chat_id: "__live-sessions__",
        backend: "mapping-agent",
        mode: "direct",
        runtime_session_id: "moved-native",
        project_id: null,
        cwd: join(oldScope, "work"),
        status: "stopped",
        title: "Moved fixture",
        created_at: now,
        last_activity_at: now,
      });
    await reconcileSessionProjects();
    expect((await req(app, "PATCH", `/projects/${created.id}`, { scope: newScope })).status).toBe(
      200,
    );
    await reconcileSessionProjects();
    const kept = getSqlite()
      .query<{ project_id: string | null }, [string]>(
        "SELECT project_id FROM gateway_sessions WHERE id=?",
      )
      .get("moved-session");
    expect(kept?.project_id).toBe(created.id);
  } finally {
    rmSync(movedBase, { recursive: true, force: true });
  }
});

test("keeps a declared project once the agent stops reporting it", async () => {
  const declared = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-nested'")
    .get();
  if (!declared) throw new Error("Missing nested project");
  const now = new Date();
  const record = {
    backend: "declared-agent",
    externalId: "declared-native",
    title: "Declared fixture",
    cwd: join(root, "elsewhere"),
    status: "stopped" as const,
    createdAt: now,
    lastActivityAt: now,
  };
  const adapter = (project?: string) => ({
    backend: "declared-agent",
    minIntervalMs: 0,
    list: async () => [{ ...record, ...(project ? { project } : {}) }],
  });
  const projectOf = () =>
    getSqlite()
      .query<{ project_id: string | null }, [string]>(
        "SELECT project_id FROM gateway_sessions WHERE runtime_session_id=?",
      )
      .get("declared-native")?.project_id;
  const rootProject = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-root'")
    .get();
  await runSync([adapter()], { force: true });
  expect(projectOf()).toBe(rootProject?.id ?? null);
  await runSync([adapter("mapping-nested")], { force: true });
  expect(projectOf()).toBe(declared.id);
  await runSync([adapter()], { force: true });
  await reconcileSessionProjects();
  expect(projectOf()).toBe(declared.id);
  const moved = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-worktree'")
    .get();
  getSqlite().run("UPDATE gateway_sessions SET project_id=? WHERE runtime_session_id=?", [
    moved?.id ?? null,
    "declared-native",
  ]);
  await runSync([adapter("mapping-nested")], { force: true });
  expect(projectOf()).toBe(moved?.id ?? null);
});

test("moves a discovered session and a chat to another project", async () => {
  const target = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-nested'")
    .get();
  if (!target) throw new Error("Missing nested project");
  const now = new Date();
  await getDb()
    .insert(gateway_sessions)
    .values({
      id: "manual-session",
      chat_id: "__live-sessions__",
      backend: "mapping-agent",
      mode: "direct",
      runtime_session_id: "manual-native",
      project_id: null,
      cwd: join(root, "manual"),
      status: "stopped",
      title: "Manual fixture",
      created_at: now,
      last_activity_at: now,
    });
  await reconcileSessionProjects();
  const moved = await req(app, "PATCH", "/sessions/live/manual-session", {
    project_id: target.id,
  });
  expect(moved.status).toBe(200);
  expect((await moved.json<{ project_id: string | null }>()).project_id).toBe(target.id);
  await reconcileSessionProjects();
  expect(
    getSqlite()
      .query<{ project_id: string | null }, [string]>(
        "SELECT project_id FROM gateway_sessions WHERE id=?",
      )
      .get("manual-session")?.project_id,
  ).toBe(target.id);

  const thread = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Manual chat",
    config: ChatSettingsSchema.parse({ agent: "codex" }),
    cwd: root,
    host: null,
    runtimeId: null,
    sourceId: null,
    backend: "codex-cli",
    messages: [],
    updatedAt: Date.now(),
  });
  new ChatStore(getSqlite()).save(thread);
  publishNotification(getSqlite(), {
    type: "chat.done",
    source_key: `chat:${thread.id}`,
    source_id: thread.id,
    title: "Manual chat",
    level: "done",
    path: "/chat",
    created_at: Date.now(),
    expires_at: Date.now() + 60000,
    cwd: root,
  });
  const chat = await req(app, "PATCH", `/sessions/live/${thread.id}`, { project_id: target.id });
  expect(chat.status).toBe(200);
  expect((await chat.json<{ project_id: string | null }>()).project_id).toBe(target.id);
  expect(new ChatStore(getSqlite()).get(thread.id)?.projectId).toBe(target.id);
  expect(
    getSqlite()
      .query<{ project_id: string | null }, [string]>(
        "SELECT project_id FROM notifications WHERE source_id=?",
      )
      .get(thread.id)?.project_id,
  ).toBe(target.id);

  expect(
    (await req(app, "PATCH", "/sessions/live/manual-session", { project_id: "missing" })).status,
  ).toBe(404);
});

function stubSshRuntime(alias: string): HostRuntime {
  const host = execHostFor(alias);
  return {
    ...hostRuntime(host),
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    home: async () => `/home/${alias}`,
    isDirectory: async () => false,
    isFile: async () => false,
    stat: async () => null,
  };
}

test("projectIdFor matches project scopes when targeting the configured default SSH host", async () => {
  const nested = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name='mapping-nested'")
    .get();
  if (!nested) throw new Error("Missing nested project");
  const previous = process.env.ORC_SSH_HOST;
  process.env.ORC_SSH_HOST = "devbox";
  resetConfig();
  invalidateProjectFolderCache();
  try {
    const devboxRuntime = stubSshRuntime("devbox");
    expect(await projectIdFor(join(nestedProjectFolder, "sub"), devboxRuntime)).toBe(nested.id);
    const otherRuntime = stubSshRuntime("other-box");
    expect(await projectIdFor(join(nestedProjectFolder, "sub"), otherRuntime)).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.ORC_SSH_HOST;
    else process.env.ORC_SSH_HOST = previous;
    resetConfig();
    invalidateProjectFolderCache();
  }
});

test("a long session history releases old project and Git root lookups", async () => {
  invalidateProjectFolderCache();
  const runtime = stubSshRuntime("history-box");
  const commands: string[] = [];
  const exec = runtime.exec;
  runtime.exec = (argv, opts) => {
    if (argv[2] === "/history/0") commands.push(argv[3] ?? "");
    return exec(argv, opts);
  };
  const project = await req(app, "POST", "/projects", {
    name: "history-box",
    scope: "/workspace",
    host: "history-box",
  });
  expect(project.status).toBe(201);
  await reconcileSessionProjects();
  await projectIdFor("/history/0", runtime);
  await projectIdFor("/history/0", runtime);
  expect(commands).toEqual(["rev-parse", "remote"]);
  for (let i = 1; i <= 4096; i++) await projectIdFor(`/history/${i}`, runtime);
  await projectIdFor("/history/0", runtime);
  expect(commands).toEqual(["rev-parse", "remote", "rev-parse", "remote"]);
});

test("project host overrides global default host in API and projectIdFor", async () => {
  const created = await (
    await req(app, "POST", "/projects", {
      name: "mapping-remote-host",
      scope: "/srv/remote-app",
      host: "remote-box",
    })
  ).json<{ id: string; host: string | null }>();
  expect(created.host).toBe("remote-box");

  invalidateProjectFolderCache();
  const remoteRuntime = stubSshRuntime("remote-box");
  const localRuntime = hostRuntime(execHostFor(null));
  expect(await projectIdFor("/srv/remote-app/src", remoteRuntime)).toBe(created.id);
  expect(await projectIdFor("/srv/remote-app/src", localRuntime)).toBeNull();

  const updated = await (
    await req(app, "PATCH", `/projects/${created.id}`, { host: "local" })
  ).json<{ host: string | null }>();
  expect(updated.host).toBe("local");

  const previous = process.env.ORC_SSH_HOST;
  process.env.ORC_SSH_HOST = "remote-box";
  resetConfig();
  invalidateProjectFolderCache();
  try {
    expect(await projectIdFor("/srv/remote-app/src", localRuntime)).toBe(created.id);
    expect(await projectIdFor("/srv/remote-app/src", remoteRuntime)).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.ORC_SSH_HOST;
    else process.env.ORC_SSH_HOST = previous;
    resetConfig();
    invalidateProjectFolderCache();
  }
});
