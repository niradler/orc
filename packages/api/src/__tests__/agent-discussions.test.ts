import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Discussion } from "@orc/core/agent-discussions";
import { AgentDefinitionSchema } from "@orc/core/agent-instances";
import { resetConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import { createPackage } from "@orc/core/package-service";
import { ChatStore } from "@orc/db/chat";
import { closeDb, getSqlite } from "@orc/db/client";
import { currentAssistant, drainChatTurns } from "../routes/chat";
import { createApp } from "../server";
import { deliverIdleSessionMessages } from "../session-message-delivery";
import { saveDefinition } from "../sessions/agent-definitions";
import { sendToSession } from "../sessions/control";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof createApp>;
const mock = process.env.ORC_E2E_CHAT_MOCK;
const packages = process.env.ORC_PACKAGES_DIR;
const dbPath = process.env.ORC_DB_PATH;
const members = ["architect", "reviewer"];
const reviewer = AgentDefinitionSchema.parse({ id: "reviewer", profile: "discussion-team/expert" });
beforeAll(() => {
  setupTestApp();
  closeDb();
  process.env.ORC_DB_PATH = join(orcHome(), "discussion.db");
  process.env.ORC_PACKAGES_DIR = join(orcHome(), "packages");
  process.env.ORC_E2E_CHAT_MOCK = "1";
  resetConfig();
  app = createApp();
  createPackage("discussion-team", "name: discussion-team\nversion: 1.0.0\n", [
    {
      path: ".apm/agents/expert.agent.md",
      content: "---\nname: expert\ndescription: Review plans\n---\nReview the work.",
    },
  ]);
  saveDefinition({ ...reviewer, id: "architect" });
  saveDefinition(reviewer);
});

afterAll(async () => {
  await drainChatTurns();
  teardownTestApp();
  for (const [key, value] of Object.entries({
    ORC_PACKAGES_DIR: packages,
    ORC_E2E_CHAT_MOCK: mock,
    ORC_DB_PATH: dbPath,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const question = {
  members,
  speaker: "architect",
  index: 0,
  prompt: "Reply with exactly: Review this",
};
test("operator-led exchange survives restart, forwards only a selected authorized reply and deduplicates turns", async () => {
  const path = `/agent-discussions/${crypto.randomUUID()}`;
  expect(
    (await req(app, "GET", "/agent-discussions", undefined, { Authorization: "Bearer wrong" }))
      .status,
  ).toBe(401);
  expect(
    (await req(app, "GET", "/agent-discussions", undefined, { "X-ORC-Session": "peer" })).status,
  ).toBe(403);
  expect((await req(app, "PUT", path, question, { "X-ORC-Session": "peer" })).status).toBe(403);
  for (const patch of [
    { speaker: "other" },
    { members: ["architect", "architect"] },
    { index: 12 },
    { prompt: "  " },
    { quote: 0 },
  ]) {
    expect((await req(app, "PUT", path, { ...question, ...patch })).status).toBe(400);
  }
  const send = await req(app, "PUT", path, question);
  expect(send.status).toBe(200);
  expect((await send.json<Discussion>()).turns[0]?.status).toBe("pending");
  expect((await req(app, "PUT", path, question)).status).toBe(200);
  expect((await req(app, "PUT", path, { ...question, prompt: "Different" })).status).toBe(409);
  const next = {
    members,
    speaker: "reviewer",
    index: 1,
    quote: 0,
    prompt: "Reply with exactly: Agreed",
  };
  expect((await req(app, "PUT", path, next)).status).toBe(409);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  const before = await (await req(app, "GET", path)).json<Discussion>();
  expect(before.turns[0]?.reply).toBe("Review this");
  expect(getSqlite().query("SELECT COUNT(*) AS n FROM session_messages").get()).toEqual({ n: 1 });
  closeDb();
  resetConfig();
  app = createApp();
  expect(await (await req(app, "GET", path)).json()).toEqual(before);
  expect((await req(app, "PUT", path, { ...next, members: members.toReversed() })).status).toBe(
    409,
  );
  expect((await req(app, "PUT", path, next)).status).toBe(403);
  saveDefinition({ ...reviewer, allowedPeers: ["architect"] }, reviewer);
  expect((await req(app, "PUT", path, next)).status).toBe(200);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  const result = await (await req(app, "GET", path)).json<Discussion>();
  expect(result.turns.map((turn) => [turn.speaker, turn.reply])).toEqual([
    ["architect", "Review this"],
    ["reviewer", "Agreed"],
  ]);
  const chats = new ChatStore(getSqlite());
  expect(chats.latestAssistant("reviewer")?.messages[0]?.content).toContain("Review this");
  expect(chats.latestAssistant("reviewer")?.messages[0]?.content).not.toContain(question.prompt);
  expect(chats.latestAssistant("architect")?.messages).toHaveLength(2);
}, 15000);

test("a mixed delivery cannot expose another message or be shared", async () => {
  const path = `/agent-discussions/${crypto.randomUUID()}`;
  await sendToSession(
    { session_id: currentAssistant("architect").id, body: "Reply with exactly: private answer" },
    { kind: "human", label: "Other conversation" },
  );
  expect((await req(app, "PUT", path, question)).status).toBe(200);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  const result = await (await req(app, "GET", path)).json<Discussion>();
  expect(result.turns[0]?.status).toBe("mixed");
  expect(JSON.stringify(result)).not.toContain("private answer");
  expect(
    (
      await req(app, "PUT", path, {
        members,
        speaker: "reviewer",
        index: 1,
        quote: 0,
        prompt: "What do you think?",
      })
    ).status,
  ).toBe(400);
}, 15000);
test("a rollover delivers to the successor and excludes partial or steered replies", async () => {
  const path = `/agent-discussions/${crypto.randomUUID()}`;
  const before = currentAssistant("architect");
  expect((await req(app, "PUT", path, question)).status).toBe(200);
  const chats = new ChatStore(getSqlite());
  if (!before.assistant) throw new Error("Expected an agent instance");
  before.assistant.handoff = {
    at: Date.now(),
    trigger: "idle",
    status: "ok",
    text: "Continue",
    missing: [],
  };
  chats.save(before);
  await deliverIdleSessionMessages();
  await drainChatTurns();
  const successor = chats.latestAssistant("architect");
  expect(successor?.id).not.toBe(before.id);
  const read = async () => (await req(app, "GET", path)).json<Discussion>();
  expect((await read()).turns[0]?.reply).toBe("Review this");
  const reply = successor?.messages.at(-1);
  if (!successor || !reply?.turn) throw new Error("Missing reply");
  reply.turn.outcome = "interrupted";
  reply.content = "partial private text";
  chats.save(successor);
  expect((await read()).turns[0]?.status).toBe("failed");
  expect(JSON.stringify(await read())).not.toContain("partial private text");
  reply.turn.outcome = "completed";
  reply.turn.startedAt = 1;
  chats.save(successor);
  expect((await read()).turns[0]?.status).toBe("mixed");
  expect(JSON.stringify(await read())).not.toContain("partial private text");
}, 15000);
