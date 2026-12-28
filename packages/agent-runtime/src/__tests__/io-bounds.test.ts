import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import { agentEventSize, boundAgentEvent } from "../io.js";
import type { AgentEvent } from "../types.js";

test("an event that fits the turn budget passes through untouched", () => {
  const event: AgentEvent = {
    type: "tool_result",
    data: { toolUseId: "a", content: "x".repeat(1000), isError: false },
  };
  expect(boundAgentEvent(event, 0, 1000)).toBe(event);
  expect(agentEventSize(event)).toBe(1000);
});

test("the event that crosses the budget is trimmed, prose never is", () => {
  const result = boundAgentEvent(
    { type: "tool_result", data: { toolUseId: "a", content: "x".repeat(10_000), isError: true } },
    0,
    9_999,
  );
  if (result.type !== "tool_result") throw new Error("Expected a tool result");
  expect(result.data.isError).toBe(true);
  expect(result.data.content).toStartWith("x".repeat(4096));
  expect(result.data.content).toContain(
    "[trimmed 5904 characters: turn passed agent_output.max_turn_bytes]",
  );
  const input = boundAgentEvent(
    { type: "tool_use", data: { id: "b", name: "Write", input: "y".repeat(10_000) } },
    9_000,
    9_999,
  );
  if (input.type !== "tool_use") throw new Error("Expected a tool call");
  expect(input.data.input.length).toBeLessThan(5000);
  expect(boundAgentEvent(result, 50_000, 9_999)).toEqual(result);
  const text: AgentEvent = { type: "text", data: "z".repeat(10_000) };
  expect(boundAgentEvent(text, 9_000, 9_999)).toBe(text);
});

test("a trimmed result does not keep the full payload alive", () => {
  Bun.gc(true);
  const before = heapStats().extraMemorySize;
  const kept: AgentEvent[] = [];
  for (let i = 0; i < 10; i++)
    kept.push(
      boundAgentEvent(
        {
          type: "tool_result",
          data: {
            toolUseId: `${i}`,
            content: `${i}${"x".repeat(8 * 1024 * 1024)}`,
            isError: false,
          },
        },
        0,
        1024,
      ),
    );
  Bun.gc(true);
  expect(kept).toHaveLength(10);
  expect(heapStats().extraMemorySize - before).toBeLessThan(40 * 1024 * 1024);
});
