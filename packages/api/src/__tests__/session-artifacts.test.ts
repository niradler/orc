import { afterAll, beforeAll, expect, test } from "bun:test";
import { ChatThreadSchema } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { bridge_chats, gateway_sessions, projects, tasks } from "@orcai/db/schema";
import { ScratchpadStore } from "@orcai/db/scratchpads";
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
      { id: "linked-cart", title: "Cart issue", github_issue: issue, github_issue_id: "12" },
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
  const before = await req(app, "GET", `/tasks/${taskId}/flow`);
  expect(before.status).toBe(200);
  expect(await before.json()).toBeNull();
  const attached = await req(app, "POST", `/tasks/${taskId}/flow`, {
    start: true,
    definition: {
      name: "discount-review",
      entry: "review",
      nodes: { review: { kind: "human", prompt: "Check discounts" }, done: { kind: "terminal" } },
      edges: [{ from: "review", to: "done", when: { outcome: "pass" } }],
    },
  });
  expect(attached.status).toBe(200);
  const { flow_run_id } = await attached.json();
  const pad = await req(
    app,
    "POST",
    "/scratchpads",
    { kind: "doc", title: "Chat notes", content: "private notes" },
    headers,
  );
  expect(pad.status).toBe(201);
  const viaMcp = await req(app, "POST", `/mcp/tool?session=${chat.id}`, {
    name: "pad_create",
    args: { kind: "doc", title: "Agent pad", content: "agent notes" },
  });
  expect(viaMcp.status).toBe(200);
  const unlinked = await req(
    app,
    "POST",
    "/scratchpads",
    {
      kind: "doc",
      title: "Unlinked pad",
      content: "private notes",
      session_id: null,
    },
    headers,
  );
  expect(unlinked.status).toBe(201);

  for (const id of [chat.id, "live-cart", "native-cart"]) {
    const path = `/sessions/live/${id}/artifacts`;
    const res = await req(app, "GET", path);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.chat_thread_id).toBe(chat.id);
    expect(body.flow_runs).toEqual([
      {
        id: flow_run_id,
        task_id: taskId,
        name: "discount-review",
        status: "running",
        started_at: expect.any(Number),
      },
    ]);
    expect(body.scratchpads.map((pad: { title: string }) => pad.title).sort()).toEqual([
      "Agent pad",
      "Chat notes",
      "Live notes",
      "Native notes",
    ]);
    expect(body.scratchpads[0]).not.toHaveProperty("content");
    expect(body.tasks).toHaveLength(3);
    expect(body.tasks).toContainEqual({
      updated_at: expect.any(Number),
      id: "created-cart",
      title: "Verify rounding",
      github_issue: issue,
      source: "orc",
      status: "todo",
      attached: false,
    });
    expect(body.tasks).toContainEqual({
      updated_at: expect.any(Number),
      id: "linked-cart",
      title: "Cart issue",
      github_issue: issue,
      source: "github",
      status: "todo",
      attached: false,
    });
    expect(body.tasks).toContainEqual({
      updated_at: expect.any(Number),
      id: taskId,
      title: "Check discounts",
      github_issue: null,
      source: "orc",
      status: "todo",
      attached: false,
    });
  }
  expect((await app.request(`/api/sessions/live/${chat.id}/artifacts`)).status).toBe(401);
  expect((await req(app, "GET", "/sessions/live/missing/artifacts")).status).toBe(404);
});

