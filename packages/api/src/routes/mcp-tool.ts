import { createRoute, z } from "@hono/zod-openapi";
import { ValidationError } from "@orcai/core/errors";
import { getSqlite } from "@orcai/db/client";
import { ScratchpadStore } from "@orcai/db/scratchpads";
import { retiredToolMessage } from "@orcai/mcp/retired-tools";
import { executeTool, toolDefinitions } from "@orcai/mcp/tools";
import { clientOrigin } from "../lib/client-origin.js";
import { createRouter } from "../lib/router.js";
import { scratchpadContentUrls } from "../scratchpad-content.js";
import { skillDownloads } from "../skill-downloads.js";
import { reassignSessions } from "./projects.js";

const app = createRouter();

const mcpToolRoute = createRoute({
  method: "post",
  path: "/mcp/tool",
  tags: ["MCP"],
  summary: "Execute an MCP tool by name - used by hook scripts",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              name: z.string().min(1),
              args: z.record(z.string(), z.unknown()).optional().default({}),
            })
            .openapi("McpToolCall"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Tool result",
      content: {
        "application/json": {
          schema: z.object({ result: z.string() }).openapi("McpToolResult"),
        },
      },
    },
  },
});

app.openapi(mcpToolRoute, async (c) => {
  const { name, args } = c.req.valid("json");

  const toolDef = toolDefinitions.find((t) => t.name === name);
  if (!toolDef) throw new ValidationError(retiredToolMessage(name) ?? `Unknown MCP tool: ${name}`);

  const parsed = toolDef.inputSchema.safeParse(args ?? {});
  if (!parsed.success) throw new ValidationError(`Invalid args: ${parsed.error.message}`);

  const sessionSchema = z.string().trim().min(1).max(200).optional();
  const agentSessionId =
    sessionSchema.parse(c.req.query("session")) ??
    sessionSchema.parse(c.req.header("X-ORC-Session") || undefined);

  const result = await executeTool(name as Parameters<typeof executeTool>[0], parsed.data, {
    publicApiBaseUrl: clientOrigin(c.req.raw),
    projectsChanged: reassignSessions,
    ...(agentSessionId ? { agentSessionId } : {}),
    skillDownload: (skill, ref, projectId) =>
      skillDownloads.mint(skill, ref, projectId, clientOrigin(c.req.raw)),
    padContentUrl: (id, mode, author, ifRevision) =>
      scratchpadContentUrls.mint(
        new ScratchpadStore(getSqlite()).at(id, ifRevision),
        mode,
        clientOrigin(c.req.raw),
        author,
      ),
  });
  return c.json({ result });
});

export { app as mcpToolRouter };
