import type { ChannelInbound } from "@orc/core/channels";
import type { NativePayload } from "./base.js";

type SlackRead = (method: string, payload: NativePayload) => Promise<NativePayload>;
type SlackHistoryMessage = {
  ts?: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
};
const historyLimit = 15;
const timestamp = /^\d{1,12}\.\d{1,6}$/;

function truncateMessage(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

export async function readSlackContext(
  read: SlackRead,
  message: ChannelInbound,
  workspace: string,
  isOwnReply: (entry: SlackHistoryMessage) => boolean,
  after?: string,
) {
  const { chat, thread, root } = message;
  const scope = { channel: chat };
  const history = async () => {
    if (!thread || !root || thread === root || !timestamp.test(thread) || !timestamp.test(root))
      return undefined;
    const oldest = after?.startsWith(`${chat}:`) ? after.slice(chat.length + 1) : "";
    if (oldest === root) return undefined;
    const delta = !!oldest && timestamp.test(oldest);
    const unavailable = delta
      ? "Slack may have replies since the previous message that ORC could not read."
      : "Slack thread history was unavailable. The original message or earlier replies may be missing.";
    try {
      const result = await read("conversations.replies", {
        ...scope,
        ts: thread,
        latest: root,
        ...(delta ? { oldest } : {}),
        limit: historyLimit,
      });
      const entries = Array.isArray(result.messages)
        ? (result.messages as SlackHistoryMessage[])
        : [];
      const lines = entries
        .filter((entry) => {
          if (!entry || typeof entry.ts !== "string" || typeof entry.text !== "string")
            return false;
          const ts = Number(entry.ts);
          return (
            timestamp.test(entry.ts) &&
            ts >= Number(thread) &&
            ts < Number(root) &&
            (!entry.thread_ts || entry.thread_ts === thread) &&
            (!delta || ts > Number(oldest)) &&
            !isOwnReply(entry)
          );
        })
        .slice(0, historyLimit)
        .map((entry) => {
          const who = entry.user ?? entry.bot_id ?? "unknown author";
          const parent = entry.ts === thread;
          return `${parent ? "Parent" : "Reply"} (${who}, ${entry.ts}): ${truncateMessage(entry.text ?? "", parent ? 1600 : 400)}`;
        });
      if (!delta && !lines.some((line) => line.startsWith("Parent ("))) lines.unshift(unavailable);
      if (result.has_more || (result.response_metadata as { next_cursor?: string })?.next_cursor)
        lines.push("More Slack replies exist outside this excerpt.");
      return lines.join("\n") || undefined;
    } catch {
      if (delta) return unavailable;
      const result = await read("conversations.history", {
        ...scope,
        oldest: thread,
        latest: thread,
        inclusive: true,
        limit: 1,
      }).catch(() => undefined);
      const parent = Array.isArray(result?.messages) ? result.messages[0] : undefined;
      return parent?.ts === thread && typeof parent.text === "string"
        ? `Parent (${parent.user ?? "unknown author"}, ${thread}): ${truncateMessage(parent.text, 1600)}\nEarlier Slack replies could not be read.`
        : unavailable;
    }
  };

  const details = async () => {
    const result = !after
      ? await read("conversations.info", scope).catch(() => undefined)
      : undefined;
    const info = result?.channel as
      | {
          name?: string;
          is_private?: boolean;
          is_im?: boolean;
          is_mpim?: boolean;
          is_ext_shared?: boolean;
        }
      | undefined;
    const kind = message.slack?.channelType;
    const audience =
      info?.is_mpim || kind === "mpim"
        ? "group DM participants"
        : info?.is_im || kind === "im" || chat.startsWith("D")
          ? "DM participants"
          : info?.is_ext_shared
            ? "channel members, including external organizations"
            : info?.is_private || kind === "group"
              ? "private channel members"
              : info?.is_private === false || kind === "channel"
                ? "people with access to the public Slack channel"
                : "unknown Slack conversation visibility";
    const name = info?.name ?? message.slack?.name;
    const team = message.slack?.workspace || workspace;
    const destination = `${thread ? "Slack thread" : "Slack conversation"} in ${name ? `#${name.slice(0, 100)} (${chat})` : chat}. Audience: ${audience}.`;
    const link = team
      ? `https://app.slack.com/client/${encodeURIComponent(team)}/${encodeURIComponent(chat)}${thread && timestamp.test(thread) ? `/thread/${encodeURIComponent(chat)}-${thread}` : ""}`
      : "";
    return [destination, team && `Workspace: ${team}.`, link].filter(Boolean).join(" ");
  };
  const [destination, excerpt] = await Promise.all([details(), history()]);
  return { destination, ...(excerpt ? { history: excerpt } : {}) };
}
