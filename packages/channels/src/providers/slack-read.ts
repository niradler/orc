import type { ChannelHistory } from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import {
  type ChannelConversation,
  type ChannelReading,
  ProviderFailure,
  type ReadingSource,
} from "./base.js";
import { readSlackApi, type SlackRead, truncateMessage } from "./slack-context.js";

type SlackMessage = {
  ts?: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  username?: string;
  bot_id?: string;
  bot_profile?: { name?: string };
  reply_count?: number;
  files?: { name?: string; title?: string }[];
  attachments?: { text?: string; fallback?: string }[];
  channel?: { id?: string; name?: string };
  permalink?: string;
};
const MESSAGE_LIMIT = 8000;
const NAME_LOOKUPS = 20;
const LAST_SEARCH_PAGE = 100;
const SEARCH_PAGE_SIZE = 100;
const conversation = /^[CDG][A-Z0-9]{2,}$/;
const timestamp = /^\d{1,12}\.\d{6}$/;
const ownScope = /(^|[^\p{L}\p{N}_])in\s*:/iu;

export function slackConversationFromLink(link: string): ChannelConversation | null {
  const url = URL.parse(link);
  if (url?.protocol !== "https:" || !url.hostname.endsWith(".slack.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "client") {
    const [, , chat, view, target] = parts;
    if (!chat || !conversation.test(chat)) return null;
    const thread = view === "thread" ? target?.split("-")[1] : undefined;
    return { chat_id: chat, ...(thread && timestamp.test(thread) ? { thread_id: thread } : {}) };
  }
  const [root, chat, message] = parts;
  if (root !== "archives" || !chat || !conversation.test(chat)) return null;
  if (!message) return { chat_id: chat };
  const sent = message.match(/^p(\d{10})(\d{6})$/);
  if (!sent) return null;
  const ts = `${sent[1]}.${sent[2]}`;
  const thread = url.searchParams.get("thread_ts");
  if (!thread || !timestamp.test(thread) || thread === ts) return { chat_id: chat, thread_id: ts };
  return { chat_id: chat, thread_id: thread, from_id: ts };
}

function messageText(entry: SlackMessage): string {
  const text =
    entry.text ||
    (entry.attachments ?? [])
      .map((attachment) => attachment.text || attachment.fallback || "")
      .filter(Boolean)
      .join("\n");
  return truncateMessage(text, MESSAGE_LIMIT);
}

function historyMessage(
  entry: SlackMessage & { ts: string },
  chat: string,
  names: Map<string, string>,
): ChannelHistory["messages"][number] {
  const sender = entry.user ?? entry.bot_id ?? "unknown";
  const name = names.get(sender) ?? entry.username ?? entry.bot_profile?.name;
  const thread =
    entry.thread_ts ??
    (entry.permalink ? slackConversationFromLink(entry.permalink)?.thread_id : undefined);
  const files = (entry.files ?? []).flatMap((file) => file.name ?? file.title ?? []);
  return {
    id: entry.ts,
    chat_id: chat,
    ...(entry.channel?.name ? { chat_name: entry.channel.name } : {}),
    ...(thread ? { thread_id: thread } : {}),
    sender,
    ...(name ? { sender_name: name } : {}),
    time: new Date(Number(entry.ts) * 1000).toISOString(),
    text: messageText(entry),
    ...(files.length ? { files } : {}),
    ...(entry.reply_count ? { reply_count: entry.reply_count } : {}),
    ...(entry.permalink ? { link: entry.permalink } : {}),
  };
}

const sentMessages = (value: unknown) =>
  (Array.isArray(value) ? (value as SlackMessage[]) : []).filter(
    (entry): entry is SlackMessage & { ts: string } => timestamp.test(entry?.ts ?? ""),
  );

async function loadNames(
  read: SlackRead,
  entries: SlackMessage[],
  names: Map<string, string>,
): Promise<void> {
  const unknown = [...new Set(entries.flatMap((entry) => entry.user ?? []))].filter(
    (id) => !names.has(id),
  );
  await Promise.all(
    unknown.slice(0, NAME_LOOKUPS).map(async (id) => {
      const result = await read("users.info", { user: id }).catch(() => undefined);
      const user = result?.user as
        | { name?: string; real_name?: string; profile?: { display_name?: string } }
        | undefined;
      const name = user?.profile?.display_name || user?.real_name || user?.name;
      if (name) names.set(id, name);
    }),
  );
}

async function searchScope(read: SlackRead, chat: string): Promise<string> {
  const result = await read("conversations.info", { channel: chat });
  const info = result.channel as { name?: string; is_im?: boolean; user?: string } | undefined;
  if (info?.is_im && info.user) return `in:<@${info.user}>`;
  if (!info?.name) throw new ProviderFailure("channel_not_found");
  return `in:${info.name}`;
}

async function searchPage(read: SlackRead, query: string, page: number, count: number) {
  const result = await read("search.messages", {
    query,
    count,
    page,
    sort: "timestamp",
    sort_dir: "desc",
  });
  const found = result.messages as { matches?: unknown; paging?: { pages?: number } } | undefined;
  return { entries: sentMessages(found?.matches), pages: found?.paging?.pages ?? page };
}

/** Slack scopes a search by name, which another conversation can share. Only `chat` may shape the result. */
async function searchConversation(
  read: SlackRead,
  chat: string,
  query: string,
  limit: number,
  before = Number.POSITIVE_INFINITY,
) {
  const scoped = `${await searchScope(read, chat)} ${query}`;
  const load = (page: number) => searchPage(read, scoped, page, SEARCH_PAGE_SIZE);
  const isPast = ({ entries }: Awaited<ReturnType<typeof load>>) =>
    !entries.length || Number(entries.at(-1)?.ts) < before;
  let page = 1;
  let current = await load(page);
  if (!isPast(current)) {
    let last = Math.min(current.pages, LAST_SEARCH_PAGE);
    while (page + 1 < last) {
      const middle = Math.floor((page + last) / 2);
      if (isPast(await load(middle))) last = middle;
      else page = middle;
    }
    if (last > page) current = await load(++page);
  }
  const found = new Map<string, (typeof current.entries)[number]>();
  while (true) {
    for (const entry of current.entries)
      if (entry.channel?.id === chat && Number(entry.ts) < before) found.set(entry.ts, entry);
    if (found.size > limit || page >= current.pages || !current.entries.length) break;
    if (page >= LAST_SEARCH_PAGE) throw new ProviderFailure("reading_unfinished");
    current = await load(++page);
  }
  const entries = [...found.values()].slice(0, limit);
  return { entries, next_cursor: found.size > limit ? (entries.at(-1)?.ts ?? null) : null };
}

export function slackReading(
  everything: string,
  headers: (credentials: Record<string, string>) => Record<string, string>,
  searchUnavailable?: string,
): ChannelReading {
  const reader =
    ({ credentials, timeout }: ReadingSource): SlackRead =>
    async (method, payload) =>
      readSlackApi(headers(credentials), method, payload, timeout());
  return {
    chat: {
      label: "Conversation IDs (comma separated)",
      placeholder: "C0123456789, D0123456789",
      help: "A conversation ID is the part of a Slack link that starts with C, D or G. A name such as #ops does not work.",
      everything,
    },
    normalizeChat: (chat) => (conversation.test(chat) ? chat : null),
    fromLink: slackConversationFromLink,
    read: {
      help: "Pass a Slack link, or a conversation ID with an optional thread timestamp. A channel is newest first and a thread is oldest first. A link to a reply returns the first message of the thread, then starts at that reply.",
      async run(source, { chat_id, thread_id, from_id, limit, cursor }) {
        if (thread_id && !timestamp.test(thread_id))
          throw new ValidationError("Use a Slack message timestamp such as 1732000000.000100");
        const read = reader(source);
        const result = await read(thread_id ? "conversations.replies" : "conversations.history", {
          channel: chat_id,
          ...(thread_id ? { ts: thread_id } : {}),
          ...(from_id ? { oldest: from_id, inclusive: true } : {}),
          limit,
          ...(cursor ? { cursor } : {}),
        });
        const entries = sentMessages(result.messages);
        const names = new Map<string, string>();
        await loadNames(read, entries, names);
        const next = (result.response_metadata as { next_cursor?: string } | undefined)
          ?.next_cursor;
        return {
          messages: entries.map((entry) => historyMessage(entry, chat_id, names)),
          next_cursor: next || null,
        };
      },
    },
    search: searchUnavailable
      ? { unavailable: searchUnavailable }
      : {
          help: "Slack search words and modifiers such as from:@name, before:2026-01-31 and has:link, newest first. Use in: only when agents may read everything.",
          async run(source, { query, chat, limit, cursor }) {
            if (chat && ownScope.test(query))
              throw new ValidationError(
                "Leave out in: because this search already covers only the conversations agents may read",
              );
            const position = cursor?.match(chat ? timestamp : /^(\d{1,3}):(\d{1,3})$/);
            const [page, size] = position && !chat ? position.slice(1).map(Number) : [1, limit];
            if ((cursor && !position) || !page || page > LAST_SEARCH_PAGE || !size || size > 100)
              throw new ValidationError("Use the next_cursor from the previous search page");
            const read = reader(source);
            const search = async () => {
              if (chat)
                return searchConversation(
                  read,
                  chat,
                  query,
                  limit,
                  cursor ? Number(cursor) : undefined,
                );
              const { entries, pages } = await searchPage(read, query, page, size);
              const more = page < Math.min(pages, LAST_SEARCH_PAGE);
              return {
                entries: entries.filter((entry) => entry.channel?.id),
                next_cursor: more ? `${page + 1}:${size}` : null,
              };
            };
            const { entries, next_cursor } = await search();
            const names = new Map<string, string>();
            await loadNames(read, entries, names);
            return {
              messages: entries.map((entry) =>
                historyMessage(entry, entry.channel?.id ?? "", names),
              ),
              next_cursor,
            };
          },
        },
  };
}
