import { afterEach, beforeEach, expect, test } from "bun:test";
import { ChannelStore } from "@orcai/db/channels";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { createChannelTransport } from "./providers/registry.js";
import { slackConversationFromLink } from "./providers/slack-read.js";
import { ChannelService } from "./service.js";

const originalFetch = globalThis.fetch;
const requests: { method: string; query: Record<string, string>; headers: unknown }[] = [];
let replies: Record<string, unknown> = {};
let onRequest: ((method: string) => Promise<void>) | undefined;
let service: ChannelService;

beforeEach(() => {
  createTestDb();
  requests.length = 0;
  onRequest = undefined;
  replies = {
    "auth.test": { ok: true, user_id: "U_SELF", team_id: "T1", team: "Acme" },
    "users.info": { ok: true, user: { profile: { display_name: "Dana" } } },
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1) ?? "";
    requests.push({
      method,
      query: Object.fromEntries(url.searchParams),
      headers: init?.headers,
    });
    await onRequest?.(method);
    return Response.json(replies[method] ?? { ok: false, error: "unknown_method" });
  }) as typeof fetch;
  service = new ChannelService(new ChannelStore(getSqlite()), (...args) => ({
    ...createChannelTransport(...args),
    start: async () => {},
  }));
});
afterEach(async () => {
  await service.stop();
  globalThis.fetch = originalFetch;
});

async function connect(read_chats: string[], provider: "slack" | "slack-user" = "slack-user") {
  const revision = service.connections()[0]?.revision ?? 0;
  await service.save({
    id: "team",
    name: "Team Slack",
    provider,
    enabled: true,
    revision,
    config: { read_chats },
    credentials:
      provider === "slack"
        ? { bot_token: "xoxb-fixture", app_token: "xapp-fixture" }
        : { token: "xoxc-fixture", cookie: "xoxd-fixture" },
  });
  requests.length = 0;
}

test("a pasted reply link reads its whole thread as the connected user", async () => {
  await connect(["C0123456789"]);
  replies["conversations.replies"] = {
    ok: true,
    messages: [
      { ts: "1732000000.000100", thread_ts: "1732000000.000100", user: "U2", text: "Is it up?" },
      { ts: "1732000001.000100", bot_id: "B1", text: "", attachments: [{ fallback: "All green" }] },
    ],
    response_metadata: { next_cursor: "next" },
  };
  const history = await service.read("team", {
    link: "https://acme.slack.com/archives/C0123456789/p1732000001000100?thread_ts=1732000000.000100&cid=C0123456789",
  });
  expect(requests[0]).toEqual({
    method: "conversations.replies",
    query: { channel: "C0123456789", ts: "1732000000.000100", limit: "30" },
    headers: { Authorization: "Bearer xoxc-fixture", Cookie: "d=xoxd-fixture" },
  });
  expect(history.next_cursor).toBe("next");
  expect(history.messages.map((m) => [m.sender, m.sender_name, m.text])).toEqual([
    ["U2", "Dana", "Is it up?"],
    ["B1", undefined, "All green"],
  ]);
  expect(JSON.stringify(history)).not.toContain("fixture");
});

test("reading is off by default and never calls Slack for a conversation outside the list", async () => {
  await connect([]);
  await expect(service.read("team", { chat_id: "C0123456789" })).rejects.toThrow("Reading is off");
  await expect(service.read("team", { query: "salary" })).rejects.toThrow("Reading is off");
  await connect(["C0123456789"]);
  await expect(service.read("team", { chat_id: "D0123456789" })).rejects.toThrow("may not read");
  await expect(
    service.read("team", { link: "https://acme.slack.com/archives/D0123456789/p1732000000000100" }),
  ).rejects.toThrow("may not read");
  expect(requests).toEqual([]);
});

test("search returns only readable conversations and keeps paging", async () => {
  const match = (id: string, text: string) => ({
    ts: "1732000000.000100",
    user: "U2",
    text,
    channel: { id, name: id === "C0123456789" ? "ops" : "private" },
    permalink: `https://acme.slack.com/archives/${id}/p1732000000000100?thread_ts=1731999999.000100`,
  });
  replies["search.messages"] = {
    ok: true,
    messages: {
      matches: [match("C0123456789", "visible"), match("D0123456789", "hidden")],
      paging: { page: 1, pages: 3 },
    },
  };
  await connect(["C0123456789"]);
  const restricted = await service.read("team", { query: "deploy from:@dana", limit: 5 });
  expect(requests[0]?.query).toMatchObject({ query: "deploy from:@dana", count: "5", page: "1" });
  expect(restricted.messages).toEqual([
    expect.objectContaining({
      text: "visible",
      chat_name: "ops",
      thread_id: "1731999999.000100",
    }),
  ]);
  expect(restricted.next_cursor).toBe("2");
  await connect(["*"]);
  const open = await service.read("team", { query: "deploy", cursor: "3" });
  expect(open.messages.map((m) => m.text)).toEqual(["visible", "hidden"]);
  expect(open.next_cursor).toBeNull();
});

test("turning reading off during a request withholds the result", async () => {
  await connect(["C0123456789"]);
  replies["conversations.history"] = {
    ok: true,
    messages: [{ ts: "1732000000.000100", user: "U2", text: "secret" }],
  };
  onRequest = async (method) => {
    if (method !== "conversations.history") return;
    onRequest = undefined;
    await connect([]);
  };
  await expect(service.read("team", { chat_id: "C0123456789" })).rejects.toThrow("Reading is off");
});

test("a Slack app reads but cannot search, and provider errors stay actionable", async () => {
  await connect(["C0123456789"], "slack");
  await expect(service.read("team", { query: "deploy" })).rejects.toThrow("Slack user session");
  replies["conversations.history"] = { ok: false, error: "not_in_channel" };
  await expect(service.read("team", { chat_id: "C0123456789" })).rejects.toThrow(
    "The ORC app is not in that Slack channel",
  );
});

test("only Slack conversation links resolve", () => {
  expect(slackConversationFromLink("https://acme.slack.com/archives/C0123456789")).toEqual({
    chat_id: "C0123456789",
  });
  expect(
    slackConversationFromLink(
      "https://app.slack.com/client/T1/C0123456789/thread/C0123456789-1732000000.000100",
    ),
  ).toEqual({ chat_id: "C0123456789", thread_id: "1732000000.000100" });
  for (const link of [
    "https://slack.com.example.test/archives/C0123456789/p1732000000000100",
    "https://acme.slack.com/team/U123",
    "https://acme.slack.com/archives/C0123456789/nonsense",
  ])
    expect(slackConversationFromLink(link)).toBeNull();
});
