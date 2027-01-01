import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRuntime, LOCAL_HOST, SshError } from "@orcai/core/exec-host";
import { sessionTitlePrefix } from "@orcai/core/home";
import { CLAUDE_TOKENS_VERSION, USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { getSqlite } from "@orcai/db/client";
import { SessionMessageStore } from "@orcai/db/session-messages";
import type { createApp } from "../server.js";
import { runSync, startSessionWatcher, tokensSettled } from "../session-watcher.js";
import { claudeAdapter, registryRecord } from "../sessions/claude.js";
import { codexAdapter } from "../sessions/codex.js";
import { cursorAdapter, cursorStateDbPath, resolveSlugPath } from "../sessions/cursor.js";
import type { SessionAdapter, SessionRecord } from "../sessions/types.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

type Row = {
  id: string;
  agent: string;
  session_id: string;
  status: string;
  name: string;
  summary: string | null;
  cwd: string | null;
  tokens_used: number | null;
  tokens_estimated: boolean;
  task: { id: string } | null;
  parent_id: string | null;
  spawned_from_id: string | null;
};

let app: ReturnType<typeof createApp>;
const root = mkdtempSync(join(tmpdir(), "orc-sessions-"));
const registry = join(root, "registry");
mkdirSync(registry);

test("Claude discovery excludes ephemeral title helpers while they are live", async () => {
  const dir = join(root, "title-registry");
  mkdirSync(dir);
  for (const [sessionId, cwd] of [
    ["helper", `${sessionTitlePrefix()}Abcd12`],
    ["interactive", join(root, "orc-session-title-Abcd12")],
  ]) {
    writeFileSync(
      join(dir, `${sessionId}.json`),
      JSON.stringify({ sessionId, cwd, pid: process.pid, status: "running" }),
    );
  }
  const adapter = claudeAdapter({ registry: dir, desktop: null, projects: null });
  expect((await adapter.list(new Map())).map((entry) => entry.externalId)).toEqual(["interactive"]);
});

const SESSION_ID = "33583f12-72b3-4edf-a18d-8616b7d10723";
const DEAD_PID = 2_000_000_000;
const claude = () => claudeAdapter({ registry, desktop: null, projects: null });

function writeEntry(pid: number, sessionId: string, status: string) {
  writeFileSync(
    join(registry, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      cwd: "/tmp/some-repo",
      name: "my session",
      status,
      startedAt: 1_790_000_000_000,
      updatedAt: 1_790_000_100_000,
    }),
  );
}

const storedStatus = (sessionId: string) =>
  getSqlite()
    .query<{ status: string }, [string]>(
      "SELECT status FROM gateway_sessions WHERE runtime_session_id = ?",
    )
    .get(sessionId)?.status;

async function live(opts: { active?: boolean; agent?: string; children?: boolean } = {}) {
  const q = `active=${opts.active ?? true}${opts.agent ? `&agent=${opts.agent}` : ""}${opts.children ? "&include_children=true" : ""}&limit=1000`;
  const res = await req(app, "GET", `/sessions/live?${q}`);
  expect(res.status).toBe(200);
  return (await res.json()).sessions as Row[];
}

beforeAll(() => {
  app = setupTestApp();
});

afterAll(async () => {
  teardownTestApp();
  Bun.gc(true);
  // Windows keeps a just-closed fs.watch handle on the directory for a moment,
  // and under full-gate load that release can take several seconds. Bun ignores
  // rmSync's retry options, so retry the busy ones ourselves; the hook budget
  // must cover the loop plus teardown.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 100) throw error;
      await Bun.sleep(100);
    }
  }
}, 25_000);

