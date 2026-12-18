import { describe, expect, test } from "bun:test";
import { checkpointView } from "../extensions/context-checkpoint.js";

const user = (content: string) => ({ role: "user", content, timestamp: 1 });
const tool = (content: string) => ({ role: "toolResult", content, timestamp: 1 });
const saved = { ...tool("saved"), toolCallId: "c", toolName: "context_checkpoint", isError: false };
const assistant = (...content: object[]) => ({ role: "assistant", content, timestamp: 1 });
const checkpoint = (note: string) =>
  assistant(
    { type: "thinking", thinking: "old prefix" },
    { type: "toolCall", id: "c", name: "context_checkpoint", arguments: { note } },
  );

describe("checkpointView", () => {
  test("leaves history without a checkpoint unchanged", () => {
    const history = [user("task"), assistant({ type: "text", text: "hi" })];
    expect(checkpointView(history)).toBe(history);
  });

  test("a pending, failed, mismatched or blank checkpoint cannot hide history", () => {
    const start = [user("task"), tool("essential context")];
    for (const tail of [
      [checkpoint("note")],
      [checkpoint("note"), { ...saved, isError: true }],
      [checkpoint("note"), { ...saved, toolCallId: "other" }],
      [checkpoint(" "), saved],
    ]) {
      const history = [...start, ...tail];
      expect(checkpointView(history)).toBe(history);
    }
  });

  test("keeps the task, the latest note and everything after the latest checkpoint", () => {
    const history = [
      user("task"),
      assistant({ type: "toolCall", id: "a", name: "bash", arguments: {} }),
      tool("huge output"),
      checkpoint("first"),
      saved,
      assistant({ type: "toolCall", id: "b", name: "bash", arguments: {} }),
      tool("more output"),
      user("next request"),
      checkpoint("second"),
      saved,
      assistant({ type: "text", text: "next" }),
    ];
    const view = checkpointView(history);
    expect(view.map((m) => m.role)).toEqual([
      "user",
      "user",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(view[0]).toBe(history[0]);
    expect(String(view[1]?.content)).toContain("second");
    expect(String(view[1]?.content)).not.toContain("first");
    expect((view[3]?.content as { type: string }[] | undefined)?.map((b) => b.type)).toEqual([
      "toolCall",
    ]);
    expect(view[2]).toBe(history[7]);
    expect(view[5]).toBe(history[10]);
  });
});
