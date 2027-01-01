import { type InboundMessage, listen, type Transport } from "@niradler55/earshot";
import { extractFromDesktop } from "@niradler55/earshot/session";
import type { ChannelInbound } from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import { type ChannelProvider, type NativePayload, ProviderFailure, postJson } from "./base.js";
import { slack, slackSection } from "./slack.js";
import { readSlackApi, readSlackContext } from "./slack-context.js";
import { slackReading } from "./slack-read.js";

const TRANSPORTS: string[] = ["auto", "rtm", "gateway"];
const USER_SUBTYPES = new Set(["file_share", "thread_broadcast", "reply_broadcast", "me_message"]);
export const SLACK_USER_PREFIX = "ORC: ";

/** Reads the user's Slack session from the local desktop app (macOS/Windows). */
export function localSlackSession(): { token: string; cookie: string } {
  try {
    return extractFromDesktop();
  } catch (error) {
    throw new ValidationError(
      `Could not read the local Slack session: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function slackUserTriggers(config: Record<string, unknown>): string[] {
  const raw = config.triggers ?? ["@orc"];
  const list = typeof raw === "string" ? [raw] : raw;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > 20 ||
    !list.every((t) => typeof t === "string" && t.trim().length > 0 && t.length <= 100)
  )
    throw new ValidationError("config.triggers must be 1-20 nonempty keywords (max 100 chars)");
  return list.map((t) => (t as string).trim());
}

function matchesTrigger(text: string, triggers: string[]): boolean {
  const lower = text.trim().toLowerCase();
  return triggers.some((trigger) => {
    const needle = trigger.toLowerCase();
    if (!lower.startsWith(needle)) return false;
    const next = lower[needle.length];
    return next === undefined || !/[a-z0-9_]/.test(next);
  });
}

async function call(
  token: string,
  cookie: string,
  method: string,
  payload: NativePayload = {},
): Promise<Record<string, unknown>> {
  const { status, body } = await postJson(
    `https://slack.com/api/${method}`,
    { Authorization: `Bearer ${token}`, Cookie: `d=${cookie}` },
    payload,
  );
  if (status >= 400 || !body.ok)
    throw new ProviderFailure(
      typeof body.error === "string" && /^[a-z_]+$/.test(body.error)
        ? body.error
        : `http_${status}_code_0`,
      status >= 500,
    );
  return body;
}

/** Maps an earshot message to the shared inbound shape; the session user's own
 * messages stay inbound (they are the trigger) — only posted ts are loop-guarded. */
export function slackUserInbound(
  message: InboundMessage,
  connection: string,
  selfId: string,
  selfName: string,
  triggers: string[],
): ChannelInbound | null {
  if (!message.user || !message.channel || !message.ts) return null;
  if (message.subtype && !/^[a-z][a-z0-9_]{0,86}$/.test(message.subtype)) return null;
  // Slack names the subject of a notice in `user`, even when Slack authored the text.
  const system = !!message.subtype && !USER_SUBTYPES.has(message.subtype);
  const raw = message.text;
  if (!system && message.user === selfId && raw.startsWith(SLACK_USER_PREFIX)) return null;
  const mention = !system && selfId ? `<@${selfId}>` : "";
  const text = (mention ? raw.replaceAll(mention, "") : raw).replace(/\s+/g, " ").trim();
  if (!text) return null;
  const direct =
    message.channel_type === "im" ||
    message.channel_type === "mpim" ||
    message.channel.startsWith("D");
  return {
    connection,
    sender: system ? `slack:system:${message.subtype}` : message.user,
    ...(system ? { event: "system" } : {}),
    slack: { channelType: message.channel_type },
    ...(!system && message.user === selfId && selfName ? { sender_name: selfName } : {}),
    chat: message.channel,
    ...(message.thread_ts ? { thread: message.thread_ts } : {}),
    root: message.ts,
    text,
    message_id: `${message.channel}:${message.ts}`,
    kind: "message",
    is_direct: direct,
    is_mention: !system && (matchesTrigger(raw, triggers) || (!!mention && raw.includes(mention))),
  };
}

function slackSession(credentials: Record<string, string>): { token: string; cookie: string } {
  const token = credentials.token?.trim();
  const cookie = credentials.cookie?.trim().replace(/^d=/, "");
  if (!token) throw new ValidationError("Missing Slack user token (xoxc)");
  if (!cookie) throw new ValidationError("Missing Slack session cookie (d)");
  return { token, cookie };
}

export const slackUser: ChannelProvider = {
  info: {
    id: "slack-user",
    name: "Slack (user session)",
    credentials: [
      { key: "token", label: "User token (xoxc)", env: "ORC_SLACK_USER_TOKEN" },
      { key: "cookie", label: "Session cookie (d)", env: "ORC_SLACK_USER_COOKIE" },
    ],
    documentation: "https://github.com/niradler/earshot",
    capabilities: {
      markdown: true,
      links: true,
      // A user session has no app to receive button interactions; controls are
      // rendered as typeable commands instead.
      buttons: false,
      edit: false,
      threads: true,
      files: false,
      native_overrides: true,
    },
    setup: [
      "Connects as you over your own Slack session — no app or admin approval; replies post as you.",
      "Fill from the local Slack app, or paste the xoxc token and d cookie (see the info icon).",
      "Pair from your own Slack DM, add a route, then type a trigger keyword (default @orc) in any thread.",
    ],
  },
  reading: slackReading(
    "every channel, group and direct message your Slack user can open",
    (credentials) => {
      const { token, cookie } = slackSession(credentials);
      return { Authorization: `Bearer ${token}`, Cookie: `d=${cookie}` };
    },
  ),
  accountKey: "token",
  replyControls: false,
  render(message) {
    const rendered = slack.render(message);
    for (const payload of rendered.payloads) {
      payload.text = SLACK_USER_PREFIX + String(payload.text);
      const section = (payload.blocks as Array<{ text?: { text: string } }> | undefined)?.[0];
      if (section?.text) section.text.text = SLACK_USER_PREFIX + section.text.text;
    }
    return rendered;
  },
  destination: (chat, thread) => slack.destination(chat, thread),
  controls(text, format, rows) {
    const rendered = slack.render({ text: text || " ", format, links: [] }).payloads[0];
    const commands = rows
      .flat()
      .filter((button) => !button.value.startsWith("orc_action:"))
      .map((button) =>
        format === "plain"
          ? `${button.label}: ${button.value}`
          : `${button.label}: \`${button.value}\``,
      );
    const body = [SLACK_USER_PREFIX + String(rendered?.text ?? text), ...commands].join("\n");
    return { blocks: [slackSection(body, format === "plain")] };
  },
  pairing: (identity, token) => slack.pairing(identity, token),
  transport(connection, credentials) {
    const { token, cookie } = slackSession(credentials);
    const configured = connection.config.transport ?? "auto";
    if (typeof configured !== "string" || !TRANSPORTS.includes(configured))
      throw new ValidationError("config.transport must be auto, rtm or gateway");
    const transport = configured as Transport;
    const triggers = slackUserTriggers(connection.config);
    let gateway: { stop: () => void } | undefined;
    let workspaceId = "";
    let selfId = "";
    let selfName = "";
    let startedAt = 0;
    // Replies post as the user and return on the same socket; drop their echoes.
    const posted = new Set<string>();
    const sending = new Set<Promise<unknown>>();
    const remember = (ts: string) => {
      posted.add(ts);
      if (posted.size > 1000) posted.delete(posted.values().next().value as string);
    };
    return {
      readSlackContext: (message, options) =>
        readSlackContext(
          (method, payload) =>
            readSlackApi(
              { Authorization: `Bearer ${token}`, Cookie: `d=${cookie}` },
              method,
              payload,
            ),
          message,
          workspaceId,
          (entry) => entry.user === selfId && !!entry.text?.startsWith(SLACK_USER_PREFIX),
          options,
        ),
      async identity() {
        const body = await call(token, cookie, "auth.test");
        selfId = String(body.user_id ?? "");
        selfName = String(body.user ?? "");
        workspaceId = String(body.team_id ?? "");
        return { id: workspaceId, name: String(body.team ?? body.user ?? selfId) };
      },
      async send(payload) {
        const request = call(token, cookie, "chat.postMessage", payload);
        sending.add(request);
        try {
          const ts = String((await request).ts);
          remember(ts);
          return ts;
        } finally {
          sending.delete(request);
        }
      },
      async edit(id, payload) {
        await call(token, cookie, "chat.update", {
          ...payload,
          ts: id,
          blocks: payload.blocks ?? [],
        });
      },
      async react(chat, ts, name, on) {
        await call(token, cookie, on ? "reactions.add" : "reactions.remove", {
          channel: chat,
          timestamp: ts,
          name,
        });
      },
      async start(receive, failed) {
        if (!selfId) await this.identity();
        startedAt = Date.now();
        gateway = listen({
          token,
          cookie,
          transport,
          onMessage: (message) => {
            const deliver = () => {
              if (posted.has(message.ts)) return;
              const ts = Number(message.ts);
              if (ts && ts * 1000 < startedAt - 1000) return;
              const inbound = slackUserInbound(message, connection.id, selfId, selfName, triggers);
              if (inbound) receive(inbound);
            };
            if (message.user === selfId && sending.size)
              void Promise.allSettled([...sending]).then(deliver);
            else deliver();
          },
          onStatus: (status, detail) => {
            if (status === "connected") failed("");
            else if (status === "auth_failed")
              failed(
                `session_expired: Slack rejected this user session (${String(detail)}). Paste a fresh token and cookie, then save the connection.`,
              );
            else if (status === "connect_failed" || status === "reconnecting")
              failed("socket_disconnected");
          },
        });
      },
      async stop() {
        gateway?.stop();
        gateway = undefined;
      },
    };
  },
};