describe("claude adapter: live registry", () => {
  test("should wait for a transcript before discovering an sdk-cli session", async () => {
    const dir = join(root, "sdk-registry");
    const projects = join(root, "sdk-projects");
    mkdirSync(dir);
    mkdirSync(projects);
    for (const sessionId of ["one-shot", "persistent"]) {
      writeFileSync(
        join(dir, `${sessionId}.json`),
        JSON.stringify({
          sessionId,
          cwd: root,
          pid: process.pid,
          entrypoint: "sdk-cli",
          status: "busy",
        }),
      );
    }
    const adapter = claudeAdapter({ registry: dir, desktop: null, projects });
    await runSync([adapter], { force: true });
    expect(storedStatus("one-shot")).toBeUndefined();
    expect(storedStatus("persistent")).toBeUndefined();
    const known = new Map([["persistent", { lastActivityMs: 0, tokensUsed: null }]]);
    expect((await adapter.list(known)).map((row) => row.externalId)).toEqual(["persistent"]);
    writeFileSync(
      join(projects, "persistent.jsonl"),
      `${JSON.stringify({ type: "user", message: { content: "Hello" } })}\n`,
    );
    const rows = await adapter.list(new Map());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      externalId: "persistent",
      status: "running",
      transcriptPath: join(projects, "persistent.jsonl"),
    });
  });

  test("should recover a saved SDK conversation after its registry entry disappears", async () => {
    const dir = join(root, "short-sdk-registry");
    const projects = join(root, "short-sdk-projects");
    mkdirSync(dir);
    mkdirSync(projects);
    const adapter = claudeAdapter({ registry: dir, desktop: null, projects });
    const registryPath = join(dir, "short.json");
    writeFileSync(
      registryPath,
      JSON.stringify({
        sessionId: "short",
        cwd: root,
        pid: process.pid,
        entrypoint: "sdk-cli",
        status: "busy",
      }),
    );
    expect(await adapter.list(new Map())).toEqual([]);
    unlinkSync(registryPath);
    expect(await adapter.list(new Map(), new Set([registryPath]))).toEqual([]);
    const saved = join(projects, "short.jsonl");
    const unrelated = join(projects, "unrelated.jsonl");
    const line = `${JSON.stringify({ type: "user", message: { content: "Saved conversation" } })}\n`;
    writeFileSync(saved, line);
    writeFileSync(unrelated, line);
    const rows = await adapter.list(new Map(), new Set([saved, unrelated]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      externalId: "short",
      status: "stopped",
      title: "Saved conversation",
      cwd: root,
      transcriptPath: saved,
    });
    expect(rows[0]?.pid).toBeUndefined();
  });

  describe("sessions started from another session's shell", () => {
    const STARTER = "11111111-1111-4111-8111-111111111111";
    const startedAt = Date.parse("2026-09-01T10:00:00Z");
    const storedStarter = (sessionId: string) =>
      getSqlite()
        .query<{ native_starter_id: string | null }, [string]>(
          "SELECT native_starter_id FROM gateway_sessions WHERE runtime_session_id = ?",
        )
        .get(sessionId)?.native_starter_id;

    function createFixture(name: string, starter: string | undefined = STARTER) {
      const dir = join(root, `${name}-registry`);
      const projects = join(root, `${name}-projects`);
      mkdirSync(dir);
      mkdirSync(projects);
      const probes: [number, string][] = [];
      const runtime = {
        ...hostRuntime(LOCAL_HOST),
        claudeStarter: async (pid: number, procStart: string) => {
          probes.push([pid, procStart]);
          return starter;
        },
      };
      const createAdapter = () =>
        claudeAdapter({ registry: dir, desktop: null, projects }, runtime);
      const registryPath = join(dir, `${process.pid}.json`);
      const register = (sessionId: string, extra: Record<string, unknown> = {}) =>
        writeFileSync(
          registryPath,
          JSON.stringify({
            sessionId,
            cwd: root,
            pid: process.pid,
            procStart: "42",
            entrypoint: "sdk-cli",
            status: "busy",
            startedAt,
            ...extra,
          }),
        );
      const save = (sessionId: string, timestamp = "2026-09-01T10:00:01Z") =>
        writeFileSync(
          join(projects, `${sessionId}.jsonl`),
          `${JSON.stringify({ type: "user", timestamp, message: { content: "Hello" } })}\n`,
        );
      return { createAdapter, register, save, probes, registryPath };
    }

    test("should keep the starter after the run exits and ORC restarts", async () => {
      const fixture = createFixture("starter-live");
      fixture.register("starter-live");
      fixture.save("starter-live");
      const adapter = fixture.createAdapter();
      await runSync([adapter], { force: true });
      expect(storedStarter("starter-live")).toBe(`shell:${STARTER}`);
      fixture.register("starter-live", { status: "idle", updatedAt: startedAt + 5_000 });
      await runSync([adapter], { force: true });
      expect(fixture.probes).toEqual([[process.pid, "42"]]);
      unlinkSync(fixture.registryPath);
      await runSync([adapter], { force: true });
      await runSync([fixture.createAdapter()], { force: true });
      expect(storedStatus("starter-live")).toBe("stopped");
      expect(storedStarter("starter-live")).toBe(`shell:${STARTER}`);
    });

    test("should link a short run whose transcript appears after it exits", async () => {
      const fixture = createFixture("starter-short");
      fixture.register("starter-short");
      const adapter = fixture.createAdapter();
      await runSync([adapter], { force: true });
      expect(storedStatus("starter-short")).toBeUndefined();
      unlinkSync(fixture.registryPath);
      fixture.save("starter-short");
      await runSync([adapter], { force: true });
      expect(storedStarter("starter-short")).toBe(`shell:${STARTER}`);
    });

    test("should leave a run from a plain terminal top-level", async () => {
      const fixture = createFixture("starter-none");
      const plain = claudeAdapter(
        {
          registry: join(root, "starter-none-registry"),
          desktop: null,
          projects: join(root, "starter-none-projects"),
        },
        { ...hostRuntime(LOCAL_HOST), claudeStarter: async () => undefined },
      );
      fixture.register("starter-none");
      fixture.save("starter-none");
      await runSync([plain], { force: true });
      expect(storedStarter("starter-none")).toBeNull();
    });

    test("should not claim an older conversation that a session resumes", async () => {
      const fixture = createFixture("starter-resumed");
      fixture.register("starter-resumed");
      fixture.save("starter-resumed", "2026-08-30T10:00:00Z");
      await runSync([fixture.createAdapter()], { force: true });
      expect(storedStarter("starter-resumed")).toBeNull();
    });

    test("should retry after the host could not be reached", async () => {
      const fixture = createFixture("starter-retry");
      let attempts = 0;
      const adapter = claudeAdapter(
        {
          registry: join(root, "starter-retry-registry"),
          desktop: null,
          projects: join(root, "starter-retry-projects"),
        },
        {
          ...hostRuntime(LOCAL_HOST),
          claudeStarter: async () => {
            if (attempts++ === 0) throw new Error("connection lost");
            return STARTER;
          },
        },
      );
      fixture.register("starter-retry");
      fixture.save("starter-retry");
      await runSync([adapter], { force: true });
      expect(storedStarter("starter-retry")).toBeNull();
      await runSync([adapter], { force: true });
      await runSync([adapter], { force: true });
      expect(storedStarter("starter-retry")).toBe(`shell:${STARTER}`);
      expect(attempts).toBe(2);
    });

    test("should keep each kind of link and cross projects only for shell runs", async () => {
      const db = getSqlite();
      const at = new Date("2026-09-01T10:00:00Z");
      const sync = (records: (Partial<SessionRecord> & { externalId: string })[]) =>
        runSync(
          [
            {
              backend: "claude",
              minIntervalMs: 0,
              list: async () =>
                records.map((record) => ({
                  backend: "claude",
                  title: record.externalId,
                  transcriptPath: `/demo/${record.externalId}.jsonl`,
                  status: "running" as const,
                  createdAt: at,
                  lastActivityAt: at,
                  ...record,
                })),
            },
          ],
          { force: true },
        );
      const shell = { shellStarterId: "link-root" };
      const desktop = { spawnedFromId: "link-root" };
      await sync([
        { externalId: "link-root" },
        { externalId: "link-shell", ...shell },
        { externalId: "link-shell-away", ...shell },
        { externalId: "link-app", ...desktop },
        { externalId: "link-app-away", ...desktop },
      ]);
      db.exec(
        "INSERT INTO projects(id,name) VALUES ('link-home','Link home'),('link-away','Link away')",
      );
      db.exec(`UPDATE gateway_sessions SET project_id=CASE WHEN runtime_session_id LIKE '%-away'
        THEN 'link-away' ELSE 'link-home' END WHERE runtime_session_id LIKE 'link-%'`);
      const id = (runtimeId: string) =>
        db
          .query<{ id: string }, [string]>(
            "SELECT id FROM gateway_sessions WHERE runtime_session_id=?",
          )
          .get(runtimeId)?.id as string;
      const root = id("link-root");
      const get = async (path: string, caller?: string) => {
        const response = await req(
          app,
          "GET",
          `/sessions/live${path}`,
          undefined,
          caller ? { "X-ORC-Session": caller } : undefined,
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toContain("shell:");
        return JSON.parse(body);
      };
      const linked = [id("link-shell"), id("link-shell-away"), id("link-app")];
      const check = async () => {
        const rows: { id: string; spawned_from_id: string | null; starter: unknown }[] = (
          await get("?active=false")
        ).sessions;
        const starter = { id: root, title: "link-root", project_id: "link-home" };
        for (const [name, from, by] of [
          ["link-shell", root, starter],
          ["link-shell-away", root, starter],
          ["link-app", root, null],
          ["link-app-away", null, null],
        ] as const) {
          expect(rows.find((row) => row.id === id(name))).toMatchObject({
            spawned_from_id: from,
            starter: by,
          });
          expect((await get(`/${id(name)}/status`)).parent_session_id).toBe(from);
          expect((await get(`/${id(name)}/lineage`)).parent?.id ?? null).toBe(from);
        }
        expect((await get(`/${root}/status`)).children.sort()).toEqual([...linked].sort());
        for (const [path, key, field] of [
          ["children", "sessions", "session_id"],
          ["lineage", "children", "id"],
        ] as const)
          expect(
            (await get(`/${root}/${path}`))[key]
              .map((row: Record<string, string>) => row[field])
              .sort(),
          ).toEqual([...linked].sort());
        const listed: { session_id: string; parent_session_id: string | null }[] = (
          await get("/list?scope=native&limit=100")
        ).sessions;
        for (const child of linked)
          expect(listed.find((row) => row.session_id === child)?.parent_session_id).toBe(root);
        expect(
          listed.find((row) => row.session_id === id("link-app-away"))?.parent_session_id,
        ).toBeNull();
      };
      await check();
      expect((await get(`/${root}/status`)).working_children).toBe(2);

      const stored = () =>
        ["link-shell", "link-shell-away", "link-app", "link-app-away"].map(storedStarter);
      const before = ["shell:link-root", "shell:link-root", "link-root", "link-root"];
      expect(stored()).toEqual(before);
      const names = ["link-shell", "link-shell-away", "link-app", "link-app-away"];
      const rootRecord = { externalId: "link-root", status: "stopped" as const };
      const later = (extra: (name: string) => Partial<SessionRecord>) =>
        sync([
          rootRecord,
          ...names.map((externalId) => ({
            externalId,
            status: "stopped" as const,
            ...extra(externalId),
          })),
        ]);
      await later(() => ({ spawnedFromId: null }));
      expect(stored()).toEqual(before);
      await later((name) => (name.includes("shell") ? desktop : shell));
      expect(stored()).toEqual(before);
      await later(() => ({}));
      expect(stored()).toEqual(before);
      await check();

      db.exec("INSERT INTO assistant_bindings(instance_id,project_id) VALUES('links','link-home')");
      const away = id("link-shell-away");
      for (const path of [
        "?active=false",
        "/list",
        `/${away}`,
        `/${away}/status`,
        `/${away}/lineage`,
      ]) {
        const body = JSON.stringify(await get(path, id("link-app-away")));
        if (!path.endsWith("/lineage")) expect(body).toContain(away);
        expect(body.includes(root) || body.includes("link-root")).toBe(false);
      }
      db.exec("UPDATE assistant_bindings SET project_id='link-away' WHERE instance_id='links'");
      for (const path of ["/status", "/lineage", "/children"]) {
        const body = JSON.stringify(await get(`/${root}${path}`, id("link-app")));
        expect(body).toContain(id("link-shell"));
        expect(body).not.toContain(away);
      }
      db.exec("DELETE FROM assistant_bindings WHERE instance_id='links'");
    });

    test("should not probe a process without a registered start time", async () => {
      const fixture = createFixture("starter-unverified");
      fixture.register("starter-unverified", { procStart: undefined });
      fixture.save("starter-unverified");
      await runSync([fixture.createAdapter()], { force: true });
      expect(fixture.probes).toEqual([]);
      expect(storedStarter("starter-unverified")).toBeNull();
    });
  });

  test("a busy registry file becomes a running session", async () => {
    writeEntry(process.pid, SESSION_ID, "busy");
    await runSync([claude()], { force: true });
    const rows = await live();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: "claude",
      session_id: SESSION_ID,
      status: "running",
      name: "my session",
      cwd: "/tmp/some-repo",
    });
  });

  test("status flips to idle on the same row", async () => {
    writeEntry(process.pid, SESSION_ID, "idle");
    await runSync([claude()], { force: true });
    const rows = await live();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("idle");
  });

  test("a registry file whose pid is dead is stopped, not active", async () => {
    writeEntry(DEAD_PID, "dead-session", "busy");
    await runSync([claude()], { force: true });
    expect((await live()).map((r) => r.session_id)).toEqual([SESSION_ID]);
    expect(storedStatus("dead-session")).toBe("stopped");
    unlinkSync(join(registry, `${DEAD_PID}.json`));
  });

  test("links a task and unlinks it", async () => {
    const task = await (await req(app, "POST", "/tasks", { title: "link me" })).json();
    const [row] = await live();
    const path = `/sessions/live/${row?.id}`;
    const linked = await req(app, "PATCH", path, {
      association: { target: { kind: "task", id: task.id } },
    });
    expect(linked.status).toBe(200);
    await runSync([claude()], { force: true });
    const overview = await (await req(app, "GET", `${path}/artifacts`)).json();
    expect(overview.tasks).toContainEqual(
      expect.objectContaining({ id: task.id, title: "link me", attached: true }),
    );
    const byTask = await (
      await req(app, "GET", `/sessions/live?task_id=${task.id}&active=false`)
    ).json();
    expect(byTask.sessions.map((r: { id: string }) => r.id)).toEqual([row?.id]);
    const other = await (await req(app, "GET", "/sessions/live?task_id=nope&active=false")).json();
    expect(other.sessions).toEqual([]);
    const cleared = await req(app, "PATCH", path, {
      association: { target: { kind: "task", id: task.id }, action: "detach" },
    });
    expect(cleared.status).toBe(200);
    expect((await (await req(app, "GET", `${path}/artifacts`)).json()).tasks).toEqual([]);
  });

  test("rejects an unknown task and an unknown session", async () => {
    const [row] = await live();
    expect(
      (
        await req(app, "PATCH", `/sessions/live/${row?.id}`, {
          association: { target: { kind: "task", id: "nope" } },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(app, "PATCH", "/sessions/live/nope", {
          association: { target: { kind: "task", id: "missing" } },
        })
      ).status,
    ).toBe(404);
  });

  test("removing the registry file stops the session", async () => {
    unlinkSync(join(registry, `${process.pid}.json`));
    await runSync([claude()], { force: true });
    expect(await live()).toHaveLength(0);
    expect(storedStatus(SESSION_ID)).toBe("stopped");
  });

  test("the fs watcher picks up a new file without a periodic sync", async () => {
    const stop = startSessionWatcher({
      adapters: [claude()],
      registryDir: registry,
    });
    await Bun.sleep(300);
    writeEntry(process.pid, "watched-session", "busy");
    let rows = await live();
    for (let i = 0; i < 30 && rows.length === 0; i++) {
      await Bun.sleep(100);
      rows = await live();
    }
    stop();
    expect(rows.map((r) => r.session_id)).toEqual(["watched-session"]);
    expect(rows[0]?.status).toBe("running");
  });

  test("POST /sessions/live/sync re-imports through the current adapters", async () => {
    const res = await req(app, "POST", "/sessions/live/sync");
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results[0]).toMatchObject({ backend: "claude" });
    expect(results[0].error).toBeUndefined();
  });
});