test("sessions and tasks can be attached and detached independently in both directions", async () => {
  const chat = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Checkout review",
    config: { agent: "claude" },
    cwd: "/demo/shop",
    host: null,
    runtimeId: null,
    sourceId: null,
    backend: "claude",
    updatedAt: Date.now(),
    messages: [],
  });
  const store = new ChatStore(getSqlite());
  store.save(chat);
  const other = { ...chat, id: crypto.randomUUID(), title: "Verify taxes" };
  store.save(other);
  getDb()
    .insert(tasks)
    .values([
      { id: "checkout-review", title: "Review checkout" },
      { id: "review-taxes", title: "Review taxes" },
    ])
    .run();

  const route = `/sessions/live/${chat.id}`;
  const forbidden = await req(
    app,
    "PATCH",
    route,
    { association: { target: { kind: "task", id: "checkout-review" } } },
    { "X-ORC-Session": crypto.randomUUID() },
  );
  expect(forbidden.status).toBe(403);
  const pairs = [
    [chat.id, "checkout-review"],
    [chat.id, "review-taxes"],
    [other.id, "checkout-review"],
    [chat.id, "checkout-review"],
  ] as const;
  for (const [session, task_id] of pairs) {
    const result = await req(
      app,
      "PATCH",
      `/sessions/live/${session}`,
      {
        association: { target: { kind: "task", id: task_id } },
      },
      { "X-ORC-Session": session },
    );
    expect(result.status).toBe(200);
  }
  const artifacts = async () => (await req(app, "GET", `${route}/artifacts`)).json();
  expect((await artifacts()).tasks).toHaveLength(2);
  const taskSessions = async () =>
    (await req(app, "GET", "/sessions/live?task_id=checkout-review&active=false")).json();
  expect((await taskSessions()).sessions).toHaveLength(2);
  const detached = await req(app, "PATCH", route, {
    association: { target: { kind: "task", id: "checkout-review" }, action: "detach" },
  });
  expect(detached.status).toBe(200);
  expect((await artifacts()).tasks).toEqual([
    {
      id: "review-taxes",
      updated_at: expect.any(Number),
      title: "Review taxes",
      source: "orc",
      github_issue: null,
      status: "todo",
      attached: true,
    },
  ]);
  expect((await taskSessions()).sessions).toEqual([
    expect.objectContaining({ id: other.id, chat_thread_id: other.id }),
  ]);
});

test("GitHub issue associations are canonical, session-scoped, and independent of task import", async () => {
  const projectId = "issue-associations-project";
  getDb().insert(projects).values({ id: projectId, name: "Issue associations" }).run();
  const store = new ChatStore(getSqlite());
  const chat = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Triage storefront issues",
    config: { agent: "claude" },
    cwd: "/demo/shop",
    backend: "claude",
    runtimeId: "native-issue-triage",
    host: null,
    sourceId: null,
    projectId,
    updatedAt: Date.now(),
    messages: [],
  });
  const other = { ...chat, id: crypto.randomUUID(), runtimeId: null };
  store.save(chat);
  store.save(other);
  const path = `/sessions/live/${chat.id}`;
  const url = "https://github.com/demo/shop/issues/42";
  const change = (id: string, value: string, action = "attach", caller = chat.id) =>
    req(
      app,
      "PATCH",
      `/sessions/live/${id}`,
      {
        association: { target: { kind: "github_issue", url: value }, action },
      },
      { "X-ORC-Session": caller },
    );
  const artifacts = async (route = path) => (await req(app, "GET", `${route}/artifacts`)).json();

  expect((await change(chat.id, "https://github.com.evil.test/demo/shop/issues/42")).status).toBe(
    400,
  );
  expect((await change(chat.id, "https://github.com/demo/shop/pull/42")).status).toBe(400);
  expect((await change(other.id, url)).status).toBe(403);
  expect((await change(chat.id, "https://github.com/Demo/SHOP/issues/42/")).status).toBe(200);
  expect((await change("native-issue-triage", url)).status).toBe(200);
  expect((await artifacts()).github_issues).toEqual([
    { reference: "demo/shop#42", url, task_id: null, title: null },
  ]);
  expect((await artifacts(`/sessions/live/${other.id}`)).github_issues).toEqual([]);
  expect((await artifacts()).tasks).toEqual([]);

  getDb()
    .insert(tasks)
    .values({
      id: "imported-issue-42",
      title: "Repair checkout",
      project_id: projectId,
      github_issue: url,
      github_issue_id: "42",
    })
    .run();
  expect((await artifacts()).github_issues).toEqual([
    { reference: "demo/shop#42", url, task_id: "imported-issue-42", title: "Repair checkout" },
  ]);
  expect((await change("native-issue-triage", url, "detach")).status).toBe(200);
  expect((await artifacts()).github_issues).toEqual([]);
  expect(getDb().select().from(tasks).all()).toContainEqual(
    expect.objectContaining({ id: "imported-issue-42" }),
  );
});

