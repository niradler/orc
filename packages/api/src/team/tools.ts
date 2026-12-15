import type { SessionOpts } from "@orcai/agent-runtime";
import { metaToolDefinitions, runMetaTool } from "@orcai/mcp/meta-tools";
import { executeTool, toolDefinitions } from "@orcai/mcp/tools";

// Keep owner credentials and the local MCP transport out of remote sessions.
// Trusted access is deliberately installation-wide, with no onward delegation.
export function trustedTools(
  signal: AbortSignal,
  check: () => Promise<void>,
  record: (name: string, ok: boolean) => void,
): SessionOpts["isolatedTools"] {
  const allowed = new Set(["project_list", "task_list", "task_get"]);
  const tools = toolDefinitions.filter((t) => allowed.has(t.name));
  return metaToolDefinitions.map((meta) => ({
    name: meta.name,
    description: meta.description,
    inputSchema: meta.inputSchema.shape,
    handler: async (args) => {
      await check();
      signal.throwIfAborted();
      const result = await runMetaTool(tools, meta.name, args, async (name, raw) => {
        const tool = tools.find((t) => t.name === name);
        if (!tool) return { isError: true, content: [{ type: "text", text: "Tool unavailable" }] };
        try {
          const input = tool.inputSchema.parse(raw ?? {});
          await check();
          signal.throwIfAborted();
          const text = await executeTool(tool.name, input, {
            signal,
            denied: (name) => !allowed.has(name),
          });
          await check();
          signal.throwIfAborted();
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
