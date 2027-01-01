import { expect, test } from "bun:test";
import { slackUserInbound } from "@orcai/channels/providers/slack-user";
import type { ChannelInbound } from "@orcai/core/channels";
import { SlackTags } from "../channel-tags.js";

const from = (sender: string, over: Partial<ChannelInbound> = {}): ChannelInbound => ({
  connection: "c",
  sender,
  chat: "C1",
  thread: "1",
  text: "hi",
  message_id: "m",
  kind: "message",
  is_direct: false,
  is_mention: true,
  ...over,
});
const orc = (sender: string, over: Partial<ChannelInbound> = {}) =>
  from(sender, { from_orc: true, ...over });
const wire = (text: string, self: string) =>
  slackUserInbound({ channel: "C1", user: "UNIR", ts: "1", text: `ORC: ${text}` }, "c", self, "", [
    "@orc",
  ]);

test("an answer tags the person who asked without calling the ORC that shares their user", () => {
  const tags = new SlackTags();
  const text = tags.tag("done", tags.asker(from("UDANA")).asker);
  expect(text).toBe("For <@UDANA>: done");
  expect(wire(text, "UDANA")?.is_mention).toBe(false);
  expect(wire(`${text} <@UDANA> and you?`, "UDANA")?.is_mention).toBe(true);
  expect(tags.tag("# A\nb", { id: "UDANA", orc: false })).toBe("For <@UDANA>:\n\n# A\nb");
});

test("an ORC's question is answered to it, and its answer goes to the person who asked first", () => {
  const tags = new SlackTags();
  const dana = tags.asker(from("UDANA"));
  const ask = tags.tag("<@UDANA> what is the status?", dana.asker);
  expect(ask).toBe("<@UDANA> what is the status?");
  tags.asked(from("UDANA"), ask, dana.asker);

  const theirs = new SlackTags();
  const question = theirs.asker(orc("UNIR"));
  expect(question.answered).toBe(false);
  expect(theirs.tag("green", question.asker)).toBe("<@UNIR> green");
  expect(theirs.tag("green, <@UNIR>", question.asker)).toBe("green, <@UNIR>");

  const answer = tags.asker(orc("UDANA"));
  expect(answer).toEqual({ asker: { id: "UDANA", orc: false }, answered: true });
  expect(tags.tag("it is green", answer.asker)).toBe("For <@UDANA>: it is green");
  expect(tags.asker(orc("UDANA")).answered).toBe(false);
});

test("waiting questions stay in their own chat and thread, and expire", () => {
  let now = 0;
  const tags = new SlackTags(() => now);
  tags.asked(from("UDANA"), "<@UBOB> ?", { id: "UDANA", orc: false });
  for (const over of [{ thread: "2" }, { chat: "C2" }, { connection: "d" }])
    expect(tags.asker(orc("UBOB", over)).answered).toBe(false);
  now = 25 * 60 * 60_000;
  expect(tags.asker(orc("UBOB")).answered).toBe(false);
});

test("direct messages, ambient messages and system notices are never tagged", () => {
  const tags = new SlackTags();
  for (const over of [{ is_direct: true }, { is_mention: false }])
    expect(tags.asker(from("UDANA", over)).asker).toBeUndefined();
  expect(tags.asker(from("slack:system:join")).asker).toBeUndefined();
  expect(tags.asker(from("UDANA", { is_mention: false, is_followup: true })).asker?.id).toBe(
    "UDANA",
  );
});