describe("claude adapter: ended sessions, tokens and summary", () => {
  test("desktop start_session links nest a spawned session under the session that started it", async () => {
    const desktop = join(root, "desktop-spawn", "org", "user");
    mkdirSync(desktop, { recursive: true });
    const write = (desktopId: string, cliId: string, extra: Record<string, unknown> = {}) =>
      writeFileSync(
        join(desktop, `${desktopId}.json`),
        JSON.stringify({
          sessionId: desktopId,
          cliSessionId: cliId,
          cwd: "/tmp/spawn-repo",
          title: cliId,
          createdAt: 1_780_000_000_000,
          lastActivityAt: 1_780_000_500_000,
          ...extra,
        }),
      );
    write("local_root", "spawn-root");
    write("local_child", "spawn-child", { spawnedFrom: { sessionId: "local_root", taskId: "t" } });
    write("local_grand", "spawn-grand", { spawnedFrom: { sessionId: "local_child" } });
    write("local_gone", "spawn-orphan", { spawnedFrom: { sessionId: "local_missing" } });
    write("local_bad", "spawn-bad", { spawnedFrom: "not an object" });
    const transcripts = join(root, "desktop-spawn-projects", "-tmp-spawn-repo");
    mkdirSync(transcripts, { recursive: true });
    for (const cliId of ["spawn-root", "spawn-child", "spawn-grand", "spawn-orphan", "spawn-bad"])
      writeFileSync(
        join(transcripts, `${cliId}.jsonl`),
        `${JSON.stringify({ type: "user", message: { content: cliId } })}\n`,
      );

    await runSync(
      [
        claudeAdapter({
          registry: join(root, "empty-registry"),
          desktop: join(root, "desktop-spawn"),
          projects: join(root, "desktop-spawn-projects"),
        }),
      ],
      { force: true },
    );

    const all = await live({ active: false, children: true });
    const idOf = (cliId: string) => all.find((r) => r.session_id === cliId)?.id;
    const nativeParent = (cliId: string) => all.find((r) => r.session_id === cliId)?.parent_id;
    const spawnedFrom = (cliId: string) => all.find((r) => r.session_id === cliId)?.spawned_from_id;
    expect(idOf("spawn-root")).toBeDefined();
    // A provider launch is an independent conversation. It grants no ORC control.
    expect(nativeParent("spawn-root")).toBeNull();
    expect(nativeParent("spawn-child")).toBeNull();
    expect(nativeParent("spawn-grand")).toBeNull();
    expect(nativeParent("spawn-orphan")).toBeNull();
    expect(nativeParent("spawn-bad")).toBeNull();
    expect(spawnedFrom("spawn-child")).toBe(idOf("spawn-root"));
    expect(spawnedFrom("spawn-grand")).toBe(idOf("spawn-child"));
    expect(spawnedFrom("spawn-orphan")).toBeNull();
    expect(spawnedFrom("spawn-bad")).toBeNull();
    const starter = idOf("spawn-root")!;
    const child = idOf("spawn-child")!;
    const get = async (path: string) => {
      const res = await req(app, "GET", "/sessions/live/" + path);
      expect(res.status).toBe(200);
      return res.json();
    };
    expect((await live({ active: false })).find((s) => s.id === child)?.spawned_from_id).toBe(
      starter,
    );
    expect((await get("list?scope=native")).sessions).toContainEqual(
      expect.objectContaining({ session_id: child, parent_session_id: starter }),
    );
    expect((await get(child + "/status")).parent_session_id).toBe(starter);
    expect((await get(starter + "/status")).children).toContain(child);
    expect((await get(starter + "/children")).sessions).toContainEqual(
      expect.objectContaining({ session_id: child }),
    );
    expect((await get(starter + "/subagents")).subagents).toHaveLength(0);
    expect((await get(child + "/lineage")).parent.id).toBe(starter);
    expect((await get(starter + "/lineage")).children).toContainEqual(
      expect.objectContaining({ id: child }),
    );
    expect(
      (
        await req(app, "POST", `/sessions/live/${child}/stop`, undefined, {
          "X-ORC-Session": starter,
        })
      ).status,
    ).toBe(403);
    const db = getSqlite();
    expect(
      db.query("SELECT spawned_from_session_id FROM gateway_sessions WHERE id=?").get(child),
    ).toEqual({ spawned_from_session_id: null });
    db.query(`INSERT INTO gateway_sessions(id,chat_id,backend,mode,status,execution_host,runtime_session_id)
      SELECT 'other-spawn-root',chat_id,backend,mode,status,'other-host',runtime_session_id FROM gateway_sessions WHERE id=?`).run(
      starter,
    );
    expect((await get("list?parent=other-spawn-root")).sessions).toHaveLength(0);
    expect((await get("list?parent=" + starter)).sessions).toContainEqual(
      expect.objectContaining({ session_id: child }),
    );
    expect((await get(child + "/status")).parent_session_id).toBe(starter);
    db.query("UPDATE gateway_sessions SET display_title='Renamed' WHERE id=?").run(starter);
    expect((await get(child + "/lineage")).parent).toMatchObject({ id: starter, title: "Renamed" });
    db.query(
      "UPDATE gateway_sessions SET native_starter_id=NULL, parent_session_id='spawn-root' WHERE id=?",
    ).run(child);
    const adapter = claudeAdapter({
      registry: join(root, "empty-registry"),
      desktop: join(root, "desktop-spawn"),
      projects: join(root, "desktop-spawn-projects"),
    });
    await runSync([adapter], { force: true });
    await runSync([adapter], { force: true });
    expect((await live({ active: false })).find((s) => s.id === child)).toMatchObject({
      parent_id: null,
      spawned_from_id: starter,
      starter: null,
    });
    write("local_child", "spawn-child");
    await runSync([adapter], { force: true });
    expect((await get(child + "/status")).parent_session_id).toBe(starter);
    db.exec(
      "INSERT INTO projects(id,name) VALUES ('locked-demo','Desktop demo'); INSERT INTO assistant_bindings(instance_id,project_id) VALUES('fixture','locked-demo')",
    );
    db.query("UPDATE gateway_sessions SET status='running' WHERE id=?").run(child);
    expect((await get(starter + "/status")).working_children).toBe(1);
    db.query("UPDATE gateway_sessions SET hidden_at=unixepoch() WHERE id=?").run(child);
    expect((await get(starter + "/status")).working_children).toBe(0);
    db.query("UPDATE gateway_sessions SET hidden_at=NULL,project_id='locked-demo' WHERE id=?").run(
      child,
    );
    expect((await get(starter + "/status")).working_children).toBe(0);
    expect((await live({ active: false })).find((s) => s.id === child)).toMatchObject({
      spawned_from_id: null,
      starter: null,
    });
    expect((await get(child + "/lineage")).parent).toBeNull();
    expect((await get(child + "/status")).parent_session_id).toBeNull();
    expect((await get(starter + "/children")).sessions).toHaveLength(0);
    db.query("UPDATE gateway_sessions SET project_id='locked-demo' WHERE id=?").run(starter);
    const blocked = { "X-ORC-Session": "other-spawn-root" };
    for (const path of ["?active=false", "/list", "/search?q=Renamed"]) {
      const response = await req(app, "GET", "/sessions/live" + path, undefined, blocked);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body.includes(starter) || body.includes(child)).toBe(false);
    }
    expect((await req(app, "GET", "/sessions/live/" + child, undefined, blocked)).status).toBe(403);
    for (const path of [
      child + "/lineage",
      starter + "/lineage",
      child + "/status",
      starter + "/children",
    ]) {
      const response = await req(app, "GET", "/sessions/live/" + path, undefined, blocked);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("Renamed");
    }
    expect((await get(child + "/lineage")).parent.id).toBe(starter);
    db.query("UPDATE gateway_sessions SET hidden_at=unixepoch() WHERE id=?").run(starter);
    expect((await get(child + "/lineage")).parent).toBeNull();
    expect((await get(child + "/status")).parent_session_id).toBeNull();
    expect((await live({ active: false })).find((s) => s.id === child)?.spawned_from_id).toBeNull();
  });

  test("desktop metadata becomes an ended session with summary and de-duplicated tokens", async () => {
    const desktop = join(root, "desktop", "org", "user");
    const projects = join(root, "projects", "-tmp-ended-repo");
    mkdirSync(desktop, { recursive: true });
    mkdirSync(projects, { recursive: true });
    const id = "11111111-aaaa-bbbb-cccc-000000000001";
    writeFileSync(
      join(desktop, "local_one.json"),
      JSON.stringify({
        cliSessionId: id,
        cwd: "/tmp/ended-repo",
        title: "an old session",
        createdAt: 1_780_000_000_000,
        lastActivityAt: 1_780_000_500_000,
      }),
    );
    writeFileSync(
      join(desktop, "local_archived.json"),
      JSON.stringify({
        cliSessionId: "archived-one",
        cwd: "/tmp/x",
        isArchived: true,
      }),
    );
    const usage = (input: number, output: number, cache: number) => ({
      input_tokens: input,
      output_tokens: output,
      cache_creation_input_tokens: cache,
      cache_read_input_tokens: 999_999,
    });
    const lines = [
      {
        type: "user",
        message: { content: "<system-reminder>ignore me</system-reminder>" },
      },
      {
        type: "user",
        message: {
          content: [{ type: "text", text: "fix the flaky test please" }],
        },
      },
      { type: "assistant", message: { id: "m1", usage: usage(10, 20, 30) } },
      { type: "assistant", message: { id: "m1", usage: usage(10, 20, 30) } },
      { type: "assistant", message: { id: "m2", usage: usage(1, 2, 3) } },
    ];
    writeFileSync(join(projects, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));

    const adapter = claudeAdapter({
      registry: join(root, "empty-registry"),
      desktop: join(root, "desktop"),
      projects: join(root, "projects"),
    });
    await runSync([adapter], { force: true });
    await tokensSettled();

    const all = await live({ active: false });
    const row = all.find((r) => r.session_id === id);
    if (!row) throw new Error("Imported session is missing");
    expect(row).toMatchObject({
      agent: "claude",
      status: "stopped",
      name: "an old session",
      cwd: "/tmp/ended-repo",
      summary: "fix the flaky test please",
      tokens_used: 2_000_064,
      tokens_estimated: false,
    });
    expect(all.some((r) => r.session_id === "archived-one")).toBe(false);
    expect((await live()).some((r) => r.session_id === id)).toBe(false);
    const sqlite = getSqlite();
    expect(
      sqlite
        .query<{ tokens_version: number }, [string]>(
          "SELECT tokens_version FROM gateway_sessions WHERE id = ?",
        )
        .get(row.id)?.tokens_version,
    ).toBe(CLAUDE_TOKENS_VERSION);
    sqlite.run("UPDATE gateway_sessions SET tokens_used = 66, tokens_version = 0 WHERE id = ?", [
      row.id,
    ]);
    await runSync([adapter], { force: true });
    await tokensSettled();
    expect(
      (await live({ active: false })).find((session) => session.id === row.id)?.tokens_used,
    ).toBe(2_000_064);
    expect(
      sqlite
        .query<{ tokens_version: number }, [string]>(
          "SELECT tokens_version FROM gateway_sessions WHERE id = ?",
        )
        .get(row.id)?.tokens_version,
    ).toBe(CLAUDE_TOKENS_VERSION);
    const fresh = await adapter.list(
      new Map([
        [
          id,
          {
            lastActivityMs: Date.now(),
            tokensUsed: 2_000_064,
            tokensVersion: CLAUDE_TOKENS_VERSION,
          },
        ],
      ]),
    );
    expect(fresh.find((session) => session.externalId === id)?.tokens).toBeUndefined();
    sqlite.run("UPDATE gateway_sessions SET tokens_used = 66, tokens_version = 0 WHERE id = ?", [
      row.id,
    ]);
    await runSync(
      [
        claudeAdapter({
          registry: join(root, "empty-registry"),
          desktop: null,
          projects: join(root, "projects"),
        }),
      ],
      { force: true },
    );
    await tokensSettled();
    expect((await live({ active: false })).find((session) => session.id === row.id)).toMatchObject({
      tokens_used: 2_000_064,
      name: "an old session",
      status: "stopped",
    });
  });
});

