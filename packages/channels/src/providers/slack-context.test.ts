import { expect, test } from "bun:test";
import type { ChannelInbound } from "@orc/core/channels";
import type { NativePayload } from "./base.js";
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
    limit: 15,
  });
  expect(context.destination).toContain("#ops (C1). Audience: private channel members");
  expect(context.destination).toContain("https://app.slack.com/client/T1/C1/thread/C1-1.000001");
  expect(context.history).toBe(
    [
      "Parent (U2, 1.000001): Original question",
      "Reply (U1, 2.000001): Earlier answer",
      "More Slack replies exist outside this excerpt.",
    ].join("\n"),
  );
});

test("Slack falls back to the exact parent and reports missing replies", async () => {
  const read = async (method: string, payload: NativePayload) => {
    if (method !== "conversations.history") throw new Error("missing_scope");
    expect(payload).toEqual({
      channel: "C1",
      oldest: "1.000001",
      latest: "1.000001",
      inclusive: true,
      limit: 1,
    });
    return { messages: [{ ts: "1.000001", user: "U2", text: "Root only" }] };
  };
  expect((await readSlackContext(read, invocation, "T1", () => false)).history).toBe(
    "Parent (U2, 1.000001): Root only\nEarlier Slack replies could not be read.",
  );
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
    "C1:2.000001",
  );
  expect(context.history).toBe("Reply (U3, 4.000001): Missed reply");
});
