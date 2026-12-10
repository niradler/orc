import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { ASSISTANT_ID, ChatSettingsSchema, type ChatThread } from "@orc/core/chat";
import { resetConfig, updateGlobalConfig } from "@orc/core/config";
import { orcHome } from "@orc/core/home";
import { AssistantRecallVectorStore } from "@orc/db/assistant-recall";
import { ChatStore } from "@orc/db/chat";
import { closeDb, getSqlite } from "@orc/db/client";
import { semanticAssistantRecall } from "../sessions/assistant-recall.js";
import { setupTestApp, teardownTestApp } from "./helpers.js";

beforeEach(() => {
  setupTestApp();
  closeDb();
  process.env.ORC_DB_PATH = join(orcHome(), "assistant-recall.db");
  resetConfig();
  getSqlite().run("INSERT INTO projects (id, name) VALUES ('a', 'A'), ('b', 'B')");
});

afterEach(teardownTestApp);

function assistantThread(projectId?: string, text?: string): ChatThread {
  const thread: ChatThread = {
    id: crypto.randomUUID(),
    title: "Assistant",
    config: ChatSettingsSchema.parse({}),
    assistant: { id: ASSISTANT_ID },
    cwd: "/assistant",
    host: null,
    backend: "claude",
    runtimeId: null,
    sourceId: null,
    projectId,
    messages: text ? [{ id: crypto.randomUUID(), role: "user", content: text, timestamp: 1 }] : [],
    updatedAt: 1,
  };
  new ChatStore(getSqlite()).save(thread);
  return thread;
}

function configure(
  url: string | undefined,
  memory = true,
  embeddings = true,
  provider: "ollama" | "openai" = "ollama",
) {
  updateGlobalConfig((raw) => {
    raw.assistant = { memory };
    raw.knowledge = {
      session_embeddings: embeddings,
      embedding: { provider, base_url: url, model: "nomic-embed-text" },
    };
  });
}

function embeddingFixture() {
  const documents: string[] = [];
  const queries: string[] = [];
  let unavailable = false;
  let queryGate: (() => Promise<void>) | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { input } = (await request.json()) as { input: string[] };
      const isQuery = input.every((text) => text.startsWith("search_query: "));
      (isQuery ? queries : documents).push(...input);
      if (isQuery) await queryGate?.();
      if (unavailable) return new Response(null, { status: 503 });
      const embeddings = input.map((text) => (/replica|redundancy/.test(text) ? [1, 0] : [0, 1]));
      return Response.json({ embeddings });
    },
  });
  return {
    server,
    documents,
    queries,
    fail: () => {
      unavailable = true;
    },
    blockQuery: (gate: () => Promise<void>) => {
      queryGate = gate;
    },
  };
}

test("project recall finds a paraphrase, reuses vectors and keeps foreign prose out of embeddings", async () => {
  const fixture = embeddingFixture();
  try {
    configure(fixture.server.url.href);
    const own = assistantThread("a", "Set up a replica in Dublin. Fixture secret test-secret.");
    assistantThread("a", "The team picnic is on Friday.");
    assistantThread("b", "Foreign replica location");
    assistantThread(undefined, "Unassigned replica location");
    const fresh = assistantThread("a", "Current replica location");

    const matches = await semanticAssistantRecall(fresh.id, "Where is our redundancy?", 4, "a");
    expect(matches).toEqual([
      expect.objectContaining({
        messageId: own.messages[0]?.id,
        conversation: `/chat?assistant=1&chatThread=${own.id}&project=a`,
        excerpt: "Set up a replica in Dublin. Fixture secret [REDACTED].",
      }),
    ]);
    expect(fixture.documents.toSorted()).toEqual([
      "search_document: Set up a replica in Dublin. Fixture secret [REDACTED].",
      "search_document: The team picnic is on Friday.",
    ]);
    expect(fixture.queries).toEqual(["search_query: Where is our redundancy?"]);

    closeDb();
    expect(await semanticAssistantRecall(fresh.id, "Where is our redundancy?", 4, "a")).toEqual(
      matches,
    );
    expect(fixture.documents).toHaveLength(2);
    expect(await semanticAssistantRecall(fresh.id, "redundancy test-secret", 4, "a")).toEqual([]);
    expect(fixture.queries).toHaveLength(2);
    fixture.fail();
    expect(await semanticAssistantRecall(fresh.id, "Where is our redundancy?", 4, "a")).toEqual([]);
    getSqlite().run("DELETE FROM projects WHERE id = 'a'");
    expect(getSqlite().query("SELECT 1 FROM assistant_recall_vectors").get()).toBeNull();
  } finally {
    await fixture.server.stop(true);
  }
});