describe("codex adapter", () => {
  test("should use readable cross-platform cwd fallbacks without changing named titles or cwd", async () => {
    const dbPath = join(root, "codex-titles.sqlite");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
      preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
      created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
      archived INTEGER)`);
    const ins = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const cwd = "\\\\?\\C:\\Projects\\orc";
    const cases = [
      ["empty", "", null, "", "orc"],
      ["native-path", cwd, null, "", "orc"],
      ["prompt", "C:/Projects/orc", null, "Fix the notifications", "Fix the notifications"],
      ["named", cwd, "Keep this title", "First prompt", "Keep this title"],
    ] as const;
    try {
      for (const [id, title, name, prompt] of cases)
        ins.run(id, title, name, cwd, "", prompt, 0, "/nope", 1, 1, 1, 1, 0);
    } finally {
      ins.finalize();
      db.close();
    }
    const rows = await codexAdapter(dbPath, { writer: () => false }).list(new Map());
    for (const [id, , , , expected] of cases)
      expect(rows.find((row) => row.externalId === id)).toMatchObject({ title: expected, cwd });
    expect(registryRecord({ pid: DEAD_PID, sessionId: "foreign-path", cwd })).toMatchObject({
      title: "orc",
      cwd,
    });
    expect(
      registryRecord({ pid: DEAD_PID, sessionId: "posix-path", cwd: "/home/nir/orc/" }).title,
    ).toBe("orc");
  });
  test("reads threads with exact tokens and a summary, skipping archived", async () => {
    const dbPath = join(root, "codex-state.sqlite");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
      preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
      created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
      archived INTEGER)`);
    const ins = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const rollout = join(root, "codex-state-rollout.jsonl");
    writeFileSync(rollout, "");
    utimesSync(rollout, 1_790_000_900, 1_790_000_900);
    ins.run(
      "cx-1",
      "Review the diff",
      null,
      "/tmp/cx",
      "review preview text",
      "first msg",
      2540869,
      rollout,
      1_790_000_000_000,
      1_790_000_000,
      1_790_000_900_000,
      1_790_000_900,
      0,
    );
    ins.run("cx-2", "archived", null, "/tmp/cx", "", "", 5, "/nope", 1, 1, 1, 1, 1);
    // An unfinalized statement keeps the file open, which blocks removing it on Windows.
    ins.finalize();
    db.close();

    await runSync([codexAdapter(dbPath)], { force: true });
    const rows = await live({ active: false, agent: "codex" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: "codex",
      session_id: "cx-1",
      name: "Review the diff",
      summary: "review preview text",
      cwd: "/tmp/cx",
      status: "stopped",
      tokens_used: 2540869,
      tokens_estimated: false,
    });
  });

  test("should not re-index a session whose activity only differs inside the stored second", async () => {
    const dbPath = join(root, "codex-activity.sqlite");
    const rollout = join(root, "rollout-activity.jsonl");
    writeFileSync(rollout, "");
    const activityMs = Math.floor(Date.now() / 1000) * 1000 + 999;
    utimesSync(rollout, activityMs / 1000, activityMs / 1000);
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
      preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
      created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
      archived INTEGER)`);
    db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "cx-activity",
      "activity",
      null,
      "/tmp/cx",
      "",
      "",
      10,
      rollout,
      activityMs,
      Math.floor(activityMs / 1000),
      activityMs,
      Math.floor(activityMs / 1000),
      0,
    );
    db.close();

    const adapter = codexAdapter(dbPath, { writer: () => false });
    const [first] = await adapter.list(new Map());
    expect(first?.usage).toBeFunction();
    if (!first) throw new Error("codex record missing");
    const known = new Map([
      [
        "cx-activity",
        {
          // The ledger keeps whole seconds; the millisecond remainder is not new work.
          lastActivityMs: Math.floor(activityMs / 1000) * 1000,
          tokensUsed: null,
          tokensVersion: 0,
          usageVersion: USAGE_EVENT_VERSION,
          session: first,
        },
      ],
    ]);
    const [second] = await adapter.list(known);
    expect(second?.usage).toBeUndefined();
  });

  test("should name the question and its tool while a live Codex session waits on request_user_input", async () => {
    const dbPath = join(root, "codex-question.sqlite");
    const asked = {
      timestamp: "2026-11-17T23:30:45.466Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_f141f9a0e5d24cefb62f33145e750eb9",
        arguments: '{"questions":[{"header":"Indentation","id":"indentation"}]}',
      },
    };
    const answered = {
      timestamp: "2026-11-17T23:31:01.850Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_f141f9a0e5d24cefb62f33145e750eb9",
        output: '{"answers":{"indentation":{"answers":["Tabs"]}}}',
      },
    };
    const waiting = join(root, "rollout-waiting.jsonl");
    const done = join(root, "rollout-answered.jsonl");
    writeFileSync(waiting, `${JSON.stringify(asked)}\n`);
    writeFileSync(done, `${JSON.stringify(asked)}\n${JSON.stringify(answered)}\n`);
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
      preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
      created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
      archived INTEGER)`);
    const now = Date.now();
    const ins = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const [id, rollout] of [
      ["cx-waiting", waiting],
      ["cx-answered", done],
    ] as const)
      ins.run(id, id, null, "/tmp/cx", "", "", 0, rollout, now, now / 1000, now, now / 1000, 0);
    ins.finalize();
    db.close();
    const rows = await codexAdapter(dbPath, { writer: () => true }).list(new Map());
    expect(
      Object.fromEntries(
        rows.map((row) => [row.externalId, [row.pendingHuman, row.waitingFor ?? null]]),
      ),
    ).toEqual({
      "cx-waiting": [true, { reason: "question", tool: "request_user_input" }],
      "cx-answered": [false, null],
    });
  });
});

