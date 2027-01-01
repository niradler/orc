import type { ChannelConversation, ChannelReading } from "./base.js";

const username = /^@[a-z][a-z0-9_]{3,31}$/i;
const unavailable =
  "Telegram does not let a bot read or search older messages. It only delivers new ones as they arrive.";

export function telegramConversationFromLink(link: string): ChannelConversation | null {
  const url = URL.parse(link);
  if (url?.protocol !== "https:" || !["t.me", "telegram.me"].includes(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const isPrivate = parts[0] === "c";
  const [chat = "", ...path] = isPrivate ? parts.slice(1) : parts;
  const chat_id = isPrivate ? `-100${chat}` : `@${chat.toLowerCase()}`;
  if (!(isPrivate ? /^-100\d{1,15}$/ : username).test(chat_id)) return null;
  if (path.length > 2 || !path.every((id) => /^\d{1,15}$/.test(id))) return null;
  const from_id = path.at(-1);
  return {
    chat_id,
    ...(path.length === 2 ? { thread_id: path[0] } : {}),
    ...(from_id ? { from_id } : {}),
  };
}

export const telegramReading: ChannelReading = {
  chat: {
    label: "Chat IDs (comma separated)",
    placeholder: "-1001234567890, @channelname",
    help: "A chat ID is a number, negative for groups and channels. A public group or channel can also use its @username.",
    everything: "nothing, because Telegram does not let a bot read older messages",
  },
  normalizeChat(chat) {
    const id = chat.trim();
    return /^-?[1-9]\d{0,18}$/.test(id) || username.test(id) ? id.toLowerCase() : null;
  },
  fromLink: telegramConversationFromLink,
  read: { unavailable },
  search: { unavailable },
};
