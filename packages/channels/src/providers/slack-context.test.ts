import { expect, test } from "bun:test";
import { ChannelConnectionSchema, type ChannelInbound } from "@orcai/core/channels";
import type { NativePayload } from "./base.js";
import { createChannelTransport } from "./registry.js";
import { readSlackContext } from "./slack-context.js";

const invocation: ChannelInbound = {
  connection: "slack",
  chat: "C1",
  sender: "U1",
  thread: "1.000001",
  root: "5.000001",
  text: "What happened?",
  message_id: "C1:5.000001",
  kind: "message",
  is_direct: false,
  is_mention: true,
};

test("Slack thread context includes the parent and earlier replies through the trigger boundary", async () => {
  const requests: NativePayload[] = [];
  const context = await readSlackContext(
    async (method, payload) => {
      requests.push({ method, ...payload });
      if (method === "conversations.info") return { channel: { name: "ops", is_private: true } };
      return {
        has_more: true,
        messages: [
          { ts: "1.000001", user: "U2", text: "Original question" },
          { ts: "2.000001", user: "U1", text: "Earlier answer" },
          { ts: "3.000001", user: "BOT", text: "Already in the agent session" },
          { ts: "5.000001", user: "U1", text: "Current trigger" },
          { ts: "6.000001", user: "U2", text: "Future reply" },
        ],
      };
    },
    invocation,
    "T1",
    (entry) => entry.user === "BOT",
  );
  expect(requests).toContainEqual({
    method: "conversations.replies",
    channel: "C1",
    ts: "1.000001",
    latest: "5.000001",
    limit: 12,
  });
  expect(context.destination).toContain("#ops (C1). Audience: private channel members");
  expect(context.destination).toContain("https://app.slack.com/client/T1/C1/thread/C1-1.000001");
  expect(context.parent).toBe("Parent (U2, 1.000001): Original question");
  expect(context.through).toBe("C1:3.000001");
  expect(context.history).toBe(
    ["Reply (U1, 2.000001): Earlier answer", "More Slack replies exist outside this excerpt."].join(
      "\n",
    ),
  );
});

test("scoped Slack reads constrain both parent lookups and replies to the authorized senders", async () => {
  const read = async () => ({
    messages: [
      { ts: "1.000001", user: "outside", text: "private parent" },
      { ts: "2.000001", user: "U1", text: "allowed" },
      { ts: "3.000001", user: "U2", text: "peer" },
      { ts: "4.000001", user: "outside", text: "denied" },
    ],
  });
  for (const authors of [["U1"], ["U1", "U2"]]) {
    const result = await readSlackContext(read, invocation, "T1", () => false, { authors });
    expect(result.parent).not.toContain("private parent");
    expect(result.history).toContain("allowed");
    expect(result.history).not.toContain("denied");
    expect(result.history?.includes("peer")).toBe(authors.includes("U2"));
  }
});

test("Slack falls back to the exact parent and reports missing replies", async () => {
  const read = async (method: string, payload: NativePayload) => {
    if (method !== "conversations.history") throw new Error("missing_scope");
    expect(payload).toEqual({
      channel: "C1",
      latest: "1.000001",
      inclusive: true,
      limit: 1,
    });
    return { messages: [{ ts: "1.000001", user: "U2", text: "Root only" }] };
  };
  const result = await readSlackContext(read, invocation, "T1", () => false);
  expect(result.parent).toBe("Parent (U2, 1.000001): Root only");
  expect(result.history).toBe("Earlier Slack replies could not be read.");
  expect(result.through).toBeUndefined();
});

test("Slack follow-ups fetch only replies between the previous turn and the current message", async () => {
  const context = await readSlackContext(
    async (method, payload) => {
      expect(method).toBe("conversations.replies");
      expect(payload.oldest).toBe("2.000001");
      return {
        messages: [
          { ts: "1.000001", user: "U2", text: "Parent already seen" },
          { ts: "2.000001", user: "U1", text: "Another message already seen" },
          { ts: "4.000001", user: "U3", text: "Missed reply" },
        ],
      };
    },
    invocation,
    "T1",
    () => false,
    { after: "C1:2.000001" },
  );
  expect(context.history).toBe("Reply (U3, 4.000001): Missed reply");
});

