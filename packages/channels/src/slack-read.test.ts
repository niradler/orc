import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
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
    query: {
      channel: "C0123456789",
      ts: "1732000000.000100",
      oldest: "1732000001.000100",
      inclusive: "true",
      limit: "30",
    },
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

const match = (id: string, text: string, user = "U2") => ({
  ts: "1732000000.000100",
  user,
  text,
  channel: { id, name: id === "C0123456789" ? "ops" : "private" },
  permalink: `https://acme.slack.com/archives/${id}/p1732000000000100?thread_ts=1731999999.000100`,
});

test("search in chosen conversations asks Slack for those only and hides the rest", async () => {
  replies["conversations.info"] = { ok: true, channel: { id: "C0123456789", name: "ops" } };
  replies["search.messages"] = {
    ok: true,
    messages: {
      matches: [match("C0123456789", "visible"), match("D0123456789", "hidden", "U_HIDDEN")],
      paging: { page: 1, pages: 3 },
    },
  };
  await connect(["C0123456789"]);
  const found = await service.read("team", { query: "deploy from:@dana", limit: 5 });
  expect(requests.find((r) => r.method === "search.messages")?.query).toMatchObject({
    query: "in:ops deploy from:@dana",
    count: "100",
    page: "1",
  });
  expect(found.messages).toEqual([
    expect.objectContaining({
      text: "visible",
      chat_name: "ops",
      thread_id: "1731999999.000100",
    }),
  ]);
  expect(found.next_cursor).toBeNull();
  expect(JSON.stringify(requests)).not.toContain("U_HIDDEN");

  requests.length = 0;
  await expect(service.read("team", { query: "layoffs in:#ceo" })).rejects.toThrow("Leave out in:");
  expect(requests).toEqual([]);
});

test("search in chosen conversations continues through each one", async () => {
  replies["conversations.info"] = { ok: true, channel: { is_im: true, user: "U7" } };
  replies["search.messages"] = {
    ok: true,
    messages: { matches: [match("D0123456789", "one")], paging: { pages: 1 } },
  };
  await connect(["D0123456789", "C0123456789"]);
  const first = await service.read("team", { query: "deploy", limit: 1 });
  expect(requests.find((r) => r.method === "search.messages")?.query.query).toBe("in:<@U7> deploy");
  expect(first.messages.map((m) => m.text)).toEqual(["one"]);
  replies["search.messages"] = { ok: true, messages: { matches: [] } };
  const second = await service.read("team", {
    query: "deploy",
    limit: 1,
    cursor: first.next_cursor ?? "",
  });
  expect(second).toEqual({ messages: [], next_cursor: null });
  await connect(["D0123456789"]);
  await expect(
    service.read("team", { query: "deploy", cursor: first.next_cursor ?? "" }),
  ).rejects.toThrow("has expired");
});

test("search over everything keeps Slack paging and survives a malformed permalink", async () => {
  replies["search.messages"] = {
    ok: true,
    messages: {
      matches: [
        match("C0123456789", "visible"),
        { ...match("D0123456789", "direct"), permalink: "not a link" },
      ],
      paging: { pages: 3 },
    },
  };
  await connect(["*"]);
  const open = await service.read("team", { query: "deploy in:#ops", cursor: "2:20" });
  expect(open.messages.map((m) => m.text)).toEqual(["visible", "direct"]);
  expect(open.next_cursor).toBe("3:20");
  expect(requests[0]?.query).toMatchObject({ page: "2", count: "20" });
});

test("a search Slack cannot finish fails without saying why, and keeps what came before", async () => {
  replies["conversations.info"] = { ok: true, channel: { id: "C0123456789", name: "ops" } };
  replies["search.messages"] = {
    ok: true,
    messages: {
      matches: [match("C0123456789", "visible"), match("D0123456789", "hidden")],
      paging: { pages: 500 },
    },
  };
  await connect(["C0123456789"]);
  const failure = service.read("team", { query: "deploy" });
  await expect(failure).rejects.toThrow("ORC stopped before Slack finished");
  await expect(failure).rejects.not.toThrow(/hidden|D0123456789|match/);

  await connect(["C0000000001", "C0123456789"]);
  onRequest = async () => {
    const scoped = requests.at(-1)?.query;
    if (scoped?.channel)
      replies["conversations.info"] = { ok: true, channel: { name: scoped.channel } };
    if (scoped?.query?.startsWith("in:C0000000001"))
      replies["search.messages"] = {
        ok: true,
        messages: { matches: [match("C0000000001", "first")] },
      };
    else if (scoped?.query)
      replies["search.messages"] = {
        ok: true,
        messages: { matches: [match("D0123456789", "hidden")], paging: { pages: 500 } },
      };
  };
  const partial = await service.read("team", { query: "deploy" });
  expect(partial.messages.map((m) => m.text)).toEqual(["first"]);
  expect(partial.next_cursor).not.toBeNull();
});

const sentAs = async (message: Record<string, unknown>) => {
  replies["conversations.history"] = {
    ok: true,
    messages: [{ ts: "1732000000.000100", user: "U2", ...message }],
  };
  return (await service.read("team", { chat_id: "C0123456789" })).messages[0]?.text;
};