describe("claude adapter: missing transcript", () => {
  test("settles a registry session with no transcript and keeps its lifetime total", async () => {
    const dir = join(root, "registry-without-transcript");
    mkdirSync(dir);
    const id = "0f0f0f0f-1111-4222-8333-444444444444";
    writeFileSync(
      join(dir, "987654.json"),
      JSON.stringify({
        pid: DEAD_PID,
        sessionId: id,
        cwd: "/tmp/some-repo",
        status: "stopped",
        startedAt: 1_790_000_000_000,
        updatedAt: 1_790_000_100_000,
      }),
    );
    const adapter = claudeAdapter({ registry: dir, desktop: null, projects: null });
    const [fresh] = await adapter.list(new Map());
    if (!fresh) throw new Error("claude record missing");
    expect(fresh.usageVersion).toBe(USAGE_EVENT_VERSION);
    expect(await fresh.usage?.()).toEqual({
      events: [],
      tokens: 0,
      model: null,
      source: "lifetime",
    });

    const [known] = await adapter.list(
      new Map([
        [
          id,
          {
            lastActivityMs: 1_790_000_100_000,
            tokensUsed: 321,
            usageVersion: 0,
            session: fresh,
          },
        ],
      ]),
    );
    const usage = await known?.usage?.();
    expect(usage?.tokens).toBe(321);
    expect(usage?.events).toEqual([
      {
        key: "session",
        ts: 1_790_000_100_000,
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        otherTokens: 321,
        estimated: true,
      },
    ]);
  });

  test("settles a known session whose registry entry and transcript are both gone", async () => {
    const dir = join(root, "registry-empty");
    mkdirSync(dir);
    const id = "0f0f0f0f-1111-4222-8333-555555555555";
    const lastActivityAt = new Date(1_790_000_100_000);
    const [record] = await claudeAdapter({ registry: dir, desktop: null, projects: null }).list(
      new Map([
        [
          id,
          {
            lastActivityMs: lastActivityAt.getTime(),
            tokensUsed: 99,
            usageVersion: 0,
            session: {
              backend: "claude",
              externalId: id,
              title: "New session",
              status: "stopped" as const,
              createdAt: new Date(1_790_000_000_000),
              lastActivityAt,
            },
          },
        ],
      ]),
    );
    expect(record?.usageVersion).toBe(USAGE_EVENT_VERSION);
    expect(await record?.usage?.()).toMatchObject({ tokens: 99 });
  });
});

