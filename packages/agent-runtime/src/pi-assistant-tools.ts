import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { OrcHttpMcpServer } from "./orc-mcp.js";

type Text = { type: "text"; text: string };
type RemoteTool = Pick<ToolDefinition, "name" | "description"> & {
  inputSchema: ToolDefinition["parameters"];
};

export async function registerPiAssistantTools(pi: ExtensionAPI, server: OrcHttpMcpServer) {
  async function request<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    const deadline = AbortSignal.timeout(15_000);
    const response = await fetch(server.url, {
      method: "POST",
      redirect: "error",
      headers: {
        ...server.headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) throw new Error(`Assistant tool request failed (HTTP ${response.status}).`);
    const body = await response.text();
    const event = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
    const reply = JSON.parse(event ? event.slice(6) : body) as { result?: T };
    if (!reply.result) throw new Error("Assistant tool request failed.");
    return reply.result;
  }

  const { tools } = await request<{ tools: RemoteTool[] }>("tools/list", {});
  for (const tool of tools) {
    pi.registerTool({
      name: `mcp__orc__${tool.name}`,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(_id, args, signal) {
        const result = await request<{ content: Text[]; isError?: boolean }>(
          "tools/call",
          { name: tool.name, arguments: args },
          signal,
        );
        const content = result.content.filter((item) => item.type === "text");
        if (result.isError) throw new Error(content[0]?.text ?? "Assistant tool call failed.");
        return { content, details: undefined };
      },
    });
  }
}
