import { afterAll, beforeAll, expect, test } from "bun:test";
import { ChatSettingsSchema, ChatThreadSchema } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { bridge_chats, gateway_sessions } from "@orcai/db/schema";
import type { createApp } from "../server.js";
import { LIVE_CHAT_ID } from "../sessions/common.js";
import { chatControl, registerChatControl } from "../sessions/turns.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
const thread = ChatThreadSchema.parse({
  id: crypto.randomUUID(),
  title: "Airline RL lead",
  config: ChatSettingsSchema.parse({ agent: "claude" }),
  cwd: "/tmp/chat-title",
  host: null,
  runtimeId: "native-chat-title",
  sourceId: null,
  backend: "claude-code",
  messages: [],
  updatedAt: Date.now(),
});

beforeAll(async () => {
  app = setupTestApp();
  await getDb()
    .insert(bridge_chats)
    .values({ id: LIVE_CHAT_ID, platform: "telegram", chat_id: LIVE_CHAT_ID })
    .onConflictDoNothing();
  await getDb().insert(gateway_sessions).values({
    id: "chat-title-live",
    chat_id: LIVE_CHAT_ID,
    backend: "claude",
    mode: "direct",
    runtime_session_id: "native-chat-title",
    transcript_path: "/tmp/chat-title.jsonl",
    summary: "Token model access question",
    tokens_used: 10,
    status: "stopped",
    last_activity_at: new Date(),
  });
  new ChatStore(getSqlite()).save(thread);
});
afterAll(teardownTestApp);

const listed = async () =>
  (
    (await (await req(app, "GET", "/sessions/live?active=false&agent=claude")).json()) as {
      sessions: { id: string; name: string | null; status: string }[];
    }
  ).sessions.find((session) => session.id === "chat-title-live");

test("a native session backing a chat thread lists with the thread title", async () => {
  expect((await listed())?.name).toBe("Airline RL lead");
  const hits = (await (await req(app, "GET", "/sessions/live/search?q=Airline")).json()) as {
    hits: { id: string; name: string | null }[];
  };
  expect(hits.hits.find((hit) => hit.id === "chat-title-live")?.name).toBe("Airline RL lead");
});

test("a native session with a resident chat process lists idle, not stopped", async () => {
  expect((await listed())?.status).toBe("stopped");
  const real = chatControl();
  registerChatControl({ ...real, resident: (id) => id === thread.id });
  try {
    expect((await listed())?.status).toBe("idle");
  } finally {
    registerChatControl(real);
  }
});
