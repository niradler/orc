import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelsRouter } from "@orcai/api/channels-router";
import { ChannelService } from "@orcai/channels";
import type { ChannelTransport } from "@orcai/channels/providers/base";
import { resetConfig } from "@orcai/core/config";
import { ChannelStore } from "@orcai/db/channels";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { executeTool } from "../tools.js";

const saved = Object.fromEntries(
  ["HOME", "USERPROFILE", "ORC_HOME", "ORC_API_BASE", "ORC_DB_PATH", "ORC_ACTIVE_PROJECT"].map(
    (k) => [k, process.env[k]],
  ),
);
const home = mkdtempSync(join(tmpdir(), "orc-channel-mcp-"));
let service: ChannelService;
let server: ReturnType<typeof Bun.serve>;
const sent: Record<string, unknown>[] = [];
beforeAll(async () => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ORC_HOME = join(home, ".orc");
  process.env.ORC_DB_PATH = ":memory:";
  delete process.env.ORC_ACTIVE_PROJECT;
  resetConfig();
  createTestDb();
  getSqlite()
    .query("INSERT INTO projects (id,name) VALUES ('p1','channel-one'),('p2','channel-two')")
    .run();
  const transport: ChannelTransport = {
    identity: async () => ({ id: "team", name: "workspace" }),
    send: async (p) => {
      sent.push(p);
      return "1.0";
    },
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  };
  service = new ChannelService(new ChannelStore(getSqlite()), () => transport);
  await service.save({
    id: "slack",
    name: "Work Slack",
    provider: "slack",
    enabled: true,
    credentials: { bot_token: "private", app_token: "private-app" },
    targets: [{ id: "me", name: "Nir", chat_id: "D1", project_ids: ["p1"] }],
  });
  const router = createChannelsRouter(() => service);
  router.onError((error, c) => c.json({ error: error.message }, 400));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => {
      const url = new URL(r.url);
      url.pathname = url.pathname.replace(/^\/api/, "");
      return router.fetch(new Request(url.toString(), r));
    },
  });
  process.env.ORC_API_BASE = String(server.url).replace(/\/$/, "");
  resetConfig();
});
afterAll(async () => {
  await service?.stop();
  await server?.stop(true);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});

test("MCP discovery/send/status/edit use the real HTTP service and default projects", async () => {
  const options = { projectScopes: [{ id: "p1", name: "channel-one" }] };
  const listing = JSON.parse(await executeTool("channel_list", {}, options));
  expect(listing.connections.find((c: { id: string }) => c.id === "slack").targets).toHaveLength(1);
  expect(JSON.stringify(listing)).not.toContain("private-app");
  const input = {
    connection: "slack",
    target: "me",
    message: { text: "**Done**" },
    overrides: {
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "*Native*" } }],
      provider_future_option: ["a", { b: true }],
    },
    idempotency_key: "mcp",
  };
  const receipt = JSON.parse(await executeTool("channel_send", input, options));
  expect(receipt.status).toBe("accepted");
  expect(sent[0]).toMatchObject({ ...input.overrides, channel: "D1" });
  expect(JSON.parse(await executeTool("channel_send", input, options)).id).toBe(receipt.id);
  expect(sent).toHaveLength(1);
  expect(
    JSON.parse(await executeTool("channel_message_get", { id: receipt.id }, options)).status,
  ).toBe("accepted");
  expect(
    JSON.parse(
      await executeTool(
        "channel_message_update",
        { id: receipt.id, message: { text: "Updated" } },
        options,
      ),
    ).id,
  ).toBe(receipt.id);
  // The connection default does not block p2; the channel service still
  // decides which targets a project may use.
  await expect(
    executeTool("channel_send", { ...input, project_id: "p2" }, options),
  ).rejects.toThrow();
  const other = JSON.parse(
    await executeTool(
      "channel_targets",
      { connection: "slack" },
      { projectScopes: [{ id: "p2", name: "channel-two" }] },
    ),
  );
  expect(other).toEqual([]);
});

test("channel_read follows the connection's reading setting", async () => {
  const read = (args: Record<string, unknown>) =>
    executeTool("channel_read", { connection: "slack", ...args }, {});
  await expect(read({ chat_id: "C0123456789" })).rejects.toThrow("Reading is off for Work Slack");
  const { credentials: _credentials, ...saved } = service.connection("slack");
  await service.save({ ...saved, config: { read_chats: ["C0123456789"] } });
  const link = "https://acme.slack.com/archives/C0123456789/p1732000000000100";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://slack.com/")) return originalFetch(input, init);
    return Response.json({
      ok: true,
      messages: [{ ts: "1732000000.000100", text: "Deploy finished" }],
    });
  }) as typeof fetch;
  try {
    expect(JSON.parse(await read({ link })).messages).toEqual([
      expect.objectContaining({ text: "Deploy finished", chat_id: "C0123456789" }),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
  await expect(read({ chat_id: "D0123456789" })).rejects.toThrow("may not read D0123456789");
  await expect(read({ query: "deploy" })).rejects.toThrow("cannot search");
  await expect(read({ link, query: "deploy" })).rejects.toThrow("exactly one");
});
