import type { SessionOpts } from "@orc/agent-runtime";
import { metaToolDefinitions, runMetaTool } from "@orc/mcp/meta-tools";
import { executeTool, toolDefinitions } from "@orc/mcp/tools";

// Keep owner credentials and the local MCP transport out of remote sessions.
// Trusted access is deliberately installation-wide, with no onward delegation.
export function trustedTools(
  check: () => Promise<void>,
  record: (name: string, ok: boolean) => void,
): SessionOpts["isolatedTools"] {
  const tools = toolDefinitions.filter(
    (t) =>
      t.name !== "team_ask" &&
      !t.name.startsWith("session_") &&
      !t.name.startsWith("preview_") &&
      !t.name.startsWith("channel_") &&
      t.name !== "speak",
  );
  return metaToolDefinitions.map((meta) => ({
    name: meta.name,
    description: meta.description,
    inputSchema: meta.inputSchema.shape,
    handler: async (args) => {
      await check();
      const result = await runMetaTool(tools, meta.name, args, async (name, raw) => {
        const tool = tools.find((t) => t.name === name);
        if (!tool) return { isError: true, content: [{ type: "text", text: "Tool unavailable" }] };
        try {
          const input = tool.inputSchema.parse(raw ?? {});
          await check();
          const text = await executeTool(tool.name, input);
          await check();
          record(tool.name, true);
          return { content: [{ type: "text", text: text.slice(0, 16000) }] };
        } catch {
          record(tool.name, false);
          return {
            isError: true,
            content: [{ type: "text", text: "Tool request refused or failed." }],
          };
        }
      });
      return { content: result.content, ...(result.isError ? { isError: true } : {}) };
    },
  }));
}
