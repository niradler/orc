import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelService } from "@orcai/channels";
import type { ChannelTransport } from "@orcai/channels/providers/base";
import { ChannelReceiptSchema, ChannelViewSchema } from "@orcai/core/channels";
import { resetConfig } from "@orcai/core/config";
import { OrcError } from "@orcai/core/errors";
import { ChannelStore } from "@orcai/db/channels";
import { closeDb } from "@orcai/db/client";
import { Hono } from "hono";
import { z } from "zod";
import { bearerAuth } from "../middleware/auth.js";
import { createChannelsRouter } from "../routes/channels.js";
import { createWebhookPublicRouter } from "../routes/webhooks.js";

// Keep the real earshot/session exports for other test files; only the desktop
// extraction is faked so tests never touch a real Slack installation.
const realSession = await import("@niradler55/earshot/session");
let localSession: { token: string; cookie: string } | Error = {
  token: "xoxc-local-fixture",
  cookie: "xoxd-local-fixture",
};
mock.module("@niradler55/earshot/session", () => ({
  ...realSession,
  extractFromDesktop: () => {
    if (localSession instanceof Error) throw localSession;
    return localSession;
  },
}));

const original = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ORC_HOME: process.env.ORC_HOME,
};
const privateHome = mkdtempSync(join(tmpdir(), "orc-channel-api-"));
const db = new Database(":memory:");
db.exec(
  "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT); INSERT INTO projects VALUES ('p1','Alpha'),('p2','Beta')",
);
const sent: Record<string, unknown>[] = [];
const transport: ChannelTransport = {
  identity: async () => ({ id: "bot", name: "testbot" }),
  send: async (body) => {
    sent.push(body);
    return String(sent.length);
  },
  edit: async (_id, body) => {
    sent.push(body);
  },
  start: async () => {},
  stop: async () => {},
};
const store = new ChannelStore(db);
const service = new ChannelService(store, () => transport);
const app = new Hono();
app.onError((err, c) =>
  c.json(
    { error: err instanceof OrcError ? err.message : "Request failed" },
    err instanceof OrcError ? (err.statusCode as 400 | 403 | 404 | 409) : 500,
  ),
);
app.use("/api/*", bearerAuth("test-secret"));
app.route(
  "/api",
  createChannelsRouter(() => service),
);
const headers = { Authorization: "Bearer test-secret", "Content-Type": "application/json" };

