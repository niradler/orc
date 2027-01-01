import type { ChannelHistory } from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import { type ChannelConversation, type ChannelReading, ProviderFailure } from "./base.js";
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

export function slackReading(
  everything: string,
  headers: (credentials: Record<string, string>) => Record<string, string>,
  searchUnavailable?: string,
): ChannelReading {
  const reader =
    (credentials: Record<string, string>): SlackRead =>
    (method, payload) =>
      readSlackApi(headers(credentials), method, payload, 15_000);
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
      async run({ credentials }, { chat_id, thread_id, from_id, limit, cursor }) {
        if (thread_id && !timestamp.test(thread_id))
          throw new ValidationError("Use a Slack message timestamp such as 1732000000.000100");
        const read = reader(credentials);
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
          async run({ credentials }, { query, chat, limit, cursor }) {
            const page = Number(cursor ?? 1);
            if (!Number.isInteger(page) || page < 1 || page > LAST_SEARCH_PAGE)
              throw new ValidationError("Use the next_cursor from the previous search page");
            if (chat && ownScope.test(query))
              throw new ValidationError(
                "Leave out in: because this search already covers only the conversations agents may read",
              );
            const read = reader(credentials);
            const result = await read("search.messages", {
              query: chat ? `${await searchScope(read, chat)} ${query}` : query,
              count: limit,
              page,
              sort: "timestamp",
              sort_dir: "desc",
            });
            const found = result.messages as
              | { matches?: unknown; paging?: { pages?: number } }
              | undefined;
            const matches = Array.isArray(found?.matches) ? (found.matches as SlackMessage[]) : [];
            const inScope = matches.filter((entry) =>
              chat ? entry.channel?.id === chat : entry.channel?.id,
            );
            const entries = sentMessages(inScope);
            const names = new Map<string, string>();
            await loadNames(read, entries, names);
            // Slack's page count can include another conversation with the same name.
            const more = chat ? inScope.length >= limit : page < (found?.paging?.pages ?? page);
            return {
              messages: entries.map((entry) =>
                historyMessage(entry, entry.channel?.id ?? "", names),
              ),
              next_cursor: more && page < LAST_SEARCH_PAGE ? String(page + 1) : null,
            };
          },
        },
  };
}
