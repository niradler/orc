import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ChannelConnection } from "@orcai/core/channels";
import { ChannelStore } from "@orcai/db/channels";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { channelProvider, channelProviderInfo } from "./providers/registry.js";
import { ChannelService } from "./service.js";

type Fixture = {
  config?: Record<string, unknown>;
  credentials: Record<string, string>;
  allowed: string;
  thread?: string;
  /** Another way to write the allowed ID. */
  alias: string;
  denied: string;
  malformed: string;
  link: string;
  deniedLink: string;
  badLink: string;
  /** Provider replies; `from` is the conversation the provider says the text came from. */
  reply(path: string, from: string, hidden: number): unknown;
  /** A page of the provider's own search over `matches`, newest first. */
  search?(url: URL, matches: Match[]): unknown;
};
type Match = { id: number; hidden: boolean };

const slackReply: Fixture["reply"] = (path, from, hidden) => {
  const message = { ts: "1732000000.000100", user: "U1", text: "found" };
  if (path.endsWith("/conversations.info")) return { ok: true, channel: { name: "ops" } };
  if (path.endsWith("/search.messages"))
    return {
      ok: true,
      messages: {
        matches: [
          ...(from ? [{ ...message, channel: { id: from } }] : []),
          ...Array.from({ length: hidden }, () => ({
            ...message,
            text: "hidden",
            channel: { id: "D0000000009" },
          })),
        ],
        paging: { pages: hidden ? 5 : 1 },
      },
    };
  return { ok: true, messages: [message] };
};
const slackSearch: Fixture["search"] = (url, matches) => {
  if (!url.pathname.endsWith("/search.messages")) return slackReply(url.pathname, "", 0);
  const count = Number(url.searchParams.get("count"));
  const page = Number(url.searchParams.get("page"));
  return {
    ok: true,
    messages: {
      matches: matches.slice((page - 1) * count, page * count).map(({ id, hidden }) => ({
        ts: `${1732000000 + id}.000100`,
        text: `${id}`,
        channel: { id: hidden ? "D0000000009" : "C0123456789", name: "ops" },
      })),
      paging: { pages: Math.ceil(matches.length / count) },
    },
  };
};
const slackFixture = {
  allowed: "C0123456789",
  alias: " C0123456789 ",
  denied: "D0123456789",
  malformed: "#ops",
  link: "https://acme.slack.com/archives/C0123456789/p1732000000000100",
  deniedLink: "https://acme.slack.com/archives/D0123456789/p1732000000000100",
  badLink: "https://example.test/archives/C0123456789",
  reply: slackReply,
  search: slackSearch,
};
const issue = (repository: string) => ({
  number: 7,
  title: "Deploy",
  state: "open",
  body: "found",
  user: { login: "dana" },
  created_at: "2026-01-01T00:00:00Z",
  repository_url: `https://api.github.com/repos/${repository}`,
});
const fixtures: Record<string, Fixture> = {
  slack: {
    ...slackFixture,
    credentials: { bot_token: "xoxb-fixture", app_token: "xapp-fixture" },
  },
  "slack-user": {
    ...slackFixture,
    credentials: { token: "xoxc-fixture", cookie: "xoxd-fixture" },
  },
  github: {
    config: { repository: "Acme/App", transport: "webhook" },
    credentials: { token: "fixture", webhook_secret: "fixture-secret-0123456789abcdef-0123" },
    allowed: "acme/app",
    thread: "7",
    alias: "ACME/App",
    denied: "acme/other",
    malformed: "#7",
    link: "https://github.com/Acme/App/issues/7",
    deniedLink: "https://github.com/acme/other/issues/7",
    badLink: "https://example.test/acme/app/issues/7",
    reply(path, from, hidden) {
      if (path.endsWith("/comments")) return [];
      if (!path.endsWith("/search/issues")) return issue(from);
      const items = [
        ...(from ? [issue(from)] : []),
        ...Array.from({ length: hidden }, () => ({ ...issue("acme/other"), body: "hidden" })),
      ];
      return { total_count: items.length + hidden * 10, items };
    },
    search(url, matches) {
      const inRepository = matches.filter(({ hidden }) => !hidden);
      const size = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page"));
      return {
        total_count: inRepository.length,
        items: inRepository
          .slice((page - 1) * size, page * size)
          .map(({ id }) => ({ ...issue("acme/app"), number: id, body: `${id}` })),
      };
    },
  },
  telegram: {
    credentials: { token: "1:fixture" },
    allowed: "-1001234567890",
    alias: " -1001234567890 ",
    denied: "-1009999999999",
    malformed: "my group",
    link: "https://t.me/c/1234567890/5",
    deniedLink: "https://t.me/c/9999999999/5",
    badLink: "https://example.test/c/1234567890/5",
    reply: () => ({}),
  },
};