describe("usage indexing backlog", () => {
  test("drains more than one queue batch through follow-up syncs of that backend only", async () => {
    const total = 45;
    const base = Math.floor(Date.now() / 1000) * 1000;
    const adapter: SessionAdapter = {
      backend: "pi",
      minIntervalMs: 1,
      list: async (known) =>
        Array.from({ length: total }, (_, index) => {
          const externalId = `backlog-${index}`;
          const before = known.get(externalId);
          const activity = base - (total - index) * 1000;
          return {
            backend: "pi",
            externalId,
            title: `backlog ${index}`,
            status: "stopped" as const,
            createdAt: new Date(base),
            lastActivityAt: new Date(activity),
            ...(before?.usageVersion === USAGE_EVENT_VERSION
              ? {}
              : {
                  usageVersion: USAGE_EVENT_VERSION,
                  usage: async () => ({
                    tokens: 3,
                    model: "backlog-model",
                    events: [
                      {
                        key: "request",
                        ts: activity,
                        model: "backlog-model",
                        inputTokens: 3,
                        outputTokens: 0,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                        reasoningTokens: 0,
                        otherTokens: 0,
                        estimated: false,
                      },
                    ],
                  }),
                }),
          };
        }),
    };
    let idleLists = 0;
    const idle: SessionAdapter = {
      backend: "opencode",
      minIntervalMs: 60_000,
      list: async () => {
        idleLists++;
        return [];
      },
    };
    const stop = startSessionWatcher({ adapters: [adapter, idle], registryDir: null });
    let indexed = 0;
    try {
      for (let attempt = 0; attempt < 100 && indexed < total; attempt++) {
        await Bun.sleep(100);
        indexed =
          getSqlite()
            .query<{ n: number }, []>(
              `SELECT count(DISTINCT s.id) AS n FROM usage_events e
               JOIN gateway_sessions s ON s.id = e.session_id
               WHERE s.runtime_session_id LIKE 'backlog-%'`,
            )
            .get()?.n ?? 0;
      }
    } finally {
      stop();
    }
    expect(indexed).toBe(total);
    expect(idleLists).toBe(1);
  }, 15_000);
});

describe("cursor adapter", () => {
  test("should resolve the native state database on every supported platform", () => {
    expect(cursorStateDbPath("win32", "/home", { APPDATA: "/roaming" })).toBe(
      join("/roaming", "Cursor", "User", "globalStorage", "state.vscdb"),
    );
    expect(cursorStateDbPath("win32", "/home", {})).toBe(
      join("/home", "AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb"),
    );
    expect(cursorStateDbPath("darwin", "/home", {})).toBe(
      join(
        "/home",
        "Library",
        "Application Support",
        "Cursor",
        "User",
        "globalStorage",
        "state.vscdb",
      ),
    );
    expect(cursorStateDbPath("linux", "/home", { XDG_CONFIG_HOME: "/config" })).toBe(
      join("/config", "Cursor", "User", "globalStorage", "state.vscdb"),
    );
    expect(cursorStateDbPath("linux", "/home", {})).toBe(
      join("/home", ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
    );
  });

  test("agent transcripts become sessions with an estimated token count", async () => {
    const dir = join(root, "cursor-target");
    const projects = join(root, "cursor-projects");
    mkdirSync(join(dir, "my-proj"), { recursive: true });
    const slug = join(dir, "my-proj")
      .replace(/^([A-Za-z]):/, "$1")
      .replace(/^[\\/]/, "")
      .replaceAll(/[\\/]/g, "-");
    expect(resolveSlugPath(slug)).toBe(join(dir, "my-proj"));

    const id = "c1adfec3-6b47-4794-af89-276b33218906";
    const transcript = join(projects, slug, "agent-transcripts", id);
    mkdirSync(transcript, { recursive: true });
    const body = JSON.stringify({
      role: "user",
      message: {
        content: [
          {
            type: "text",
            text: "<user_query>\nbuild the slack worker\n</user_query>",
          },
        ],
      },
    });
    writeFileSync(join(transcript, `${id}.jsonl`), body);
    utimesSync(join(transcript, `${id}.jsonl`), 1_700_000_000, 1_700_000_000);

    await runSync([cursorAdapter({ projects, stateDb: null })], {
      force: true,
    });
    const rows = await live({ active: false, agent: "cursor" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: "cursor",
      session_id: id,
      name: "build the slack worker",
      cwd: join(dir, "my-proj"),
      status: "stopped",
      tokens_used: Math.round(body.length / 4),
      tokens_estimated: true,
    });
  });
  test("should expose an active composer through the live API and retain ended history", async () => {
    const dbPath = join(root, "cursor-state.vscdb");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)");
    const statement = db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)");
    const now = Date.now();
    for (const [id, updated, archived] of [
      ["cursor-active", now, false],
      ["cursor-ended", now - 60_000, false],
      ["cursor-archived", now, true],
    ] as const) {
      statement.run(
        `composerData:${id}`,
        JSON.stringify({
          name: id,
          createdAt: now - 120_000,
          lastUpdatedAt: updated,
          contextTokensUsed: 1234,
          isArchived: archived,
          fullConversationHeadersOnly: [{ grouping: { textPreview: "Cursor prompt" } }],
        }),
      );
    }
    statement.finalize();
    db.close();
    const adapter = cursorAdapter({ projects: null, stateDb: dbPath });
    expect(adapter.minIntervalMs).toBe(30_000);
    await runSync([adapter], { force: true });
    expect(await live({ agent: "cursor" })).toMatchObject([
      {
        session_id: "cursor-active",
        agent: "cursor",
        status: "running",
        summary: "Cursor prompt",
        tokens_used: 1234,
      },
    ]);
    const rows = await live({ active: false, agent: "cursor" });
    expect(rows.map((row) => row.session_id).sort()).toEqual([
      "c1adfec3-6b47-4794-af89-276b33218906",
      "cursor-active",
      "cursor-ended",
    ]);
    expect(rows.find((row) => row.session_id === "cursor-ended")?.status).toBe("stopped");
  });
});

