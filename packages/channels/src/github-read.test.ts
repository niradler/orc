import { afterEach, beforeEach, expect, test } from "bun:test";
import { ChannelStore } from "@orcai/db/channels";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { githubSearchQuery } from "./providers/github-read.js";
import { ChannelService } from "./service.js";

const originalFetch = globalThis.fetch;
const root = "https://api.github.com/repos/acme/app";
const entry = (id: number, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  body,
  user: { login: "dana" },
  created_at: "2026-01-01T00:00:00Z",
  ...extra,
});
let replies: Record<string, unknown>;
let urls: URL[];
let service: ChannelService;

beforeEach(async () => {
  createTestDb();
  urls = [];
  replies = {
    "/issues/7": entry(1, "Please review", {
      number: 7,
      title: "Add reading",
      state: "closed",
      comments: 101,
      pull_request: { merged_at: "2026-01-02T00:00:00Z" },
      repository_url: root,
      html_url: "https://github.com/acme/app/pull/7",
    }),
    "/issues/7/comments": Array.from({ length: 101 }, (_, i) =>
      entry(100 + i, `comment ${i}`, { issue_url: `${root}/issues/7` }),
    ),
    "/pulls/7/reviews": [
      entry(300, "", { state: "COMMENTED", pull_request_url: `${root}/pulls/7` }),
      entry(301, "Ship it", { state: "APPROVED", pull_request_url: `${root}/pulls/7` }),
      entry(302, "draft", { state: "PENDING", pull_request_url: `${root}/pulls/7` }),
    ],
    "/pulls/7/comments": [
      entry(400, "Rename this", {
        path: "src/a.ts",
        line: 12,
        pull_request_url: `${root}/pulls/7`,
      }),
    ],
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const reply = replies[url.pathname.replace("/repos/acme/app", "")];
    if (reply instanceof Response) return reply;
    if (!Array.isArray(reply)) return Response.json(reply ?? {}, { status: reply ? 200 : 404 });
    const size = Number(url.searchParams.get("per_page"));
    const page = Number(url.searchParams.get("page"));
    return Response.json(reply.slice((page - 1) * size, page * size));
  }) as typeof fetch;
  service = new ChannelService(new ChannelStore(getSqlite()), () => ({
    identity: async () => ({ id: "1", name: "bot" }),
    send: async () => "1",
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  }));
  await service.save({
    id: "repo",
    name: "App",
    provider: "github",
    enabled: true,
    config: { repository: "acme/app", transport: "webhook", read_chats: ["*"] },
    credentials: { token: "fixture", webhook_secret: "fixture-secret-0123456789abcdef-0123" },
  });
});
afterEach(async () => {
  await service.stop();
  globalThis.fetch = originalFetch;
});

test("a pull request reads once, in order, across every endpoint", async () => {
  const link = "https://github.com/acme/app/pull/7/files";
  const messages = [];
  let cursor: string | null | undefined;
  do {
    const page = await service.read("repo", { link, limit: 40, ...(cursor ? { cursor } : {}) });
    expect(page.messages.length).toBeLessThanOrEqual(40);
    messages.push(...page.messages);
    cursor = page.next_cursor;
  } while (cursor);
  expect(messages).toHaveLength(104);
  expect(new Set(messages.map((m) => m.id)).size).toBe(104);
  expect(messages[0]).toMatchObject({
    kind: "pull request",
    title: "Add reading",
    state: "merged",
    text: "Please review",
  });
  expect(messages.slice(-2)).toEqual([
    expect.objectContaining({ kind: "review", state: "approved", text: "Ship it" }),
    expect.objectContaining({ kind: "inline comment", title: "src/a.ts:12" }),
  ]);
});

test("a conversation that moved to another repository is never returned", async () => {
  const moved = () => service.read("repo", { chat_id: "acme/app", thread_id: "7" });
  replies["/issues/7"] = entry(1, "private", {
    number: 7,
    repository_url: "https://api.github.com/repos/acme/secret",
  });
  await expect(moved()).rejects.toThrow("has moved");
  replies["/issues/7"] = new Response(null, {
    status: 301,
    headers: { location: "https://api.github.com/repositories/2/issues/1" },
  });
  await expect(moved()).rejects.toThrow("has moved");
  expect(urls.every((url) => url.pathname === "/repos/acme/app/issues/7")).toBe(true);
});

test("everything still means the configured repository only", async () => {
  await expect(service.read("repo", { chat_id: "acme/other", thread_id: "7" })).rejects.toThrow(
    "cannot read acme/other",
  );
  await expect(service.read("repo", { chat_id: "acme/app" })).rejects.toThrow("thread_id");
  await expect(
    service.read("repo", { chat_id: "acme/app", thread_id: "7/../../../other/issues/1" }),
  ).rejects.toThrow("thread_id");
  expect(urls).toEqual([]);
});

test("search stays inside the repository", () => {
  expect(githubSearchQuery("acme/app", ' is:open  label:"needs: help" -author:dana ')).toBe(
    'repo:acme/app is:open label:"needs: help" -author:dana',
  );
  for (const query of [
    "repo:acme/secret x",
    "x -repo:acme/app",
    "REPO:acme/secret",
    "org:acme",
    "user:acme",
    "project:acme/1",
    "x OR repo:acme/secret",
    "a OR b",
    "(a)",
    'a" OR repo:acme/secret',
    'a\\" repo:acme/secret "',
    "\u200brepo:acme/secret",
    "ｒｅｐｏ:acme/secret",
    "is:open,repo:acme/secret",
  ])
    expect(() => githubSearchQuery("acme/app", query)).toThrow();
});

test("a rate limit without retry-after uses the reset time", async () => {
  replies["/issues/7"] = new Response("{}", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 90),
    },
  });
  await expect(service.read("repo", { chat_id: "acme/app", thread_id: "7" })).rejects.toThrow(
    /in (89|90) seconds/,
  );
});
