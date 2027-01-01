import { afterAll, beforeAll, expect, test } from "bun:test";
import { type ChatMessage, type ChatThread, ChatThreadSchema } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";
import { restoreInlineActivity } from "@orcai/db/chat-activity";
import { getSqlite } from "@orcai/db/client";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof setupTestApp>;
const tools = "55555555-5555-4555-8555-555555555555";
const prose = "66666666-6666-4666-8666-666666666666";
const agentOnly = "77777777-7777-4777-8777-777777777777";
const native = "88888888-8888-4888-8888-888888888888";
const image = `data:image/png;base64,${"A".repeat(40_000)}`;
const claudeImage = JSON.stringify([
  { type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(40_000) } },
]);

function turns(count: number, assistant: (turn: number) => Partial<ChatMessage>): ChatMessage[] {
  return Array.from({ length: count }, (_, turn) => [
    { id: crypto.randomUUID(), role: "user" as const, content: `Turn ${turn}`, timestamp: turn },
    {
      id: crypto.randomUUID(),
      role: "assistant" as const,
      content: `Answer ${turn}`,
      timestamp: turn,
      ...assistant(turn),
    },
  ]).flat();
}

function save(id: string, messages: ChatMessage[], historyBefore: number | null = null) {
  new ChatStore(getSqlite()).save(
    ChatThreadSchema.parse({
      id,
      title: "Window",
      config: { agent: "claude" },
      cwd: "/tmp",
      host: null,
      runtimeId: null,
      sourceId: null,
      backend: "claude-sdk",
      messages,
      historyBefore,
      updatedAt: Date.now(),
    }),
  );
}

async function tail(id: string): Promise<ChatThread> {
  const response = await req(app, "GET", `/chat/threads/${id}?window=tail`);
  expect(response.status).toBe(200);
  return response.json();
}

async function everything(id: string): Promise<ChatMessage[]> {
  const first = await tail(id);
  const messages = [...first.messages];
  let cursor = first.olderId;
  while (cursor) {
    const response = await req(app, "GET", `/chat/threads/${id}/history?beforeId=${cursor}`);
    expect(response.status).toBe(200);
    const page = await response.json();
    expect(page.before).toBeNull();
    messages.unshift(...page.messages);
    cursor = page.beforeId;
  }
  return messages;
}

beforeAll(() => {
  app = setupTestApp();
  save(
    tools,
    turns(30, (turn) => ({
      activity: [
        {
          type: "tool",
          id: `tool-${turn}`,
          name: "Bash",
          input: "{}",
          result: turn === 29 ? image : turn === 28 ? claudeImage : `${turn}:${"x".repeat(40_000)}`,
        },
      ],
    })),
  );
  save(
    prose,
    turns(20, (turn) => ({ content: `${turn}:${"y".repeat(100_000)}` })),
  );
  save(
    agentOnly,
    Array.from({ length: 40 }, (_, turn) => ({
      id: crypto.randomUUID(),
      role: "assistant" as const,
      content: "z".repeat(100_000),
      timestamp: turn,
    })),
  );
  save(
    native,
    turns(30, () => ({})),
    7,
  );
});

afterAll(() => teardownTestApp());

test("opening a conversation returns its newest whole turns with large tool output clipped", async () => {
  const thread = await tail(tools);
  expect(thread.messages).toHaveLength(16);
  expect(thread.messages[0]).toMatchObject({ role: "user", content: "Turn 22" });
  expect(thread.olderId).toBe(thread.messages[0]?.id);
  const results = thread.messages.flatMap((message) =>
    (message.activity ?? []).flatMap((item) => (item.type === "tool" ? [item] : [])),
  );
  expect(results.at(-1)?.result).toBe(image);
  expect(results.at(-1)?.resultChars).toBeUndefined();
  expect(results.at(-2)?.result).toBe(claudeImage);
  expect(results.at(-2)?.resultChars).toBeUndefined();
  expect(results[0]?.result).toHaveLength(16 * 1024);
  expect(results[0]?.resultChars).toBe(40_003);
  const full = await req(app, "GET", `/chat/threads/${tools}`);
  expect((await full.json()).messages).toHaveLength(60);
});