test("failed Codex filesystem discovery preserves previously visible running sessions", async () => {
  const now = new Date();
  await runSync(
    [
      {
        backend: "codex",
        minIntervalMs: 0,
        list: async () => [
          {
            backend: "codex",
            externalId: "codex-retained-on-disconnect",
            title: "Retained session",
            status: "running",
            createdAt: now,
            lastActivityAt: now,
          },
        ],
      },
    ],
    { force: true },
  );
  const adapter = codexAdapter("/unreachable/state.sqlite", {
    runtime: {
      ...hostRuntime(LOCAL_HOST),
      isFile: async () => {
        throw new SshError("Connection reset by peer");
      },
    },
  });
  const result = await runSync([adapter], { force: true });
  expect(result[0]?.error).toContain("Connection reset");
  expect(await live({ agent: "codex" })).toMatchObject([
    { session_id: "codex-retained-on-disconnect", status: "running" },
  ]);
});

test("lists Claude sessions from every configured account directory", async () => {
  const base = mkdtempSync(join(tmpdir(), "orc-accounts-claude-"));
  try {
    const ids = ["account-a-session", "account-b-session"];
    const projectsDirs: string[] = [];
    const registryDirs: string[] = [];
    for (const [index, id] of ids.entries()) {
      const account = join(base, `account-${index}`);
      const projects = join(account, "projects");
      const registryDir = join(account, "sessions");
      mkdirSync(projects, { recursive: true });
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, `${id}.json`),
        JSON.stringify({
          pid: DEAD_PID,
          sessionId: id,
          cwd: `/tmp/account-${index}`,
          name: `Account ${index}`,
          status: "idle",
        }),
      );
      writeFileSync(
        join(projects, `${id}.jsonl`),
        JSON.stringify({ type: "user", message: { content: `prompt ${index}` } }),
      );
      projectsDirs.push(projects);
      registryDirs.push(registryDir);
    }
    const rows = await claudeAdapter({
      registry: registryDirs,
      desktop: null,
      projects: projectsDirs,
    }).list(new Map());
    expect(rows.map((row) => row.externalId).sort()).toEqual(ids);
    for (const row of rows)
      expect(row.transcriptPath).toContain(
        join(base, row.externalId === ids[0] ? "account-0" : "account-1"),
      );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("lists Codex threads from every configured account database", async () => {
  const base = mkdtempSync(join(tmpdir(), "orc-accounts-codex-"));
  try {
    const databases: string[] = [];
    for (const [index, id] of ["codex-a-thread", "codex-b-thread"].entries()) {
      const account = join(base, `account-${index}`);
      mkdirSync(join(account, "sessions"), { recursive: true });
      const database = join(account, "state_5.sqlite");
      const db = new Database(database);
      db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
        preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
        created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
        archived INTEGER)`);
      const insert = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
      insert.run(
        id,
        `Thread ${index}`,
        null,
        `/tmp/cx-${index}`,
        "",
        "",
        0,
        "/nope",
        1,
        1,
        1,
        1,
        0,
      );
      insert.finalize();
      db.close();
      databases.push(database);
    }
    const rows = await codexAdapter(undefined, { dbPaths: databases, writer: () => false }).list(
      new Map(),
    );
    expect(rows.map((row) => row.externalId).sort()).toEqual(["codex-a-thread", "codex-b-thread"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a corrupt Codex account database does not hide the healthy homes", async () => {
  const base = mkdtempSync(join(tmpdir(), "orc-accounts-codex-corrupt-"));
  try {
    const healthy = join(base, "healthy");
    mkdirSync(join(healthy, "sessions"), { recursive: true });
    const database = join(healthy, "state_5.sqlite");
    const db = new Database(database);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
      preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
      created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
      archived INTEGER)`);
    const insert = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    insert.run(
      "healthy-thread",
      "Healthy",
      null,
      "/tmp/healthy",
      "",
      "",
      0,
      "/nope",
      1,
      1,
      1,
      1,
      0,
    );
    insert.finalize();
    db.close();
    const corrupt = join(base, "corrupt", "state_5.sqlite");
    mkdirSync(join(base, "corrupt"), { recursive: true });
    writeFileSync(corrupt, "this is not a sqlite database");
    const rows = await codexAdapter(undefined, {
      dbPaths: [corrupt, database],
      writer: () => false,
    }).list(new Map());
    expect(rows.map((row) => row.externalId)).toEqual(["healthy-thread"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("duplicate session ids across Claude homes keep the first home's record together", async () => {
  const base = mkdtempSync(join(tmpdir(), "orc-accounts-claude-dup-"));
  try {
    const id = "shared-session";
    const projectsDirs: string[] = [];
    const registryDirs: string[] = [];
    for (const [index, cwd] of ["/tmp/first", "/tmp/second"].entries()) {
      const account = join(base, `account-${index}`);
      const projects = join(account, "projects");
      const registryDir = join(account, "sessions");
      mkdirSync(projects, { recursive: true });
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, `${id}.json`),
        JSON.stringify({
          pid: DEAD_PID,
          sessionId: id,
          cwd,
          name: `Account ${index}`,
          status: "idle",
        }),
      );
      writeFileSync(
        join(projects, `${id}.jsonl`),
        JSON.stringify({ type: "user", message: { content: `prompt ${index}` } }),
      );
      projectsDirs.push(projects);
      registryDirs.push(registryDir);
    }
    const rows = await claudeAdapter({
      registry: registryDirs,
      desktop: null,
      projects: projectsDirs,
    }).list(new Map());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cwd).toBe("/tmp/first");
    expect(rows[0]?.transcriptPath).toContain(join(base, "account-0"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("duplicate thread ids across Codex homes keep the first home's record", async () => {
  const base = mkdtempSync(join(tmpdir(), "orc-accounts-codex-dup-"));
  try {
    const databases: string[] = [];
    for (const [index, cwd] of ["/tmp/first", "/tmp/second"].entries()) {
      const account = join(base, `account-${index}`);
      mkdirSync(join(account, "sessions"), { recursive: true });
      const database = join(account, "state_5.sqlite");
      const db = new Database(database);
      db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT,
        preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT,
        created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER,
        archived INTEGER)`);
      const insert = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
      insert.run("shared-thread", `Thread ${index}`, null, cwd, "", "", 0, "/nope", 1, 1, 1, 1, 0);
      insert.finalize();
      db.close();
      databases.push(database);
    }
    const rows = await codexAdapter(undefined, { dbPaths: databases, writer: () => false }).list(
      new Map(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cwd).toBe("/tmp/first");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

describe("incremental discovery", () => {
  test("a change to one transcript re-reads only that file", async () => {
    const base = join(root, "incremental");
    const projects = join(base, "projects");
    const sessions = join(base, "sessions");
    mkdirSync(join(projects, "-repo"), { recursive: true });
    mkdirSync(sessions);
    const ids = ["0f2b1c3e-1111-4a1a-9a1a-000000000001", "0f2b1c3e-2222-4a1a-9a1a-000000000002"];
    const transcript = (id: string) => join(projects, "-repo", `${id}.jsonl`);
    const title = (id: string, value: string) =>
      writeFileSync(
        transcript(id),
        `${JSON.stringify({ type: "custom-title", customTitle: value })}\n`,
        {
          flag: "a",
        },
      );
    ids.forEach((id, index) => {
      writeFileSync(
        join(sessions, `${DEAD_PID + index}.json`),
        JSON.stringify({ pid: DEAD_PID + index, sessionId: id, cwd: "/tmp/repo" }),
      );
      title(id, `first ${index}`);
    });
    const local = hostRuntime(LOCAL_HOST);
    const calls = { listFiles: 0, stat: [] as string[] };
    const runtime = Object.assign(Object.create(local), {
      listFiles: (path: string, max?: number) => {
        calls.listFiles++;
        return local.listFiles(path, max);
      },
      stat: (path: string) => {
        calls.stat.push(path);
        return local.stat(path);
      },
    });
    const adapter = claudeAdapter({ registry: sessions, desktop: null, projects }, runtime);
    const titles = async (changed?: ReadonlySet<string>) =>
      Object.fromEntries(
        (await adapter.list(new Map(), changed)).map((record) => [record.externalId, record.title]),
      );
    expect(await titles()).toEqual({
      [ids[0] as string]: "first 0",
      [ids[1] as string]: "first 1",
    });
    await Bun.sleep(20);
    for (const [index, id] of ids.entries()) title(id, `second ${index}`);
    calls.listFiles = 0;
    calls.stat = [];
    expect(await titles(new Set([transcript(ids[0] as string)]))).toEqual({
      [ids[0] as string]: "second 0",
      [ids[1] as string]: "first 1",
    });
    expect(calls).toEqual({ listFiles: 0, stat: [transcript(ids[0] as string)] });
    expect(await titles()).toEqual({
      [ids[0] as string]: "second 0",
      [ids[1] as string]: "second 1",
    });
  });

  test("a Cursor change finds the workspace folder of a composer created after the last full pass", async () => {
    const user = join(root, "cursor-incremental", "User");
    const stateDb = join(user, "globalStorage", "state.vscdb");
    mkdirSync(join(user, "globalStorage"), { recursive: true });
    const global = new Database(stateDb);
    global.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)");
    const workspace = (hash: string, folder: string, id: string) => {
      const dir = join(user, "workspaceStorage", hash);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "workspace.json"), JSON.stringify({ folder: `file://${folder}` }));
      const db = new Database(join(dir, "state.vscdb"));
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      db.prepare("INSERT INTO ItemTable VALUES (?, ?)").run(
        "composer.composerData",
        JSON.stringify({ allComposers: [{ composerId: id }] }),
      );
      db.close();
      global
        .prepare("INSERT INTO cursorDiskKV VALUES (?, ?)")
        .run(`composerData:${id}`, JSON.stringify({ name: id, createdAt: 1, lastUpdatedAt: 1 }));
    };
    workspace("first", "/tmp/cursor-first", "composer-first");
    const adapter = cursorAdapter({ projects: null, stateDb });
    const folders = async (changed?: ReadonlySet<string>) =>
      Object.fromEntries(
        (await adapter.list(new Map(), changed)).map((record) => [record.externalId, record.cwd]),
      );
    expect(await folders()).toEqual({ "composer-first": "/tmp/cursor-first" });
    workspace("second", "/tmp/cursor-second", "composer-second");
    global.close();
    expect(await folders(new Set([stateDb]))).toEqual({
      "composer-first": "/tmp/cursor-first",
      "composer-second": "/tmp/cursor-second",
    });
  });

  test("the watcher hands changed paths to the adapter that owns them", async () => {
    const watched = join(root, "routed");
    mkdirSync(watched);
    const seen: { backend: string; changed: string[] | null }[] = [];
    const recording = (backend: string): SessionAdapter => ({
      backend,
      minIntervalMs: 0,
      list: async (_known, changed) => {
        const paths = changed && [...changed].filter((path) => path !== watched).sort();
        if (!paths || paths.length) seen.push({ backend, changed: paths ?? null });
        return [];
      },
    });
    const files = ["a.json", "b.json", "c.json"].map((name) => join(watched, name));
    const stop = startSessionWatcher({
      adapters: [recording("claude"), recording("codex")],
      registryDir: watched,
    });
    try {
      for (let i = 0; i < 50 && seen.length < 2; i++) await Bun.sleep(50);
      expect(seen).toEqual([
        { backend: "claude", changed: null },
        { backend: "codex", changed: null },
      ]);
      await Bun.sleep(300);
      seen.length = 0;
      for (const file of files) writeFileSync(file, "{}");
      for (let i = 0; i < 60; i++) {
        await Bun.sleep(50);
        if (new Set(seen.flatMap((entry) => entry.changed ?? [])).size === files.length) break;
      }
    } finally {
      stop();
    }
    expect(seen.every((entry) => entry.backend === "claude" && entry.changed !== null)).toBe(true);
    expect(new Set(seen.flatMap((entry) => entry.changed ?? []))).toEqual(new Set(files));
    expect(seen.length).toBeLessThanOrEqual(2);
  });
});

test("a terminal child's new status and its parent's notice are saved together", async () => {
  const db = getSqlite();
  const childId = crypto.randomUUID();
  writeEntry(process.pid, childId, "busy");
  await runSync([claude()], { force: true });
  db.query(
    `INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status, title)
     VALUES ('atomic-parent', '__live-sessions__', 'codex', 'direct', 'atomic-parent', 'idle', 'parent')`,
  ).run();
  db.query(
    "UPDATE gateway_sessions SET spawned_from_session_id = 'atomic-parent' WHERE runtime_session_id = ?",
  ).run(childId);
  const mails = new SessionMessageStore(db);
  const ask = (body: string) => {
    mails.enqueue(
      { session_id: childId, body, mode: "queue" },
      { kind: "session", session_id: "atomic-parent", backend: "codex", label: "parent" },
    );
    mails.deliver(
      mails.claim("claude", childId).map((entry) => entry.id),
      "hook",
    );
  };
  const enqueue = SessionMessageStore.prototype.enqueue;
  const saved: unknown[] = [];
  const spy = spyOn(SessionMessageStore.prototype, "enqueue").mockImplementation(function (
    this: SessionMessageStore,
    ...args
  ) {
    saved.push([db.inTransaction, storedStatus(childId)]);
    return enqueue.apply(this, args);
  });
  try {
    ask("first");
    saved.length = 0;
    writeEntry(process.pid, childId, "idle");
    await runSync([claude()], { force: true });
    expect(saved).toEqual([[true, "idle"]]);

    ask("second");
    saved.length = 0;
    unlinkSync(join(registry, `${process.pid}.json`));
    await runSync([claude()], { force: true });
    expect(saved).toEqual([[true, "stopped"]]);
  } finally {
    spy.mockRestore();
  }
});
