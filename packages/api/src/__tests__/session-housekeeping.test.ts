import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSqlite } from "@orcai/db/client";
import type { createApp } from "../server.js";
import { runSync } from "../session-watcher.js";
import { claudeAdapter } from "../sessions/claude.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
const root = mkdtempSync(join(tmpdir(), "orc-housekeeping-"));
const A = "aaaaaaaa-1111-4222-8333-000000000151";
const B = "bbbbbbbb-1111-4222-8333-000000000152";

type Row = {
  id: string;
  session_id: string | null;
  name: string | null;
  renamed?: boolean;
  hidden?: boolean;
};

const writeSession = (pid: number, id: string, name: string) =>
  writeFileSync(
    join(root, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: id,
      cwd: "/tmp/x",
      name,
      status: "idle",
    }),
  );

const live = async (query = ""): Promise<Row[]> => {
  const res = await req(app, "GET", `/sessions/live?active=false${query}`);
  return (await res.json()).sessions as Row[];
};

const bySession = async (id: string, query = ""): Promise<Row | undefined> =>
  (await live(query)).find((row) => row.session_id === id);

beforeAll(async () => {
  app = setupTestApp();
  mkdirSync(root, { recursive: true });
  writeSession(process.pid, A, "native-a");
  // B has to look live: the live list hides stopped native-chat sessions that have no
  // transcript (#472), and a dead pid counts as stopped. pid 1 only exists on Linux,
  // so use the runner's parent, which is alive on every platform.
  writeSession(process.ppid, B, "native-b");
  await runSync([claudeAdapter({ registry: root, desktop: null, projects: null })], {
    force: true,
  });
});

afterAll(() => {
  teardownTestApp();
  rmSync(root, { recursive: true, force: true });
});

describe("session rename and hide", () => {
  test("keeps the agent title until a human renames the session", async () => {
    const row = await bySession(A);
    expect(row).toMatchObject({ name: "native-a", renamed: false, hidden: false });
  });

  test("a rename is shown, survives a re-sync, and can be reverted", async () => {
    const row = await bySession(A);
    const renamed = await (
      await req(app, "PATCH", `/sessions/live/${row?.id}`, { display_title: "  My thread  " })
    ).json();
    expect(renamed).toMatchObject({ name: "My thread", renamed: true });

    await runSync([claudeAdapter({ registry: root, desktop: null, projects: null })], {
      force: true,
    });
    expect(await bySession(A)).toMatchObject({ name: "My thread", renamed: true });

    const reverted = await (
      await req(app, "PATCH", `/sessions/live/${row?.id}`, { display_title: null })
    ).json();
    expect(reverted).toMatchObject({ name: "native-a", renamed: false });
  });

  test("a hidden session leaves the default list and returns when asked for", async () => {
    const row = await bySession(B);
    const hidden = await (
      await req(app, "PATCH", `/sessions/live/${row?.id}`, { hidden: true })
    ).json();
    expect(hidden).toMatchObject({ hidden: true });

    expect(await bySession(B)).toBeUndefined();
    expect(await bySession(B, "&include_hidden=true")).toMatchObject({ hidden: true });

    await runSync([claudeAdapter({ registry: root, desktop: null, projects: null })], {
      force: true,
    });
    expect(await bySession(B)).toBeUndefined();

    const shown = await (
      await req(app, "PATCH", `/sessions/live/${row?.id}`, { hidden: false })
    ).json();
    expect(shown).toMatchObject({ hidden: false });
    expect(await bySession(B)).toMatchObject({ hidden: false });
  });

  test("hiding twice keeps the original hide time", async () => {
    const row = await bySession(B);
    await req(app, "PATCH", `/sessions/live/${row?.id}`, { hidden: true });
    const first = (await bySession(B, "&include_hidden=true"))?.hidden;
    await req(app, "PATCH", `/sessions/live/${row?.id}`, { hidden: true });
    expect(first).toBe(true);
    await req(app, "PATCH", `/sessions/live/${row?.id}`, { hidden: false });
  });

  test("an empty patch, an unknown session and an overlong name are refused", async () => {
    const row = await bySession(A);
    expect((await req(app, "PATCH", `/sessions/live/${row?.id}`, {})).status).toBe(400);
    expect((await req(app, "PATCH", "/sessions/live/missing", { hidden: true })).status).toBe(404);
    expect(
      (
        await req(app, "PATCH", `/sessions/live/${row?.id}`, {
          display_title: "x".repeat(201),
        })
      ).status,
    ).toBe(400);
  });

  test("a task link still updates through the same route", async () => {
    const row = await bySession(A);
    const task = await (await req(app, "POST", "/tasks", { title: "housekeeping" })).json();
    const path = `/sessions/live/${row?.id}`;
    expect(
      (await req(app, "PATCH", path, { association: { target: { kind: "task", id: task.id } } }))
        .status,
    ).toBe(200);
    const linked = await (await req(app, "GET", `${path}/artifacts`)).json();
    expect(linked.tasks).toContainEqual(expect.objectContaining({ id: task.id, attached: true }));
  });
});

test("runner sessions default to hidden in either discovery order and stay visible after restore", async () => {
  const db = getSqlite();
  const insert =
    db.query(`INSERT INTO gateway_sessions(id, chat_id, backend, mode, runtime_session_id, execution_host)
    VALUES (?, ?, 'claude', 'direct', ?, ?)`);
  insert.run("flow", "__task-loop__", null, null);
  insert.run("watched", "__live-sessions__", "flow-native", null);
  insert.run("remote", "__live-sessions__", "flow-native", "other-host");
  db.query("UPDATE gateway_sessions SET runtime_session_id=? WHERE id='flow'").run("flow-native");
  insert.run("job", "__task-loop__", "job-native", null);
  insert.run("later", "__live-sessions__", "job-native", null);
  const visible = await live();
  expect(visible.find((row) => row.id === "remote")).toMatchObject({
    automatic: false,
    hidden: false,
  });
  const all = await live("&include_hidden=true");
  for (const id of ["watched", "later"]) {
    expect(visible.some((row) => row.id === id)).toBe(false);
    expect(all.find((row) => row.id === id)).toMatchObject({ automatic: true, hidden: true });
  }
  await req(app, "PATCH", "/sessions/live/watched", { hidden: false });
  insert.run("resume", "__task-loop__", "flow-native", null);
  expect((await live()).find((row) => row.id === "watched")).toMatchObject({
    automatic: true,
    hidden: false,
  });
});
