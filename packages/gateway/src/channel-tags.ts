import { SLACK_USER_TAG, slackPersonTag } from "@orcai/channels/providers/slack";
import type { ChannelInbound } from "@orcai/core/channels";

const ASK_TTL = 24 * 60 * 60_000;
const ASK_MAX = 200;
const USER_ID = /^[UW][A-Z0-9]+$/;

interface Asker {
  id: string;
  orc: boolean;
}
interface Ask {
  chat: string;
  thread: string | undefined;
  to: string;
  asker: Asker | undefined;
  at: number;
}

/** Who a Slack channel answer goes to, including who is waiting while another ORC is asked. */
export class SlackTags {
  private asks: Ask[] = [];
  constructor(private readonly now = Date.now) {}

  /** `answered` is set when the message is another ORC's answer to a question asked here. */
  asker(message: ChannelInbound): { asker?: Asker | undefined; answered: boolean } {
    if (message.is_direct || !USER_ID.test(message.sender)) return { answered: false };
    if (!message.from_orc)
      return message.is_mention || message.is_followup
        ? { asker: { id: message.sender, orc: false }, answered: false }
        : { answered: false };
    const cutoff = this.now() - ASK_TTL;
    this.asks = this.asks.filter((ask) => ask.at > cutoff);
    const chat = JSON.stringify([message.connection, message.chat]);
    const index = this.asks.findIndex(
      (ask) =>
        ask.chat === chat &&
        ask.to === message.sender &&
        (ask.thread === undefined || ask.thread === message.thread),
    );
    const [ask] = index < 0 ? [] : this.asks.splice(index, 1);
    return ask
      ? { asker: ask.asker, answered: true }
      : { asker: { id: message.sender, orc: true }, answered: false };
  }

  /** Adds the asker's tag unless the reply opens by calling someone. */
  tag(text: string, asker: Asker | undefined): string {
    if (!asker || /^\s*<@[UW][A-Z0-9]+>/.test(text)) return text;
    if (asker.orc && text.includes(`<@${asker.id}>`)) return text;
    const tag = asker.orc ? `<@${asker.id}>` : slackPersonTag(asker.id);
    return `${tag}${text.includes("\n") ? "\n\n" : " "}${text}`;
  }

  /** Remembers who waits for an answer from each user the reply calls. */
  asked(message: ChannelInbound, text: string, asker: Asker | undefined): void {
    if (message.is_direct) return;
    const chat = JSON.stringify([message.connection, message.chat]);
    for (const to of new Set(Array.from(text.matchAll(SLACK_USER_TAG), (match) => match[1])))
      if (to && !(asker?.orc && asker.id === to))
        this.asks.push({ chat, thread: message.thread, to, asker, at: this.now() });
    this.asks = this.asks.slice(-ASK_MAX);
  }
}
