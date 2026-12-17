import { expect, test } from "bun:test";
import { claudeToolInventory, codexToolInventory } from "../capabilities.js";

test("Claude init tools split into built-in and per-MCP-server groups", () => {
  expect(
    claudeToolInventory(
      ["Bash", "Read", "mcp__orc__task_list", "mcp__orc_kb__search", "mcp__ghost__ping"],
      [
        { name: "orc", status: "connected" },
        { name: "orc_kb", status: "failed" },
      ],
    ),
  ).toEqual({
    builtin: ["Bash", "Read"],
    mcp: [
      { name: "orc", status: "connected", tools: ["task_list"] },
      { name: "orc_kb", status: "failed", tools: ["search"] },
      { name: "ghost", tools: ["ping"] },
    ],
  });
});

test("Codex MCP status list maps to server groups and ignores malformed entries", () => {
  expect(
    codexToolInventory([
      { name: "orc", runtimeStatus: "connected", tools: { task_list: {}, memory_search: {} } },
      { name: "off", runtimeStatus: null, tools: {} },
      { runtimeStatus: "connected" },
      "bad",
    ]),
  ).toEqual({
    mcp: [
      { name: "orc", status: "connected", tools: ["task_list", "memory_search"] },
      { name: "off", tools: [] },
    ],
  });
  expect(codexToolInventory(undefined)).toEqual({ mcp: [] });
});