test("Slack restores parent and audience during replay and retains the cursor on rate limiting", async () => {
  const result = await readSlackContext(
    async (method) => {
      if (method === "conversations.info")
        return { channel: { name: "shared", is_ext_shared: true } };
      if (method === "conversations.history")
        return {
          messages: [{ ts: "1.000001", user: "U1", text: "Parent from a much older turn" }],
        };
      throw new Error("rate_limited");
    },
    invocation,
    "T1",
    () => false,
    { after: "C1:2.000001", bootstrap: true },
  );
  expect(result.parent).toContain("Parent from a much older turn");
  expect(result.destination).toContain("including external organizations");
  expect(result.history).toBe("Earlier Slack replies could not be read.");
  expect(result.through).toBe("C1:2.000001");
});

test("both Slack transports read thread context with GET and their own connection identity", async () => {
  const fetchBefore = globalThis.fetch;
  const requests: Array<{ url: URL; init?: RequestInit | undefined }> = [];
  globalThis.fetch = (async (input: URL, init?: RequestInit) => {
    requests.push({ url: new URL(input), init });
    return Response.json({
      ok: true,
      messages: [{ ts: "1.000001", user: "U2", text: "Original" }],
      channel: { name: "ops" },
    });
  }) as typeof fetch;
  try {
    for (const [provider, credentials, expectedHeaders] of [
      ["slack", { bot_token: "bot-fixture" }, { Authorization: "Bearer bot-fixture" }],
      [
        "slack-user",
        { token: "user-fixture", cookie: "cookie-fixture" },
        { Authorization: "Bearer user-fixture", Cookie: "d=cookie-fixture" },
      ],
    ] as const) {
      requests.length = 0;
      const transport = createChannelTransport(
        ChannelConnectionSchema.parse({ id: provider, name: provider, provider }),
        credentials,
      );
      const result = await transport.readSlackContext?.(invocation, {});
      expect(result?.parent).toContain("Original");
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request.url.origin).toBe("https://slack.com");
        expect(request.url.searchParams.get("channel")).toBe("C1");
        expect(request.init).toMatchObject({
          method: "GET",
          headers: expectedHeaders,
          redirect: "error",
        });
        expect(request.init?.body).toBeUndefined();
      }
    }
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("Slack classifies DM, group DM, public and private destinations without a member list", async () => {
  for (const [channelType, expected] of [
    ["im", "DM participants"],
    ["mpim", "group DM participants"],
    ["channel", "people with access to the public Slack channel"],
    ["group", "private channel members"],
    [undefined, "unknown Slack conversation visibility"],
  ] as const) {
    const result = await readSlackContext(
      async () => {
        throw new Error("Missing conversations.info scope");
      },
      { ...invocation, root: invocation.thread, slack: { channelType } },
      "T1",
      () => false,
    );
    expect(result.destination).toContain(`Audience: ${expected}.`);
  }
});

test("Slack replay enrichment reads only the parent and current audience", async () => {
  const methods: string[] = [];
  const result = await readSlackContext(
    async (method) => {
      methods.push(method);
      return method === "conversations.history"
        ? { messages: [{ ts: "1.000001", user: "U2", text: "Original" }] }
        : { channel: { name: "ops", is_private: true } };
    },
    invocation,
    "T1",
    () => false,
    { bootstrap: true, parentOnly: true },
  );
  expect(methods.sort()).toEqual(["conversations.history", "conversations.info"]);
  expect(result.parent).toContain("Original");
  expect(result.history).toBeUndefined();
});

test("Slack bounds a full history page and resumes from the last covered reply", async () => {
  const result = await readSlackContext(
    async (method) => {
      if (method === "conversations.info") return {};
      if (method === "conversations.history")
        return { messages: [{ ts: "1.000001", user: "U".repeat(100), text: "p".repeat(1800) }] };
      return {
        messages: Array.from({ length: 15 }, (_, index) => ({
          ts: `3.${String(index + 1).padStart(6, "0")}`,
          user: "U".repeat(100),
          text: "r".repeat(500),
        })),
      };
    },
    invocation,
    "T1",
    () => false,
    { after: "C1:2.000001", bootstrap: true },
  );
  expect([result.parent, result.history].join("\n").length).toBeLessThanOrEqual(8000);
  expect(result.history).toContain("More Slack replies exist outside this excerpt.");
  expect(result.through).toBe("C1:3.000012");
});
