import {
  CHANNEL_ANY,
  type ChannelConnection,
  type ChannelHistory,
  ChannelReadChatsSchema,
} from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import type { ChannelPage, ChannelReading } from "./providers/base.js";

const SEARCHES_PER_PAGE = 10;
const SEARCH_TIME_MS = 20_000;

type Position = { chat: string; cursor?: string | undefined };

const encode = ({ chat, cursor }: Position) =>
  Buffer.from(JSON.stringify([chat, cursor ?? null])).toString("base64url");

function decode(cursor: string, chats: string[]): Position {
  try {
    const [chat, next] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (chats.includes(chat) && (next === null || typeof next === "string"))
      return { chat, cursor: next ?? undefined };
  } catch {}
  throw new ValidationError("That page has expired. Start the search again without a cursor.");
}

/** Searches one allowed conversation at a time, so nothing returned reflects the others. */
export async function searchChosen(
  chats: string[],
  { limit, cursor }: ChannelPage,
  search: (chat: string, page: ChannelPage) => Promise<ChannelHistory>,
): Promise<ChannelHistory> {
  const start = cursor ? decode(cursor, chats) : undefined;
  const first = start ? chats.indexOf(start.chat) : 0;
  const deadline = Date.now() + SEARCH_TIME_MS;
  const messages: ChannelHistory["messages"] = [];
  for (const [searched, chat] of chats.slice(first).entries()) {
    const stop = { messages, next_cursor: encode({ chat }) };
    if (
      searched &&
      (messages.length >= limit || searched >= SEARCHES_PER_PAGE || Date.now() > deadline)
    )
      return stop;
    const page = await search(chat, { limit, cursor: searched ? undefined : start?.cursor });
    if (searched && messages.length + page.messages.length > limit) return stop;
    messages.push(...page.messages);
    if (page.next_cursor)
      return { messages, next_cursor: encode({ chat, cursor: page.next_cursor }) };
  }
  return { messages, next_cursor: null };
}

/** Returns canonical IDs. Saved ones that no longer match stay saved, but they never grant access. */
export function checkReadChats(
  reading: ChannelReading,
  connection: ChannelConnection,
  previous?: ChannelConnection,
): string[] {
  const saved = ChannelReadChatsSchema.safeParse(previous?.config.read_chats ?? []).data ?? [];
  const chats = ChannelReadChatsSchema.parse(connection.config.read_chats ?? []).map((chat) => {
    const id = chat === CHANNEL_ANY ? chat : reading.normalizeChat(chat, connection);
    if (id) return id;
    if (previous && saved.includes(chat) && !reading.normalizeChat(chat, previous)) return chat;
    throw new ValidationError(`Agent reading cannot use "${chat}". ${reading.chat.help}`);
  });
  return [...new Set(chats)];
}
