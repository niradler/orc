import { expect, test } from "bun:test";
import { appendChatActivity, type ChatMessage } from "@orcai/core/chat";
import { chatDividers } from "../../src/lib/chat-dividers";
import { groupChatMessages } from "../../src/lib/chat-message-groups";

test("grouping a native tool-only record keeps the live paragraph and activity positions", () => {
  const before = "Inspecting 🔎";
  const answer = sample();
  const tool = answer.activity.slice(0, 1);
  const { messages } = groupChatMessages([
    { id: "commentary", role: "assistant", timestamp: 90, content: before },
    { id: "read", role: "assistant", timestamp: 100, content: "", activity: tool },
    answer,
  ]);
  expect(messages[0]?.content).toBe(`${before}\n\n${answer.content}`);
  expect(messages[0]?.activity?.[0]).toMatchObject({ contentOffset: before.length });
  expect(messages[0]?.activity?.[1]).toMatchObject({ contentOffset: before.length + 2 });
  expect(tool[0]).toMatchObject({ contentOffset: 0 });
});

const compact = (when: number) => ({
  recorded_at: new Date(when).toISOString(),
  pre_tokens: 88000,
  post_tokens: 12000,
  trigger: "auto" as const,
});
function sample() {
  const before = appendChatActivity(
    [],
    { type: "tool_use", data: { id: "one", name: "read_file", input: "demo" } },
    0,
    110,
  );
  const marker = appendChatActivity(
    before,
    { type: "system_status", text: "Context compacted." },
    5,
    130,
  );
  const after = appendChatActivity(
    marker,
    { type: "tool_use", data: { id: "two", name: "search", input: "demo" } },
    5,
    140,
  );
  const activity = appendChatActivity(
    after,
    { type: "tool_result", data: { toolUseId: "one", content: "late", isError: false } },
    5,
    150,
  );
  return {
    id: "answer",
    role: "assistant",
    timestamp: 160,
    content: "firstsecond",
    turn: { startedAt: 100 },
    activity,
  } satisfies ChatMessage;
}
test("a live compaction is visible before cache usage arrives and is enriched once", () => {
  const live = sample();
  for (const usage of [[], [compact(128)]]) {
    const d = chatDividers([], usage, live);
    const parts = d.inline.get(live.id);
    expect(parts?.map((s) => [s.content, s.activity.map((a) => a.id), s.divider?.type])).toEqual([
      ["first", ["one"], undefined],
      ["second", ["two"], "compact"],
    ]);
    expect(parts?.[0]?.activity[0]).toMatchObject({ result: "late", startedAt: 110 });
    expect(parts?.[1]?.divider).toMatchObject({ pre: usage.length ? 88000 : null });
    expect(d.trailing).toHaveLength(0);
  }
});
test("imported assistant messages retain text order across compactions in one display bubble", () => {
  const messages: ChatMessage[] = [100, 200, 300].map((timestamp) => ({
    role: "assistant",
    timestamp,
    id: String(timestamp),
    content: String(timestamp),
  }));
  const d = chatDividers(messages, [compact(250), compact(150)]);
  expect(d.inline.get("300")?.map((s) => s.content)).toEqual(["100", "200", "300"]);
  expect(d.byMessage.size).toBe(0);
});
test("a boundary between turns does not break the next prompt", () => {
  const user: ChatMessage = { id: "next", timestamp: 200, role: "user", content: "next" };
  const answer = sample();
  const d = chatDividers([answer, user], [compact(130), compact(190), compact(220)]);
  expect(d.byMessage.get("next")).toHaveLength(1);
  expect(d.trailing).toHaveLength(1);
  expect(d.inline.get(answer.id)).toHaveLength(2);
});

test("a retained marker in a long turn does not steal the earlier boundary", () => {
  const m = sample();
  const sections = chatDividers([m], [compact(105), compact(130)]).inline.get(m.id);
  expect(sections?.map((s) => s.activity.map((a) => a.id))).toEqual([[], ["one"], ["two"]]);
});

test("a child after an offset-zero compaction stays before the final answer", () => {
  const marker = appendChatActivity(
    [],
    { type: "system_status", text: "Context compacted." },
    0,
    120,
  );
  const activity = appendChatActivity(
    marker,
    {
      type: "subagent",
      data: { id: "child", status: "running", startedAt: 150, activity: [] },
    },
    0,
    150,
  );
  const answer: ChatMessage = {
    id: "reply",
    role: "assistant",
    timestamp: 200,
    content: "AFTER",
    activity,
  };
  const sections = chatDividers([answer]).inline.get(answer.id);
  expect(sections?.map((s) => [s.divider?.type, s.activity.map((a) => a.id), s.content])).toEqual([
    [undefined, [], ""],
    ["compact", ["child"], "AFTER"],
  ]);
});
