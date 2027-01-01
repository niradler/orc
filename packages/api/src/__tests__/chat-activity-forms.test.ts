import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { type ChatMessage, type ChatThread, parseChatThread } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { reconcileChatTurnLeases, TURN_INTERRUPTED_NOTICE } from "../chat-recovery.js";
import { discardTurnJournal, TurnJournal } from "../chat-turn-journal.js";
import { purgeProject } from "../project-purge.js";
import type { createApp } from "../server.js";
import { LIVE_CHAT_ID } from "../sessions/common.js";
import { searchSessions } from "../sessions/search.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(teardownTestApp);

const earlier: ChatMessage = {
  id: "earlier",
  role: "assistant",
  content: "Earlier answer",
  timestamp: 1,
  activity: [
    { type: "tool", id: "old-1", name: "Read", input: "{}", result: "first" },
    { type: "tool", id: "old-2", name: "Bash", input: "ls", result: "second" },
  ],
};

function seed(form: "old" | "new", extra: Partial<ChatThread> = {}): ChatThread {
  const thread = parseChatThread({
    id: crypto.randomUUID(),
    title: `Saved in the ${form} form`,
    config: { agent: "opencode" },
    cwd: "/work",
    host: null,
    backend: "opencode",
    sourceId: null,
    runtimeId: `native-${form}`,
    messages: [earlier],
    updatedAt: 1,
    ...extra,
  });
  if (form === "new") new ChatStore(getSqlite()).save(thread);
  else
    getSqlite()
      .query("INSERT INTO chat_threads (id,title,updated_at,data) VALUES (?,?,?,?)")
      .run(thread.id, thread.title, thread.updatedAt, JSON.stringify(thread));
  expect(rows(thread.id)).toBe(form === "new" ? 2 : 0);
  return thread;
}
const rows = (id: string) =>
  getSqlite()
    .query<{ n: number }, [string]>("SELECT count(*) n FROM chat_activity WHERE thread_id=?")
    .get(id)?.n;
const stored = (id: string) => new ChatStore(getSqlite()).get(id);

for (const form of ["old", "new"] as const)
  describe(`a chat in the ${form} form`, () => {
    test("an interrupted turn is recovered next to the activity before it", async () => {
      const runId = crypto.randomUUID();
      const thread = seed(form, {
        turn: {
          runId,
          startedAt: 1_000,
          status: "running",
          pid: 2_147_483_647,
          host: hostname(),
          lastHeartbeatAt: 2_000,
          epoch: 1,
        },
      });
      const live: ChatMessage = {
        id: "live",
        role: "assistant",
        content: "",
        timestamp: 1_200,
        activity: [],
      };
      const journal = new TurnJournal(runId, () => ({
        provider: { agent: "opencode", providerId: "opencode" },
        threadId: thread.id,
        live,
        sealed: [],
      }));
      journal.recordEvent({ type: "text", text: "half" }, 1_300);
      journal.recordEvent(
        { type: "tool_use", data: { id: "tool-1", name: "Read", input: "{}" } },
        1_400,
      );
      journal.close();
      try {
        await reconcileChatTurnLeases({ db: getSqlite(), now: 5_000 });
        await reconcileChatTurnLeases({ db: getSqlite(), now: 6_000 });
        const messages = stored(thread.id)?.messages;
        expect(messages).toHaveLength(2);
        expect(messages?.[0]).toEqual(earlier);
        expect(messages?.[1]).toMatchObject({ content: "half", turn: { outcome: "interrupted" } });
        expect(messages?.[1]?.activity).toMatchObject([
          { type: "tool", id: "tool-1" },
          { type: "status", text: TURN_INTERRUPTED_NOTICE },
        ]);
        expect(rows(thread.id)).toBe(4);
      } finally {
        discardTurnJournal(runId);
      }
    });

    test("session search finds it by title", async () => {
      const thread = seed(form, { title: `Quartz ${form}`, runtimeId: `search-${form}` });
      getSqlite()
        .query(
          "INSERT INTO gateway_sessions (id,chat_id,backend,mode,runtime_session_id) VALUES (?,?,'opencode','direct',?)",
        )
        .run(`gateway-${form}`, LIVE_CHAT_ID, thread.runtimeId);
      const { hits } = await searchSessions({ q: `quartz ${form}` });
      expect(hits.map((entry) => entry.row.id)).toEqual([`gateway-${form}`]);
    });

    test("purging its project keeps the chat and its activity", async () => {
      const name = `purged-${form}`;
      const project = await (await req(app, "POST", "/projects", { name })).json();
      const thread = seed(form, { projectId: project.id });
      const before = rows(thread.id);
      purgeProject(project.id);
      expect(stored(thread.id)?.projectId ?? null).toBeNull();
      expect(stored(thread.id)?.messages).toEqual([earlier]);
      expect(rows(thread.id)).toBe(before);
    });
  });