test("older pages reach the first message once, in order", async () => {
  const messages = await everything(tools);
  expect(messages.map((message) => message.content)).toEqual(
    turns(30, (turn) => ({ content: `Answer ${turn}` })).map((message) => message.content),
  );
  expect(new Set(messages.map((message) => message.id)).size).toBe(60);
});

test("one tool call reads back in full", async () => {
  const response = await req(app, "GET", `/chat/threads/${tools}/tools/tool-3`);
  expect(response.status).toBe(200);
  expect((await response.json()).result).toBe(`3:${"x".repeat(40_000)}`);
  expect((await req(app, "GET", `/chat/threads/${tools}/tools/missing`)).status).toBe(404);
});

test("the byte budget ends the window at a turn boundary", async () => {
  const thread = await tail(prose);
  expect(thread.messages.length).toBeLessThan(40);
  expect(thread.messages[0]?.role).toBe("user");
  expect(JSON.stringify(thread.messages).length).toBeLessThan(800_000);
  expect((await everything(prose)).length).toBe(40);
});

test("a stretch with no user turn still stops at twice the budget", async () => {
  const thread = await tail(agentOnly);
  expect(JSON.stringify(thread.messages).length).toBeLessThan(1_200_000);
  expect((await everything(agentOnly)).length).toBe(40);
});

test("a cursor the conversation no longer holds is a conflict", async () => {
  const stale = await req(app, "GET", `/chat/threads/${tools}/history?beforeId=gone`);
  expect(stale.status).toBe(409);
  expect((await req(app, "GET", `/chat/threads/${tools}/history`)).status).toBe(400);
});

test("the last stored page hands over to the native transcript cursor", async () => {
  const first = await tail(native);
  let cursor = first.olderId;
  let page: { before: number | null; beforeId?: string | null; messages: ChatMessage[] } | null =
    null;
  const seen = [...first.messages];
  while (cursor) {
    const response = await req(app, "GET", `/chat/threads/${native}/history?beforeId=${cursor}`);
    expect(response.status).toBe(200);
    page = await response.json();
    seen.unshift(...(page?.messages ?? []));
    if (page?.beforeId) expect(page.before).toBeNull();
    cursor = page?.beforeId ?? null;
  }
  expect(page?.before).toBe(7);
  expect(seen).toHaveLength(60);
});

test("text first leaves large activity out of the same window, and small activity in", async () => {
  const full = await tail(tools);
  const response = await req(app, "GET", `/chat/threads/${tools}?window=tail&activity=defer`);
  const text = await response.json();
  expect(text).toEqual({
    ...full,
    activityDeferred: true,
    messages: full.messages.map(({ activity: _, ...message }) => message),
  });
  const small = await req(app, "GET", `/chat/threads/${native}?window=tail&activity=defer`);
  expect(await small.json()).toEqual(await tail(native));
});

test("a chat in the old form reads the same as one with activity rows", async () => {
  const db = getSqlite();
  const read = async () => [
    await tail(tools),
    await everything(tools),
    await (await req(app, "GET", `/chat/threads/${tools}`)).json(),
    await (await req(app, "GET", `/chat/threads/${tools}?window=tail&activity=defer`)).json(),
    await (await req(app, "GET", `/chat/threads/${tools}/tools/tool-3`)).json(),
  ];
  const rows = () =>
    db.query("SELECT COUNT(*) AS n FROM chat_activity WHERE thread_id = ?").get(tools);
  expect(rows()).toEqual({ n: 30 });
  const stored = await read();
  restoreInlineActivity(db);
  expect(rows()).toEqual({ n: 0 });
  expect(await read()).toEqual(stored);
});
