import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getDb } from "@orcai/db/client";
import { gateway_sessions, projects } from "@orcai/db/schema";
import type { createApp } from "../server.js";
import { LIVE_CHAT_ID } from "../sessions/common.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;

const seed = (
  id: string,
  minute: number,
  extra: Partial<typeof gateway_sessions.$inferInsert> = {},
): typeof gateway_sessions.$inferInsert => ({
  id,
  chat_id: LIVE_CHAT_ID,
  backend: "codex",
  mode: "direct",
  runtime_session_id: `native-${id}`,
  title: id,
  status: "running",
  tokens_used: 10,
  transcript_path: `/tmp/${id}.jsonl`,
  last_activity_at: new Date(Date.UTC(2026, 11, 17, 10, minute)),
  ...extra,
});

beforeAll(async () => {
  app = setupTestApp();
  getDb()
    .insert(projects)
    .values({ id: "elsewhere", name: "Elsewhere", scope: "/tmp/elsewhere" })
    .run();
  await getDb()
    .insert(gateway_sessions)
    .values([
      seed("ids-a", 1),
      seed("ids-b", 3),
      seed("ids-c", 2, { status: "stopped" }),
      seed("ids-hidden", 4, { hidden_at: new Date() }),
      seed("ids-other-project", 5, { project_id: "elsewhere" }),
    ]);
});

afterAll(() => {
  teardownTestApp();
});

async function live(query: string) {
  const res = await req(app, "GET", `/sessions/live?${query}`);
  return { status: res.status, body: (await res.json()) as { sessions: { id: string }[] } };
}

describe("GET /sessions/live?ids=", () => {
  test("returns only the requested rows, newest activity first", async () => {
    const { status, body } = await live("active=false&ids=ids-a,ids-b,ids-c");
    expect(status).toBe(200);
    expect(body.sessions.map((s) => s.id)).toEqual(["ids-b", "ids-c", "ids-a"]);
  });

  test("leaves out requested rows that fail the list filters", async () => {
    const active = await live("active=true&ids=ids-a,ids-c");
    expect(active.body.sessions.map((s) => s.id)).toEqual(["ids-a"]);
    const hidden = await live("active=false&ids=ids-hidden");
    expect(hidden.body.sessions).toEqual([]);
    const shown = await live("active=false&include_hidden=true&ids=ids-hidden");
    expect(shown.body.sessions.map((s) => s.id)).toEqual(["ids-hidden"]);
    const scoped = await live("active=false&project_id=unassigned&ids=ids-a,ids-other-project");
    expect(scoped.body.sessions.map((s) => s.id)).toEqual(["ids-a"]);
  });

  test("ignores unknown ids, duplicates and empty entries", async () => {
    const { body } = await live("active=false&ids=ids-a,,ids-a,thread-x,native-ids-b");
    expect(body.sessions.map((s) => s.id)).toEqual(["ids-a"]);
  });

  test("returns the same row shape as the full list", async () => {
    const full = await live("active=false&limit=5000");
    const one = await live("active=false&ids=ids-b");
    expect(one.body.sessions[0]).toEqual(full.body.sessions.find((s) => s.id === "ids-b"));
  });

  test("rejects ids with task_id or include_children", async () => {
    expect((await live("ids=ids-a&task_id=t1")).status).toBe(400);
    expect((await live("ids=ids-a&include_children=true")).status).toBe(400);
  });

  test("rejects more than 200 ids", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `s${i}`).join(",");
    expect((await live(`ids=${ids}`)).status).toBe(400);
    const max = Array.from({ length: 200 }, (_, i) => `s${i}`).join(",");
    expect((await live(`ids=${max}`)).status).toBe(200);
  });
});