test("should persist global notification policy, validate inputs and preview filters without sending", async () => {
  expect(await (await request("/channels/notification-policy")).json()).toEqual({
    enabled: false,
    base_url: "",
  });
  for (const body of [
    { enabled: true },
    { enabled: true, base_url: "https://user:secret@orc.example" },
    { enabled: true, base_url: "https://orc.example/?secret=token" },
    { enabled: false, unknown: true },
  ])
    expect((await request("/channels/notification-policy", "PUT", body)).status).toBe(400);
  const policy = { enabled: true, base_url: "https://orc.example" };
  expect((await request("/channels/notification-policy", "PUT", policy)).status).toBe(200);
  expect(await (await request("/channels/notification-policy")).json()).toEqual(policy);
  const count = sent.length;
  const input = {
    filter: { enabled: true, outcomes: ["failure"] },
    project_ids: ["p1"],
    event: { type: "job.failed", level: "needs-you", project_id: "p1" },
  };
  expect(await (await request("/channels/notification-preview", "POST", input)).json()).toEqual({
    matches: true,
    summary: "Alpha: An ORC job failed. Open ORC for details.",
  });
  expect(
    await (
      await request("/channels/notification-preview", "POST", {
        ...input,
        event: { ...input.event, project_id: "p2" },
      })
    ).json(),
  ).toMatchObject({ matches: false });
  expect(
    (
      await request("/channels/notification-preview", "POST", {
        ...input,
        event: { ...input.event, body: "PRIVATE" },
      })
    ).status,
  ).toBe(400);
  expect((await request("/channels/notification-deliveries?limit=101")).status).toBe(400);
  expect((await request("/channels/notification-deliveries")).status).toBe(200);
  expect(sent).toHaveLength(count);
  expect((await request("/channels/notification-policy", "PUT", { enabled: false })).status).toBe(
    200,
  );
});
const request = (path: string, method = "GET", body?: unknown) =>
  app.request(`/api${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
beforeAll(() => {
  process.env.HOME = privateHome;
  process.env.USERPROFILE = privateHome;
  process.env.ORC_HOME = join(privateHome, ".orc");
  resetConfig();
});
afterAll(async () => {
  await service.stop();
  db.close();
  // The router opens the default-path db singleton under HOME; close it and
  // release handles before removing the home (Windows lags the release).
  closeDb();
  Bun.gc(true);
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  // Bun 1.4.4 ignores rmSync maxRetries; Windows releases the db handle lazily
  // under load, so retry explicitly until the home removes.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(privateHome, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 100) throw error;
      await Bun.sleep(100);
    }
  }
}, 25_000);

test("channel APIs require authentication, including setup and discovery", async () => {
  for (const [path, method] of [
    ["/channels", "GET"],
    ["/channels/test", "DELETE"],
    ["/channels/providers", "GET"],
    ["/channels/slack-manifest", "GET"],
    ["/channels/slack-user/session", "POST"],
    ["/channels/test", "PUT"],
    ["/channels/messages", "POST"],
    ["/channels/pairings/test", "GET"],
    ["/channels/notification-policy", "GET"],
    ["/channels/notification-policy", "PUT"],
    ["/channels/notification-preview", "POST"],
    ["/channels/notification-deliveries", "GET"],
  ] as const)
    expect((await app.request(`/api${path}`, { method })).status).toBe(401);
});

test("channel providers report whether credential environment variables are set", async () => {
  const previous = process.env.ORC_TELEGRAM_TOKEN;
  process.env.ORC_TELEGRAM_TOKEN = "private-env-fixture";
  try {
    const providers = (await (await request("/channels/providers")).json()) as Array<{
      id: string;
      credentials: Array<{ key: string; env: string; env_set: boolean }>;
    }>;
    expect(providers.find((provider) => provider.id === "telegram")?.credentials[0]).toMatchObject({
      key: "token",
      env: "ORC_TELEGRAM_TOKEN",
      env_set: true,
    });
    expect(JSON.stringify(providers)).not.toContain("private-env-fixture");
  } finally {
    if (previous === undefined) delete process.env.ORC_TELEGRAM_TOKEN;
    else process.env.ORC_TELEGRAM_TOKEN = previous;
  }
  const providers = (await (await request("/channels/providers")).json()) as Array<{
    id: string;
    credentials: Array<{ key: string; env_set: boolean }>;
  }>;
  expect(providers.find((provider) => provider.id === "telegram")?.credentials[0]?.env_set).toBe(
    false,
  );
});

test("slack-user session fill reads the local desktop app and reports safe errors", async () => {
  const ok = await request("/channels/slack-user/session", "POST");
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({
    token: "xoxc-local-fixture",
    cookie: "xoxd-local-fixture",
  });
  localSession = new Error("no xoxc token in the Slack app — are you logged in?");
  const failed = await request("/channels/slack-user/session", "POST");
  expect(failed.status).toBe(400);
  expect(await failed.json()).toEqual({
    error:
      "Could not read the local Slack session: no xoxc token in the Slack app — are you logged in?",
  });
  localSession = { token: "xoxc-local-fixture", cookie: "xoxd-local-fixture" };
});

test("configuration persists in SQLite, hides secrets, preserves routing order and rejects stale writes", async () => {
  const input = {
    id: "test",
    name: "Personal Telegram",
    provider: "telegram",
    enabled: true,
    credentials: { token: "private-provider-token" },
    targets: [
      {
        id: "me",
        name: "Nir",
        chat_id: "123",
        user_ids: ["nir"],
        project_ids: ["p1"],
        inbound: true,
      },
    ],
    routes: [
      {
        id: "ignore",
        name: "Ignore noise",
        condition: { field: "text", op: "starts_with", value: "noise" },
        action: { type: "ignore" },
      },
      {
        id: "agent",
        name: "Agent",
        condition: { field: "is_direct", op: "is", value: true },
        action: { type: "agent", agent: "codex", project_id: "p1" },
      },
    ],
  };
  const response = await request("/channels/test", "PUT", input);
  expect(response.status).toBe(200);
  const saved = ChannelViewSchema.parse(await response.json());
  expect(saved.revision).toBe(1);
  expect(JSON.stringify(saved)).not.toContain("private-provider-token");
  expect(JSON.stringify(db.query("SELECT credentials FROM channels").get())).not.toContain(
    "private-provider-token",
  );
  expect(db.query("SELECT id FROM channel_routes ORDER BY position").all()).toEqual([
    { id: "ignore" },
    { id: "agent" },
  ]);
  expect(
    new ChannelService(new ChannelStore(db), () => transport)
      .list()
      .find((c) => c.id === "test")
      ?.routes.map((r) => r.id),
  ).toEqual(["ignore", "agent"]);
  expect((await request("/channels/test", "PUT", input)).status).toBe(409);
  expect((await request("/channels?project_id=p2")).status).toBe(200);
  expect(await (await request("/channels/test/targets?project_id=p2")).json()).toEqual([]);
});

test("route preview applies authorization, order and nested rules without invoking agents", async () => {
  let called = 0;
  service.handler = async () => {
    called++;
  };
  const probe = {
    sender: "nir",
    chat: "123",
    text: "noise hello",
    is_direct: true,
    is_mention: false,
  };
  expect(await (await request("/channels/test/route-test", "POST", probe)).json()).toMatchObject({
    authorized: true,
    route_id: "ignore",
    action: { type: "ignore" },
  });
  expect(
    await (
      await request("/channels/test/route-test", "POST", { ...probe, sender: "outsider" })
    ).json(),
  ).toMatchObject({ authorized: false, route_id: null });
  expect(called).toBe(0);
});

test("send/edit/status use common and native payloads through the HTTP interface", async () => {
  const input = {
    connection: "test",
    target: "me",
    project_id: "p1",
    message: { text: "**Done**" },
    overrides: {
      text: "<b>Native</b>",
      parse_mode: "HTML",
      provider_future_flag: { items: [1, { two: true }] },
    },
    idempotency_key: "api-send",
  };
  const response = await request("/channels/messages", "POST", input);
  expect(response.status).toBe(200);
  const receipt = ChannelReceiptSchema.parse(await response.json());
  expect(receipt.status).toBe("accepted");
  expect(sent[0]).toMatchObject({ ...input.overrides, chat_id: "123" });
  expect(
    ChannelReceiptSchema.parse(
      await (await request(`/channels/messages/${receipt.id}?project_id=p1`)).json(),
    ).id,
  ).toBe(receipt.id);
  expect((await request(`/channels/messages/${receipt.id}?project_id=p2`)).status).toBe(403);
  expect(
    (
      await request(`/channels/messages/${receipt.id}`, "PATCH", {
        message: { text: "Updated" },
        project_id: "p1",
      })
    ).status,
  ).toBe(200);
  expect(
    (await request("/channels/messages", "POST", { ...input, overrides: { chat_id: "other" } }))
      .status,
  ).toBe(400);
});

test("Telegram pairing requires the candidate, authenticated confirmation and unchanged connection", async () => {
  const pairing = z
    .object({ id: z.string(), url: z.string() })
    .parse(await (await request("/channels/test/pairings", "POST")).json());
  const token = new URL(pairing.url).searchParams.get("start")?.slice(4) ?? "";
  expect((await request(`/channels/pairings/${pairing.id}/confirm`, "POST")).status).toBe(409);
  store.offerPairing("test", token, { chat_id: "456", user_id: "nir", name: "Nir" });
  expect((await request(`/channels/pairings/${pairing.id}/confirm`, "POST")).status).toBe(200);
  expect((await request(`/channels/pairings/${pairing.id}/confirm`, "POST")).status).toBe(409);
  expect(service.connection("test").targets.find((t) => t.id === "me")?.chat_id).toBe("456");
});

test("invalid conditions and non-JSON native payloads are rejected", async () => {
  expect(
    (
      await request("/channels/messages", "POST", {
        connection: "test",
        target: "me",
        message: { text: "x" },
        overrides: { constructor: { prototype: {} } },
      })
    ).status,
  ).toBe(400);
  const current = service.connection("test");
  expect(
    (
      await request("/channels/test", "PUT", {
        ...current,
        credentials: {},
        routes: [{ id: "bad", name: "bad", action: { type: "ignore" }, condition: { any: [] } }],
      })
    ).status,
  ).toBe(400);
});

test("Otherwise persists last and previews without bypassing approved sender checks", async () => {
  const specific = {
    id: "specific",
    name: "Private",
    condition: { field: "is_direct", op: "is", value: true },
    action: { type: "ignore" },
  };
  const fallback = {
    id: "otherwise",
    name: "Otherwise",
    condition: { always: true },
    action: { type: "agent", agent: "default", project_id: "p1" },
  };
  const input = {
    id: "fallback-test",
    name: "Fallback test",
    provider: "telegram",
    enabled: false,
    targets: [
      {
        id: "me",
        name: "Nir",
        chat_id: "123",
        user_ids: ["nir"],
        inbound: true,
        project_ids: ["p1"],
      },
    ],
    routes: [specific, fallback],
  };
  expect(
    (await request("/channels/fallback-test", "PUT", { ...input, routes: [fallback, specific] }))
      .status,
  ).toBe(400);
  const response = await request("/channels/fallback-test", "PUT", input);
  expect(response.status).toBe(200);
  expect(ChannelViewSchema.parse(await response.json()).routes.at(-1)?.condition).toEqual({
    always: true,
  });
  const probe = { sender: "nir", chat: "123", text: "hello", is_direct: false, is_mention: false };
  expect(
    await (await request("/channels/fallback-test/route-test", "POST", probe)).json(),
  ).toMatchObject({ authorized: true, route_id: "otherwise", action: fallback.action });
  expect(
    await (
      await request("/channels/fallback-test/route-test", "POST", { ...probe, sender: "outsider" })
    ).json(),
  ).toMatchObject({ authorized: false, route_id: null });
  expect(
    new ChannelService(new ChannelStore(db), () => transport)
      .connection("fallback-test")
      .routes.at(-1)?.condition,
  ).toEqual({ always: true });
});

test("DELETE /channels/{id} stops the connection and removes routes, credentials and notification state", async () => {
  let stopped = 0;
  const deleteService = new ChannelService(new ChannelStore(db), () => ({
    ...transport,
    stop: async () => {
      stopped++;
    },
  }));
  const deleteApp = new Hono();
  deleteApp.onError((err, c) =>
    c.json(
      { error: err instanceof OrcError ? err.message : "Request failed" },
      err instanceof OrcError ? (err.statusCode as 400 | 403 | 404 | 409) : 500,
    ),
  );
  deleteApp.use("/api/*", bearerAuth("test-secret"));
  deleteApp.route(
    "/api",
    createChannelsRouter(() => deleteService),
  );
  const id = "delete-me";
  const send = (method = "GET") => deleteApp.request(`/api/channels/${id}`, { method, headers });
  await deleteService.start();
  try {
    await deleteService.save({
      id,
      name: "Remove me",
      provider: "telegram",
      enabled: true,
      credentials: { token: "delete-me-token" },
      targets: [
        {
          id: "me",
          name: "Nir",
          chat_id: "123",
          user_ids: ["nir"],
          inbound: true,
          notifications: { enabled: true },
        },
      ],
      routes: [
        {
          id: "ignore",
          name: "Ignore",
          condition: { field: "is_direct", op: "is", value: true },
          action: { type: "ignore" },
        },
      ],
    });
    const now = Date.now();
    expect(
      db
        .query("SELECT 1 FROM notification_destinations WHERE connection=? AND target=?")
        .get(id, "me"),
    ).not.toBeNull();
    db.query(
      `INSERT INTO notification_deliveries
      (notification_id,connection_id,target_id,destination,status,next_at,created_at,expires_at)
      VALUES('notice',?,?,?,'pending',?,?,?)`,
    ).run(id, "me", "dest", now, now, now + 60_000);
    db.query("INSERT INTO notification_receipt_pins VALUES(?,?,?)").run(id, "idem", now + 60_000);
    expect(deleteService.list().some((channel) => channel.id === id)).toBe(true);
    expect((await send("DELETE")).status).toBe(204);
    expect(stopped).toBe(1);
    expect(deleteService.list().some((channel) => channel.id === id)).toBe(false);
    expect((await send("DELETE")).status).toBe(404);
    expect(
      (
        await deleteApp.request(`/api/channels/${id}/targets`, {
          method: "GET",
          headers,
        })
      ).status,
    ).toBe(404);
    for (const table of [
      "channels",
      "channel_targets",
      "channel_routes",
      "channel_pairings",
      "channel_receipts",
      "channel_inbound",
      "channel_cursors",
      "channel_actions",
    ])
      expect(
        db
          .query(
            `SELECT 1 FROM ${table} WHERE ${table === "channels" ? "id" : table === "channel_targets" || table === "channel_routes" ? "channel_id" : "connection"}=?`,
          )
          .get(id),
      ).toBeNull();
    for (const table of [
      "notification_destinations",
      "notification_deliveries",
      "notification_receipt_pins",
    ])
      expect(
        db
          .query(
            `SELECT 1 FROM ${table} WHERE ${table === "notification_destinations" ? "connection" : table === "notification_deliveries" ? "connection_id" : "connection"}=?`,
          )
          .get(id),
      ).toBeNull();
    const recreated = await deleteService.save({
      id,
      name: "Fresh",
      provider: "telegram",
      enabled: false,
      credentials: {},
      targets: [],
      routes: [],
    });
    expect(recreated.revision).toBe(1);
  } finally {
    await deleteService.stop();
  }
});

test("queues signed GitHub comments and applies recipient, thread and rule checks", async () => {
  let now = Date.now();
  const webhookStore = new ChannelStore(db, () => now);
  const webhookService = new ChannelService(
    webhookStore,
    () => ({
      ...transport,
      identity: async () => ({ id: "42", name: "owner" }),
    }),
    () => now,
  );
  const router = createWebhookPublicRouter(() => webhookService);
  const routed: { rule: string; thread: string | undefined; text: string }[] = [];
  webhookService.handler = async (route, message, target) => {
    routed.push({ rule: route.name, thread: message.thread, text: message.text });
    await webhookService.send(
      {
        connection: message.connection,
        target: target.id,
        thread_id: message.thread,
        project_id: "p1",
        message: { text: "Reply verified", format: "plain" },
      },
      true,
    );
  };
  const secret = "an-isolated-github-webhook-fixture-secret";
  const id = "github-webhook-api";
  const endpoint = `/webhooks/github-channels/${id}`;
  const send = (commentId: number, text: string, thread = 17, who = 42, valid = true) => {
    const body = JSON.stringify({
      action: "created",
      repository: { full_name: "demo/workspace" },
      issue: { number: thread },
      sender: { id: who },
      comment: { id: commentId, body: text, user: { id: who } },
    });
    return router.request(endpoint, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": `delivery-${commentId}`,
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", valid ? secret : "bad-secret")
          .update(body)
          .digest("hex")}`,
      },
    });
  };
  await webhookService.start();
  try {
    expect(
      await webhookService.save({
        id,
        name: "Fixture",
        provider: "github",
        enabled: true,
        config: { repository: "demo/workspace", transport: "webhook" },
        credentials: { token: "fixture-token", webhook_secret: secret },
        targets: [
          {
            id: "me",
            name: "Owner",
            chat_id: "demo/workspace",
            thread_id: "17",
            user_ids: ["42"],
            inbound: true,
            outbound: true,
          },
        ],
        routes: [
          {
            id: "summaries",
            name: "Summaries",
            condition: { field: "text", op: "starts_with", value: "/orc summarize" },
            action: { type: "agent", agent: "default", project_id: "p1" },
          },
        ],
      }),
    ).toMatchObject({ status: "ready" });
    const offset = sent.length;
    expect((await send(1, "/orc summarize forged", 17, 42, false)).status).toBe(401);
    expect(await (await send(2, "/orc summarize elsewhere", 18)).json()).toEqual({
      accepted: false,
    });
    expect(await (await send(3, "/orc summarize caller", 17, 43)).json()).toEqual({
      accepted: false,
    });
    const accepted = await send(4, "/orc summarize this");
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect(await (await send(4, "/orc summarize this")).json()).toEqual({ accepted: false });
    expect(await (await send(5, "Thanks")).json()).toEqual({ accepted: true });
    for (let count = 0; count < 100 && webhookStore.nextWebhookComment(id); count++)
      await Bun.sleep(10);
    expect(webhookStore.nextWebhookComment(id)).toBeUndefined();
    expect(routed).toEqual([{ rule: "Summaries", thread: "17", text: "/orc summarize this" }]);
    expect(sent.slice(offset)).toEqual([
      { repository: "demo/workspace", thread: "17", body: "<!-- orc-channel -->\nReply verified" },
    ]);

    await webhookService.stop();
    expect((await send(6, "/orc summarize after restart")).status).toBe(503);
    expect(
      webhookStore.queueWebhookComment({
        connection: id,
        sender: "42",
        chat: "demo/workspace",
        thread: "17",
        text: "/orc summarize after restart",
        message_id: "issue_comment:6",
        kind: "message",
        is_direct: false,
        is_mention: true,
      }),
    ).toBe("queued");
    await webhookService.start();
    for (let count = 0; count < 100 && webhookStore.nextWebhookComment(id); count++)
      await Bun.sleep(10);
    expect(routed.at(-1)).toMatchObject({ text: "/orc summarize after restart" });

    const beforeBurst = routed.length;
    for (let i = 100; i < 131; i++) {
      const accepted = await send(i, `/orc summarize ${i}`);
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toEqual({ accepted: true });
    }
    for (let attempts = 0; attempts < 100 && routed.length < 30; attempts++) await Bun.sleep(5);
    expect(routed.length).toBe(30);
    expect(webhookStore.pendingWebhookComments(id).length).toBe(31 - (30 - beforeBurst));
    expect(await (await send(130, "/orc summarize 130")).json()).toEqual({ accepted: false });
    now += 61_000;
    await webhookService.reconcile();
    for (let attempts = 0; attempts < 100 && webhookStore.nextWebhookComment(id); attempts++)
      await Bun.sleep(5);
    expect(routed.length).toBe(beforeBurst + 31);
    expect(new Set(routed.slice(beforeBurst).map(({ text }) => text)).size).toBe(31);

    const routes = new Hono();
    routes.onError((err, c) =>
      c.json(
        { error: err.message },
        err instanceof OrcError ? (err.statusCode as 403 | 404 | 409) : 500,
      ),
    );
    routes.route(
      "/",
      createChannelsRouter(() => webhookService),
    );
    const original = webhookService.connection(id);
    const origin = "https://github.com/demo/workspace/issues/17#issuecomment-400";
    const [route] = original.routes;
    const [recipient] = original.targets;
    if (!route || !recipient) throw new Error("Expected a fixture route and recipient");
    webhookService.rememberGitHubRetry(
      "gateway-400",
      route,
      {
        connection: id,
        sender: "42",
        chat: "demo/workspace",
        thread: "17",
        text: "/orc summarize retry",
        origin: { url: origin },
        kind: "message",
        is_direct: false,
        is_mention: true,
        message_id: "issue_comment:400",
      },
      recipient,
      "p1",
    );
    const list = await routes.request(`/channels/${id}/retries`);
    expect(await list.json()).toMatchObject([{ id: "gateway-400", comment_url: origin }]);
    const retryPath = `/channels/${id}/retries/gateway-400`;
    const retry = await routes.request(retryPath, { method: "POST" });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({ queued: true });
    const duplicate = await routes.request(retryPath, { method: "POST" });
    expect(duplicate.status).toBe(404);
    for (let attempts = 0; attempts < 100 && webhookStore.nextWebhookComment(id); attempts++)
      await Bun.sleep(5);
    expect(routed.filter(({ text }) => text === "/orc summarize retry")).toHaveLength(1);
    expect(await (await routes.request(`/channels/${id}/retries`)).json()).toEqual([]);

    // The signed inbox must pass controls and other conversations while an agent is running.
    const updated = webhookService.connection(id);
    await webhookService.save({
      ...updated,
      credentials: {},
      targets: [{ ...recipient, thread_id: undefined }],
    });
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let otherConversation = false;
    let stopReached = false;
    let waitingWasChecked = false;
    let waitingStarted = false;
    webhookService.handler = async (_route, message) => {
      if (message.thread === "17") {
        if (message.text.endsWith("waiting")) waitingStarted = true;
        started.resolve();
        await held.promise;
      } else otherConversation = true;
    };
    webhookService.control = async (message, _target, claim) => {
      if (message.text.endsWith("waiting")) waitingWasChecked = true;
      if (message.text !== "/orc stop") return false;
      if (claim && !claim()) return true;
      stopReached = true;
      return true;
    };
    try {
      expect((await send(501, "/orc summarize start")).status).toBe(202);
      await started.promise;
      expect((await send(502, "/orc summarize another", 18)).status).toBe(202);
      expect((await send(503, "/orc stop")).status).toBe(202);
      for (let attempts = 0; attempts < 100 && (!otherConversation || !stopReached); attempts++)
        await Bun.sleep(5);
      expect(otherConversation).toBe(true);
      expect(stopReached).toBe(true);
      expect((await send(504, "/orc summarize waiting")).status).toBe(202);
      for (let attempts = 0; attempts < 100 && !waitingWasChecked; attempts++) await Bun.sleep(5);
      expect(waitingWasChecked).toBe(true);
      const changed = webhookService.connection(id);
      await webhookService.save({
        ...changed,
        credentials: {},
        routes: [
          {
            id: "ignore-waiting",
            name: "Ignore waiting",
            condition: { field: "text", op: "contains", value: "waiting" },
            action: { type: "ignore" },
          },
          ...changed.routes,
        ],
      });
    } finally {
      held.resolve();
    }
    for (let attempts = 0; attempts < 100 && webhookStore.nextWebhookComment(id); attempts++)
      await Bun.sleep(5);
    expect(waitingStarted).toBe(false);
    expect(webhookStore.nextWebhookComment(id)).toBeUndefined();
  } finally {
    const saved = webhookService.connection(id);
    await webhookService.save({ ...saved, credentials: {}, enabled: false });
    await webhookService.stop();
  }
});
