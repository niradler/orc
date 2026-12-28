import { expect, test } from "bun:test";
import { claudeToolInventory } from "../capabilities.js";

test("Claude init tools split into built-in and per-MCP-server groups", () => {
  expect(
    claudeToolInventory(
      [
        "Bash",
        "Read",
        "mcp__orc__task_list",
        "mcp__orc_kb__search",
        "mcp__claude_ai_Slack__slack_send_message",
        "mcp__ghost__ping",
      ],
      [
        { name: "orc", status: "connected" },
        { name: "orc_kb", status: "failed" },
        { name: "claude.ai Slack", status: "connected" },
      ],
    ),
  ).toEqual({
    builtin: ["Bash", "Read"],
    mcp: [
      { name: "orc", status: "connected", tools: ["task_list"] },
      { name: "orc_kb", status: "failed", tools: ["search"] },
      { name: "claude.ai Slack", status: "connected", tools: ["slack_send_message"] },
      { name: "ghost", tools: ["ping"] },
    ],
  });
});
