import { afterAll, beforeAll, expect, test } from "bun:test";
import { ChatThreadSchema } from "@orc/core/chat";
import { ChatStore } from "@orc/db/chat";
import { getDb, getSqlite } from "@orc/db/client";
import { bridge_chats, gateway_sessions, tasks } from "@orc/db/schema";
import { ScratchpadStore } from "@orc/db/scratchpads";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(teardownTestApp);

test("session artifact links resolve chat, live and native IDs and exclude other sessions", async () => {
  const chat = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Cart rounding",
    config: { agent: "claude" },
    cwd: "/demo/shop",
    host: null,
    runtimeId: "native-cart",
    sourceId: "live-cart",
    backend: "claude",
    updatedAt: Date.now(),
    messages: [],
  });
  new ChatStore(getSqlite()).save(chat);
  const issue = "https://github.com/demo/shop/issues/12";
  getDb()
    .insert(tasks)
    .values([
      {
        id: "created-cart",
        title: "Verify rounding",
        origin_session_id: chat.id,
        github_issue: issue,
      },
      { id: "linked-cart", title: "Cart issue", github_issue: issue },
      {
        id: "other-task",
        title: "Unrelated task",
        origin_session_id: "other",
        github_issue: "https://github.com/demo/shop/issues/13",
      },
    ])
    .run();
  getDb()
    .insert(bridge_chats)
    .values({ id: "artifacts-test", platform: "telegram", chat_id: "artifacts-test" })
    .run();
  getDb()
    .insert(gateway_sessions)
    .values({
      id: "live-cart",
      chat_id: "artifacts-test",
      backend: "claude",
      mode: "terminal",
      runtime_session_id: "native-cart",
      task_id: "linked-cart",
    })
    .run();
  const store = new ScratchpadStore(getSqlite());
  store.create({
    kind: "doc",
    title: "Native notes",
    content: "private notes",
    session_id: "native-cart",
  });
  store.create({
    kind: "doc",
    title: "Live notes",
    content: "private notes",
    session_id: "live-cart",
  });
  store.create({
    kind: "doc",
    title: "Unrelated notes",
    content: "other notes",
    session_id: "other",
  });

  const headers = { "X-Orc-Session-Id": chat.id };
  const task = await req(app, "POST", "/tasks", { title: "Check discounts" }, headers);
  expect(task.status).toBe(201);
  const taskId = (await task.json()).id;
  const pad = await req(
    app,
    "POST",
    "/scratchpads",
    { kind: "doc", title: "Chat notes", content: "private notes" },
    headers,
  );
  expect(pad.status).toBe(201);

  for (const id of [chat.id, "live-cart", "native-cart"]) {
    const path = `/sessions/live/${id}/artifacts`;
    const res = await req(app, "GET", path);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scratchpads.map((pad: { title: string }) => pad.title).sort()).toEqual([
      "Chat notes",
      "Live notes",
      "Native notes",
    ]);
    expect(body.scratchpads[0]).not.toHaveProperty("content");
    expect(body.tasks).toHaveLength(2);
    expect(body.tasks).toContainEqual({ id: "created-cart", title: "Verify rounding" });
    expect(body.tasks).toContainEqual({ id: taskId, title: "Check discounts" });
    expect(body.issues.map((item: { url: string }) => item.url)).toEqual([issue]);
  }
  expect((await app.request(`/api/sessions/live/${chat.id}/artifacts`)).status).toBe(401);
  expect((await req(app, "GET", "/sessions/live/missing/artifacts")).status).toBe(404);
});
