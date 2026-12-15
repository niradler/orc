import { expect, test } from "bun:test";
import type { ChatMessage } from "@orc/core/chat";
import { inventory } from "../../src/lib/session-inventory";

function turn(timestamp: number, content: string): ChatMessage {
  return { timestamp, id: String(timestamp), content, role: "assistant" };
}

test("references merge into associations in last-touch order without dating unrelated links", () => {
  const pr = "https://github.com/demo/shop/pull/23";
  const data = {
    chat_thread_id: "thread",
    tasks: [],
    github_pulls: [{ url: pr }, { url: `${pr}4` }],
    github_issues: [],
    scratchpads: [{ title: "Decision log", id: "pad", updated_at: 25 }],
  };
  const result = inventory(
    [turn(10, pr), turn(20, "[Notes](https://example.com)"), turn(30, `[Review](${pr}/) ${pr}`)],
    data,
    [],
  );
  expect(result.map((i) => i.time)).toEqual([30, 25, 20, undefined]);
  expect(result[0]?.refs.map((ref) => ref.id)).toEqual(["10", "30"]);
  expect(result[0]?.associated).toBe(true);
});

test("ignore context, code samples, credentials, invalid specs and unfinished blocks", () => {
  const source = [
    "<private>https://example.com/private</private>",
    "`https://example.com/code`",
    "https://someone@example.com/private",
    "```sh",
    "curl https://example.com/command",
    "```",
    "```orc-ui",
    "invalid",
    "```",
    "```orc-ui",
    "https://example.com/streaming",
  ].join("\n");
  expect(inventory([turn(1, source)], undefined, [])).toEqual([]);
});
test("different visual bindings to one pad stay distinct, one repeated diagram keeps its history", () => {
  const view = (label: string) =>
    [
      "```orc-ui",
      JSON.stringify({
        root: "p",
        source: { padId: "abc123" },
        elements: { p: { type: "Progress", props: { label, value: { $state: "/value" } } } },
      }),
      "```",
    ].join("\n");
  const diagram = "```mermaid\nflowchart LR\nA-->B\n```";
  const items = inventory(
    [turn(1, diagram), turn(2, view("A")), turn(3, view("B")), turn(4, diagram)],
    undefined,
    ["2"],
  );
  expect(items.filter((i) => i.kind === "Visuals")).toHaveLength(3);
  expect(items[0]?.refs).toHaveLength(2);
  expect(items.find((i) => i.kind === "Pinned messages")?.text).toBe(view("A"));
});