const originalFetch = globalThis.fetch;
let service: ChannelService;
let requests: string[] = [];
let respond: (path: string, url: URL) => Response;

beforeEach(() => {
  createTestDb();
  requests = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    return respond(url.pathname, url);
  }) as typeof fetch;
  service = new ChannelService(new ChannelStore(getSqlite()), () => ({
    identity: async () => ({ id: "account", name: "Account" }),
    send: async () => "1",
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  }));
});
afterEach(async () => {
  await service.stop();
  globalThis.fetch = originalFetch;
});

const configure = (provider: string, { config, credentials }: Fixture, read_chats: string[]) =>
  service.save({
    id: "team",
    name: "Team",
    provider,
    enabled: true,
    revision: service.connections()[0]?.revision ?? 0,
    config: { ...config, read_chats },
    credentials,
  });

test("every registered provider has a contract fixture", () => {
  expect(channelProviderInfo.map((info) => info.id).sort()).toEqual(
    Object.keys(fixtures).sort() as never,
  );
});

for (const info of channelProviderInfo) {
  const fixture = fixtures[info.id] as Fixture;
  const { allowed, denied, thread } = fixture;
  const { reading } = channelProvider(info.id);
  const connect = (read_chats: string[]) => configure(info.id, fixture, read_chats);
  const readAllowed = () =>
    service.read("team", { chat_id: allowed, ...(thread ? { thread_id: thread } : {}) });
  const canRead = info.reading.read.available;
  const canSearch = info.reading.search.available;

  test(`${info.id}: declared abilities match the implementation`, () => {
    expect(canRead).toBe("run" in reading.read);
    expect(canSearch).toBe("run" in reading.search);
    expect(info.reading.read.note).not.toBe("");
    expect(info.reading.search.note).not.toBe("");
  });

  test(`${info.id}: IDs are normalized and impossible ones are refused on save`, async () => {
    respond = () => Response.json({});
    await connect([fixture.alias, allowed]);
    expect(service.connection("team").config.read_chats).toEqual([allowed]);
    await expect(connect([fixture.malformed])).rejects.toThrow(info.reading.chat_help);
  });

  test(`${info.id}: an impossible ID saved earlier stays saved and grants nothing`, async () => {
    respond = () => Response.json({});
    await connect([allowed]);
    const stored = JSON.stringify({ ...fixture.config, read_chats: [fixture.malformed] });
    getSqlite().query("UPDATE channels SET config = ?").run(stored);
    await connect([fixture.malformed, allowed]);
    expect(service.connection("team").config.read_chats).toEqual([fixture.malformed, allowed]);
    await expect(service.read("team", { chat_id: fixture.malformed })).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  test(`${info.id}: links resolve to the same IDs`, () => {
    const connection = { config: fixture.config ?? {} } as ChannelConnection;
    const from = (link: string) => reading.fromLink(link, connection)?.chat_id;
    expect(from(fixture.link)).toBe(allowed);
    expect(from(fixture.deniedLink)).toBe(denied);
    expect(from(fixture.badLink)).toBeUndefined();
    expect(from("not a link")).toBeUndefined();
  });

  if (!canRead)
    test(`${info.id}: reading says why it is unavailable`, async () => {
      await connect(["*"]);
      await expect(readAllowed()).rejects.toThrow(info.reading.read.note);
      expect(requests).toEqual([]);
    });
  if (!canSearch)
    test(`${info.id}: search says why it is unavailable`, async () => {
      await connect(["*"]);
      await expect(service.read("team", { query: "deploy" })).rejects.toThrow(
        info.reading.search.note,
      );
      expect(requests).toEqual([]);
    });

  if (canRead) {
    test(`${info.id}: off, denied IDs and denied links never reach the provider`, async () => {
      respond = (path) => Response.json(fixture.reply(path, denied, 0));
      await connect([]);
      await expect(readAllowed()).rejects.toThrow("Reading is off");
      await connect([allowed]);
      await expect(
        service.read("team", { chat_id: denied, ...(thread ? { thread_id: thread } : {}) }),
      ).rejects.toThrow();
      await expect(service.read("team", { link: fixture.deniedLink })).rejects.toThrow();
      await expect(service.read("team", { link: fixture.badLink })).rejects.toThrow();
      expect(requests).toEqual([]);
    });

    test(`${info.id}: an allowed conversation reads by ID and by link`, async () => {
      respond = (path) => Response.json(fixture.reply(path, allowed, 0));
      await connect([allowed]);
      for (const history of [
        await readAllowed(),
        await service.read("team", { link: fixture.link }),
      ])
        expect(history.messages.map((m) => [m.chat_id, m.text])).toEqual([[allowed, "found"]]);
    });

    test(`${info.id}: turning reading off while the provider answers withholds the text`, async () => {
      await connect([allowed]);
      respond = (path) => {
        const { config } = service.connection("team");
        getSqlite()
          .query("UPDATE channels SET config = ?")
          .run(JSON.stringify({ ...config, read_chats: [] }));
        return Response.json(fixture.reply(path, allowed, 0));
      };
      await expect(readAllowed()).rejects.toThrow("Reading is off");
    });

    test(`${info.id}: removing the conversation while the provider answers withholds the text`, async () => {
      await connect([allowed]);
      respond = (path) => {
        const { config } = service.connection("team");
        getSqlite()
          .query("UPDATE channels SET config = ?")
          .run(JSON.stringify({ ...config, read_chats: [denied] }));
        return Response.json(fixture.reply(path, allowed, 0));
      };
      expect(await readAllowed()).toEqual({ messages: [], next_cursor: null });
    });

    test(`${info.id}: a rate limit says when to try again`, async () => {
      await connect([allowed]);
      respond = () => new Response("busy", { status: 429, headers: { "retry-after": "30" } });
      await expect(readAllowed()).rejects.toThrow("in 30 seconds");
    });

    test(`${info.id}: a fault in the provider code is not reported as a network problem`, async () => {
      await connect([allowed]);
      const { read } = reading;
      if (!("run" in read)) throw new Error("expected a readable provider");
      const { run } = read;
      read.run = async () => {
        throw new TypeError("bug");
      };
      try {
        await expect(readAllowed()).rejects.toThrow(new TypeError("bug"));
      } finally {
        read.run = run;
      }
    });
  }

  if (canSearch)
    test(`${info.id}: hidden matches change nothing in a search result`, async () => {
      await connect([allowed]);
      const search = (from: string, hidden: number) => {
        respond = (path) => Response.json(fixture.reply(path, from, hidden));
        return service.read("team", { query: "deploy", limit: 3 });
      };
      expect(await search("", 1)).toEqual({ messages: [], next_cursor: null });
      expect(await search("", 3)).toEqual(await search("", 0));
      expect(await search(allowed, 2)).toEqual(await search(allowed, 0));
      await connect(["*"]);
      await expect(service.read("team", { query: "deploy", cursor: "nonsense" })).rejects.toThrow(
        "next_cursor",
      );
    });

  const { search } = fixture;
  if (canSearch && search)
    test(`${info.id}: paging to the end is the same with and without hidden matches`, async () => {
      await connect([allowed]);
      const all = Array.from({ length: 700 }, (_, index) => ({
        id: 1000 - index,
        hidden: index % 7 < 4 || (index > 200 && index < 420),
      }));
      const visible = all.filter(({ hidden }) => !hidden);
      const run = async (matches: Match[], limits: number[]) => {
        respond = (_path, url) => Response.json(search(url, matches));
        const pages = [];
        let cursor: string | undefined;
        do {
          const limit = limits[Math.min(pages.length, limits.length - 1)];
          const page = await service.read("team", { query: "deploy", limit, cursor });
          pages.push(page);
          cursor = page.next_cursor ?? undefined;
        } while (cursor && pages.length < 100);
        return pages;
      };
      for (const limits of [[100], [20, 50], [50, 20], [7], [visible.length % 100, 100]]) {
        const pages = await run(all, limits);
        expect(pages).toEqual(await run(visible, limits));
        expect(pages.flatMap(({ messages }) => messages.map(({ text }) => text))).toEqual(
          visible.map(({ id }) => `${id}`),
        );
      }
    });
}

test("text from another allowed conversation is withheld", async () => {
  const fixture = fixtures["slack-user"] as Fixture;
  const { allowed, denied: other } = fixture;
  const { read, search } = channelProvider("slack-user").reading;
  if (!("run" in read && "run" in search)) throw new Error("expected a readable provider");
  const stray = async () => ({
    messages: [{ id: "1", chat_id: other, sender: "U1", time: "", text: "stray" }],
    next_cursor: "more",
  });
  const runs = [read.run, search.run] as const;
  read.run = stray;
  search.run = async (_source, { chat }) =>
    chat === allowed ? stray() : { messages: [], next_cursor: null };
  const withheld = { messages: [], next_cursor: null };
  try {
    await configure("slack-user", fixture, [allowed, other]);
    expect(await service.read("team", { chat_id: allowed })).toEqual(withheld);
    expect(await service.read("team", { query: "deploy" })).toEqual(withheld);
  } finally {
    [read.run, search.run] = runs;
  }
});
