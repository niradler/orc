import type { ChannelInbound } from "@orcai/core/channels";
import {
  type NativePayload,
  ProviderFailure,
  retryAfterSeconds,
  type SlackContext,
  type SlackContextOptions,
  safeProviderCode,
} from "./base.js";

export type SlackRead = (method: string, payload: NativePayload) => Promise<NativePayload>;
type SlackHistoryMessage = {
  ts?: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
};
const historyLimit = 12;
const timestamp = /^\d{1,12}\.\d{1,6}$/;

export async function readSlackApi(
  headers: Record<string, string>,
  method: string,
  payload: NativePayload,
  timeoutMs = 3500,
): Promise<NativePayload> {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [key, value] of Object.entries(payload)) url.searchParams.set(key, String(value));
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, { method: "GET", headers, signal, redirect: "error" }).catch(
    () => {
      throw new ProviderFailure("network_or_timeout");
    },
  );
  const limited = () =>
    new ProviderFailure("rate_limited", false, undefined, {
      retryAfter: retryAfterSeconds(response.headers),
    });
  if (response.status === 429) throw limited();
  const body = (await response.json().catch(() => {
    throw new ProviderFailure(signal.aborted ? "network_or_timeout" : "invalid_response");
  })) as NativePayload;
  if (body?.error === "ratelimited") throw limited();
  if (!response.ok || !body?.ok) {
    const code = safeProviderCode(String(body?.error ?? ""));
    const needed = String(body?.needed ?? "");
    throw new ProviderFailure(
      code === "provider_failure" ? "read_failed" : code,
      false,
      undefined,
      /^[a-z:._, -]{1,200}$/.test(needed) ? { scope: needed } : {},
    );
  }
  return body;
}

function formatMessage(entry: SlackHistoryMessage, parent: boolean): string {
  const who = String(entry.user ?? entry.bot_id ?? "unknown author").slice(0, 60);
  return `${parent ? "Parent" : "Reply"} (${who}, ${entry.ts}): ${truncateMessage(entry.text ?? "", parent ? 1600 : 400)}`;
}

export function truncateMessage(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

export async function readSlackContext(
  read: SlackRead,
  message: ChannelInbound,
  workspace: string,
  isOwnReply: (entry: SlackHistoryMessage) => boolean,
  options: SlackContextOptions = {},
): Promise<SlackContext> {
  const { after, bootstrap = !after, parentOnly, seen } = options;
  const { chat, thread, root } = message;
  const authorized = (entry: SlackHistoryMessage) =>
    !options.authors ||
    (!!entry.user && options.authors.includes(entry.user) && !isOwnReply(entry));
  const scope = { channel: chat };
  const history = async (): Promise<SlackContext> => {
    if (!thread || !root || !timestamp.test(thread) || !timestamp.test(root)) return {};
    if (thread === root) return { through: message.message_id };
    const oldest = after?.startsWith(`${chat}:`) ? after.slice(chat.length + 1) : "";
    const delta = timestamp.test(oldest) && Number(oldest) <= Number(root);
    const readParent = async () => {
      const result = await read("conversations.history", {
        ...scope,
        latest: thread,
        inclusive: true,
        limit: 1,
      }).catch(() => undefined);
      const entry = Array.isArray(result?.messages) ? result.messages[0] : undefined;
      return entry?.ts === thread && typeof entry.text === "string" && authorized(entry)
        ? formatMessage(entry, true)
        : "Slack could not provide the original thread message.";
    };
    if (parentOnly) return { parent: await readParent() };
    const readReplies = async () => {
      const result = await read("conversations.replies", {
        ...scope,
        ts: thread,
        latest: root,
        ...(delta ? { oldest } : {}),
        limit: historyLimit,
      });
      if (!Array.isArray(result.messages)) throw new ProviderFailure("invalid_response");
      const matched = (result.messages as SlackHistoryMessage[]).filter((entry) => {
        if (!entry || typeof entry.ts !== "string" || typeof entry.text !== "string") return false;
        const ts = Number(entry.ts);
        return (
          timestamp.test(entry.ts) &&
          authorized(entry) &&
          ts >= Number(thread) &&
          ts < Number(root) &&
          (!entry.thread_ts || entry.thread_ts === thread) &&
          (!delta || ts > Number(oldest))
        );
      });
      const parent = matched.find((entry) => entry.ts === thread);
      const replies = matched.filter(
        (entry) => entry !== parent && !isOwnReply(entry) && !seen?.has(`${chat}:${entry.ts}`),
      );
      const excerpt = replies.slice(0, historyLimit);
      const lines = excerpt.map((entry) => formatMessage(entry, false));
      const clipped = replies.length > excerpt.length;
      const truncated =
        clipped ||
        result.has_more ||
        (result.response_metadata as { next_cursor?: string })?.next_cursor;
      if (truncated) lines.push("More Slack replies exist outside this excerpt.");
      const last = (clipped ? excerpt : matched).at(-1)?.ts;
      return {
        parent: parent && formatMessage(parent, true),
        history: lines.join("\n") || undefined,
        through: truncated ? (last ? `${chat}:${last}` : after) : message.message_id,
      };
    };
    const [result, restoredParent] = await Promise.all([
      oldest === root
        ? Promise.resolve({ through: after })
        : readReplies().catch(() => ({
            through: after,
            history: "Earlier Slack replies could not be read.",
          })),
      bootstrap && delta ? readParent() : undefined,
    ]);
    const parent =
      "parent" in result && typeof result.parent === "string" ? result.parent : undefined;
    return {
      ...result,
      parent: bootstrap ? (parent ?? restoredParent ?? (await readParent())) : undefined,
    };
  };

  const details = async () => {
    const result = bootstrap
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
  const [destination, messages] = await Promise.all([details(), history()]);
  return { destination, ...messages };
}