test("linked pull requests are canonical, persist in session associations and gate review access", async () => {
  const store = new ChatStore(getSqlite());
  const chat = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Review storefront",
    config: { agent: "claude" },
    backend: "claude",
    cwd: "/demo/shop",
    host: null,
    runtimeId: null,
    sourceId: null,
    updatedAt: Date.now(),
    messages: [],
  });
  const other = { ...chat, id: crypto.randomUUID() };
  store.save(chat);
  store.save(other);
  const path = `/sessions/live/${chat.id}`;
  const first = "https://github.com/demo/shop/pull/7";
  const second = "https://github.com/design/library/pull/7";
  const change = (url: string, action = "attach") =>
    req(app, "PATCH", path, { association: { action, target: { kind: "github_pr", url } } });
  const artifacts = async () => (await req(app, "GET", `${path}/artifacts`)).json();
  const query = new URLSearchParams({ url: first });
  expect((await change("https://github.com.evil.test/demo/shop/pull/7")).status).toBe(400);
  expect((await change("https://github.com/demo/../pull/7")).status).toBe(400);
  expect((await change("https://github.com/Demo/SHOP/pull/7/files")).status).toBe(400);
  expect((await change("https://github.com/Demo/SHOP/pull/7/#discussion_r1")).status).toBe(200);
  expect((await change(first)).status).toBe(200);
  expect((await change(second)).status).toBe(200);
  expect((await artifacts()).github_pulls).toEqual([{ url: first }, { url: second }]);
  const otherPath = `/sessions/live/${other.id}`;
  expect((await req(app, "GET", `${otherPath}/pull-status?${query}`)).status).toBe(404);
  expect((await req(app, "GET", `${otherPath}/pull-review?${query}`)).status).toBe(404);
  const input = { kind: "discussion", head: "a".repeat(40), body: "A comment" };
  expect(
    (
      await req(app, "POST", `${path}/pull-review/comments?${query}`, input, {
        "X-ORC-Session": other.id,
      })
    ).status,
  ).toBe(403);
  expect((await change(first, "detach")).status).toBe(200);
  expect((await req(app, "POST", `${path}/pull-review/comments?${query}`, input)).status).toBe(404);
  expect((await artifacts()).github_pulls).toEqual([{ url: second }]);
});

test("resumed factory runs remain visible to earlier and current worker sessions", async () => {
  getDb().insert(projects).values({ id: "workers", name: "Workers" }).run();
  const sessions = ["worker-first", "worker-next", "worker-unrelated"];
  for (const id of sessions) {
    getDb().insert(bridge_chats).values({ id, platform: "telegram", chat_id: id }).run();
    getDb()
      .insert(gateway_sessions)
      .values({ id, chat_id: id, backend: "claude", mode: "terminal" })
      .run();
  }
  getSqlite().exec(`
    INSERT INTO factory_flows VALUES ('review-flow','workers',1,'{}','Review',1);
    INSERT INTO factory_runs
      (id, project_id, flow_id, revision, definition, frozen, state, status, root_id, origin, correlation, cwd, started_at)
      VALUES ('review-run','workers','review-flow',1,'{"name":"Review"}','{}','{}','running','review-run','manual','review','/',1);
    INSERT INTO factory_steps (id, run_id, node_id, kind, attempt, status, session_id)
      VALUES ('review-step','review-run','review','agent',1,'running','worker-next');
    INSERT INTO factory_agent_turns (session_id, step_id, phase, assistant, activity_at)
      VALUES ('worker-first','review-step','interrupted',0,1), ('worker-next','review-step','running',0,2);
  `);
  for (const id of sessions) {
    const response = await req(app, "GET", `/sessions/live/${id}/artifacts`);
    expect(response.status).toBe(200);
    expect((await response.json()).flow_runs ?? []).toEqual(
      id === "worker-unrelated"
        ? []
        : [
            {
              id: "review-run",
              task_id: null,
              name: "Review",
              status: "running",
              started_at: 1000,
            },
          ],
    );
  }
});