test("semantic excerpts include the ranked evidence from a long message", async () => {
  const fixture = embeddingFixture();
  try {
    configure(fixture.server.url.href);
    const replica = "The backup replica runs in Dublin.";
    assistantThread("a", `${"This note records the picnic logistics. ".repeat(18)}${replica}`);
    const fresh = assistantThread("a");
    const matches = await semanticAssistantRecall(fresh.id, "Where is our redundancy?", 4, "a");

    expect(matches).toHaveLength(1);
    expect(matches[0]?.excerpt).toContain(replica);
    expect(matches[0]?.excerpt.length).toBeLessThanOrEqual(460);
  } finally {
    await fixture.server.stop(true);
  }
});

test("semantic recall requires both opt-ins and an active project", async () => {
  const fixture = embeddingFixture();
  try {
    assistantThread("a", "Set up a replica in Dublin.");
    const fresh = assistantThread("a");
    const unassigned = assistantThread();
    configure(fixture.server.url.href, false);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    configure(fixture.server.url.href, true, false);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    configure(fixture.server.url.href);
    expect(await semanticAssistantRecall(unassigned.id, "redundancy", 4, "a")).toEqual([]);
    expect(await semanticAssistantRecall("unknown-thread", "redundancy", 4, "a")).toEqual([]);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "b")).toEqual([]);
    getSqlite().run("UPDATE projects SET status = 'archived' WHERE id = 'a'");
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    expect(fixture.documents).toHaveLength(0);
    expect(fixture.queries).toHaveLength(0);
  } finally {
    await fixture.server.stop(true);
  }
});

test("a source deleted during embedding never returns stale excerpts", async () => {
  const fixture = embeddingFixture();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fixture.blockQuery(async () => {
    arrived.resolve();
    await release.promise;
  });
  try {
    configure(fixture.server.url.href);
    const source = assistantThread("a", "Set up a replica in Dublin.");
    const fresh = assistantThread("a");
    const result = semanticAssistantRecall(fresh.id, "redundancy", 4, "a");
    await arrived.promise;
    getSqlite().run("DELETE FROM chat_threads WHERE id = ?", [source.id]);
    release.resolve();

    expect(await result).toEqual([]);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    expect(getSqlite().query("SELECT 1 FROM assistant_recall_vectors").get()).toBeNull();
  } finally {
    release.resolve();
    await fixture.server.stop(true);
  }
});

test("remote embedding endpoints receive no Assistant recall query or document", async () => {
  assistantThread("a", "Set up a replica in Dublin.");
  const fresh = assistantThread("a");
  const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled"));
  try {
    configure("https://embedding-provider.invalid");
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    configure(undefined, true, true, "openai");
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("local embedding transport rejects redirects and bypasses the environment proxy", async () => {
  const fixture = embeddingFixture();
  let proxyRequests = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      proxyRequests++;
      return new Response(null, { status: 503 });
    },
  });
  const redirect = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.redirect(new URL("/api/embed", fixture.server.url).href, 307),
  });
  const proxyEnv = {
    HTTP_PROXY: proxy.url.href,
    http_proxy: proxy.url.href,
    NO_PROXY: "",
    no_proxy: "",
  };
  const previous = Object.keys(proxyEnv).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, proxyEnv);
  try {
    assistantThread("a", "Set up a replica in Dublin.");
    const fresh = assistantThread("a");
    configure(redirect.url.href);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toEqual([]);
    expect(fixture.documents).toHaveLength(0);
    expect(fixture.queries).toHaveLength(0);
    configure(fixture.server.url.href);
    expect(await semanticAssistantRecall(fresh.id, "redundancy", 4, "a")).toHaveLength(1);
    expect(proxyRequests).toBe(0);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([fixture.server.stop(true), proxy.stop(true), redirect.stop(true)]);
  }
});

test("each project keeps its own recall vectors and loses them with their source chat", () => {
  const store = new AssistantRecallVectorStore(getSqlite());
  const a = assistantThread("a", "first");
  const b = assistantThread("b", "second");
  const vectors = (threadId: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      threadId,
      digest: `${threadId}-${i}`,
      embedding: new Uint8Array([i % 256]),
    }));
  const count = (projectId: string) =>
    getSqlite()
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM assistant_recall_vectors WHERE project_id = ?",
      )
      .get(projectId)?.n;

  store.save("a", "local", vectors(a.id, 512));
  store.save("b", "local", vectors(b.id, 40));
  expect([count("a"), count("b")]).toEqual([512, 40]);

  store.save("a", "other-model", vectors(a.id, 3));
  expect([count("a"), count("b")]).toEqual([3, 40]);

  getSqlite().run("DELETE FROM chat_threads WHERE id = ?", [b.id]);
  expect(count("b")).toBe(0);
});