test("text in blocks and attachments is returned beside the message text", async () => {
  await connect(["C0123456789"]);
  expect(
    await sentAs({
      text: "Alert",
      attachments: [
        {
          fallback: "ignored when the parts are there",
          title: "DB down",
          title_link: "https://example.test/1",
          text: "connections refused",
          fields: [{ title: "Host", value: "db1" }, { value: "critical" }],
        },
      ],
    }),
  ).toBe("Alert\n<https://example.test/1|DB down>\nconnections refused\nHost: db1\ncritical");
  expect(
    await sentAs({
      text: "",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Deploy 42 failed" } },
        { type: "section", fields: [{ type: "mrkdwn", text: "*Step:* migrate" }] },
        { type: "context", elements: [{ type: "mrkdwn", text: "by CI" }] },
        { type: "actions", elements: [{ type: "button", text: { text: "Retry" } }] },
      ],
      attachments: [
        {
          fallback: "[no preview available]",
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "exit code 1" } }],
        },
      ],
    }),
  ).toBe("Deploy 42 failed\n*Step:* migrate\nby CI\nexit code 1");
  expect(await sentAs({ text: "", blocks: [null, { type: "new" }], attachments: [null] })).toBe("");
});

test("text Slack repeats in blocks appears once", async () => {
  await connect(["C0123456789"]);
  const text =
    "*Hi* <@U7> see <https://example.test|the plan> &amp; reply :tada:\n1. first\n2. second\n&gt; quoted";
  const section = (...elements: unknown[]) => ({ type: "rich_text_section", elements });
  const words = (value: string) => ({ type: "text", text: value });
  expect(
    await sentAs({
      text,
      blocks: [
        {
          type: "rich_text",
          elements: [
            section(
              { ...words("Hi"), style: { bold: true } },
              words(" "),
              { type: "user", user_id: "U7" },
              words(" see "),
              { type: "link", url: "https://example.test", text: "the plan" },
              words(" & reply "),
              { type: "emoji", name: "tada" },
              words("\n"),
            ),
            {
              type: "rich_text_list",
              style: "ordered",
              elements: [section(words("first")), section(words("second"))],
            },
            { type: "rich_text_quote", elements: [words("quoted")] },
          ],
        },
      ],
    }),
  ).toBe(text);
});

test("an unreachable conversation is named and the others are still searched", async () => {
  const lost = "C0000000001";
  const info = (channel?: string) =>
    channel === lost
      ? { ok: false, error: "channel_not_found" }
      : { ok: true, channel: { name: channel } };
  onRequest = async () => {
    const query = requests.at(-1)?.query;
    if (query?.channel) replies["conversations.info"] = info(query.channel);
    const chat = query?.query?.match(/^in:(\S+)/)?.[1];
    if (chat) replies["search.messages"] = { ok: true, messages: { matches: [match(chat, chat)] } };
  };
  for (const chats of [
    [lost, "C0000000002", "C0000000003"],
    ["C0000000002", lost, "C0000000003"],
  ]) {
    await connect(chats);
    const found = await service.read("team", { query: "deploy" });
    expect(found.messages.map((m) => m.chat_id)).toEqual(["C0000000002", "C0000000003"]);
    expect(found.skipped).toEqual([
      { chat_id: lost, reason: expect.stringContaining("could not find that channel") },
    ]);
    expect(found.next_cursor).toBeNull();
  }
  await connect([lost, "C0000000002"]);
  const respond = onRequest;
  onRequest = async (method) => {
    await respond(method);
    replies["conversations.info"] = { ok: false, error: "invalid_auth" };
  };
  await expect(service.read("team", { query: "deploy" })).rejects.toThrow("rejected this user");
});

test("a rate limit keeps what came before and resumes at the same conversation", async () => {
  let limited = true;
  onRequest = async () => {
    const query = requests.at(-1)?.query;
    if (query?.channel)
      replies["conversations.info"] =
        limited && query.channel === "C0000000002"
          ? { ok: false, error: "ratelimited" }
          : { ok: true, channel: { name: query.channel } };
    const chat = query?.query?.match(/^in:(\S+)/)?.[1];
    if (chat) replies["search.messages"] = { ok: true, messages: { matches: [match(chat, chat)] } };
  };
  await connect(["C0000000001", "C0000000002"]);
  const first = await service.read("team", { query: "deploy" });
  expect(first.messages.map((m) => m.chat_id)).toEqual(["C0000000001"]);
  const cursor = first.next_cursor ?? "";
  await expect(service.read("team", { query: "deploy", cursor })).rejects.toThrow("rate limiting");
  limited = false;
  const second = await service.read("team", { query: "deploy", cursor });
  expect(second.messages.map((m) => m.chat_id)).toEqual(["C0000000002"]);
  expect(second.next_cursor).toBeNull();
});

test("slow requests share one time limit", async () => {
  replies["conversations.info"] = { ok: true, channel: { id: "C0123456789", name: "ops" } };
  await connect(["C0123456789"]);
  const limits: number[] = [];
  const { timeout } = AbortSignal;
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  AbortSignal.timeout = (ms) => {
    limits.push(ms);
    return timeout.call(AbortSignal, ms);
  };
  onRequest = async (method) => {
    now += 12_000;
    if (method === "search.messages") throw new Error("timed out");
  };
  try {
    await expect(service.read("team", { query: "deploy" })).rejects.toThrow(
      "ORC stopped before Slack finished",
    );
  } finally {
    AbortSignal.timeout = timeout;
    clock.mockRestore();
  }
  expect(limits).toEqual([15_000, 8_000]);
});

test("rate limits and missing permissions say what to do", async () => {
  await connect(["C0123456789"]);
  const reply = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("slow down", {
      status: 429,
      headers: { "Retry-After": "12" },
    })) as unknown as typeof fetch;
  await expect(service.read("team", { chat_id: "C0123456789" })).rejects.toThrow("in 12 seconds");
  globalThis.fetch = reply;
  replies["conversations.history"] = {
    ok: false,
    error: "missing_scope",
    needed: "channels:history",
  };
  await expect(service.read("team", { chat_id: "C0123456789" })).rejects.toThrow(
    "channels:history",
  );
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
