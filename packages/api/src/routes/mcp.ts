import { createMcpHandler } from "@modelcontextprotocol/server";
import { verifiedManager } from "@orcai/agent-runtime";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { ValidationError } from "@orcai/core/errors";
import { getSqlite } from "@orcai/db/client";
import { ScratchpadStore } from "@orcai/db/scratchpads";
import { type McpMode, parseMcpMode } from "@orcai/mcp/meta-tools";
import {
  createMcpServer,
  McpToolSelectionSchema,
  parseMcpProjects,
  resolveMcpProjects,
} from "@orcai/mcp/server";
import { Hono } from "hono";
import { z } from "zod";
import { clientOrigin } from "../lib/client-origin.js";
import { bearerAuth } from "../middleware/auth.js";
import { scratchpadContentUrls } from "../scratchpad-content.js";
import { ensureCoordinatorSession } from "../sessions/coordinator.js";
import { chatControl } from "../sessions/turns.js";
import { skillDownloads } from "../skill-downloads.js";
import { teamTool } from "../team/send.js";
import { reassignSessions } from "./projects.js";

const RESTRICTED_TOOLS =
  /^(context|search|project_list|skill_read|audit_list|tool_(search|describe|invoke)|memory_(list|read|create|update|delete)|kb_(list|read|search|write|document)|task_(list|get|search)|session_(list|read|status|search|send)|pad_(list|get|create|update))$/;

function isRestrictedUse(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "session_send":
      return args.mode !== "notify";
    case "kb_document":
      return args.action === "delete" || args.action === "move";
    case "kb_write":
      return args.url !== undefined;
    case "kb_search":
      return args.token_budget !== undefined;
    case "kb_list":
      return ["kb_id", "folder", "label"].some((key) => args[key] !== undefined);
    case "memory_update":
      return args.revert !== undefined;
    case "memory_read":
    case "skill_read":
      return !!args.history;
    default:
      return false;
  }
}

const app = new Hono();

// Defense-in-depth: the MCP HTTP endpoint exposes the full MCP tool surface
// (job execution, skill/file writes, knowledge indexing). Resolve the secret
// per-request (loadConfig is cached) so the guard reflects live config rather
// than whatever was set when this module was first imported.
app.use("/mcp", (c, next) => bearerAuth(loadConfig().api.secret)(c, next));

app.all("/mcp", async (c) => {
  let mode: McpMode;
  let restricted = false;
  try {
    const requested = c.req.query("mode") ?? loadConfig().mcp.default_mode;
    restricted = requested === "restricted";
    mode = restricted ? "meta" : parseMcpMode(requested);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid mode" }, 400);
  }
  const selection = McpToolSelectionSchema.safeParse({
    include: c.req.queries("include"),
    exclude: c.req.queries("exclude"),
  });
  if (!selection.success)
    return c.json(
      {
        error: `Pass include and exclude at most once each as comma-separated lists of known MCP tool names. ${selection.error.issues.map((issue) => issue.message).join(" ")}`,
      },
      400,
    );
  const origin = clientOrigin(c.req.raw);
  if ((c.req.queries("project")?.length ?? 0) > 1 || (c.req.queries("projects")?.length ?? 0) > 1)
    throw new ValidationError("Pass project/projects only once");
  const projects = parseMcpProjects(c.req.query("project"), c.req.query("projects"));
  const preview = z
    .object({
      sessionId: z.string().min(1).max(200).optional(),
      clientId: z.string().uuid().optional(),
    })
    .parse({ sessionId: c.req.query("preview_session"), clientId: c.req.query("preview_client") });
  if (preview.clientId && !preview.sessionId)
    throw new ValidationError("preview_client requires preview_session");
  const sessionSchema = z.string().trim().min(1).max(200).optional();
  const querySession = sessionSchema.parse(c.req.query("session"));
  const headerSession = sessionSchema.parse(c.req.header("X-ORC-Session") || undefined);
  const chatSession = querySession ?? headerSession;
  const agentSessionId = chatSession ?? preview.sessionId;
  // An authenticated connection without a session binding acts as a coordinator:
  // a lightweight root session it can start and manage children from. Anonymous
  // installs keep the explicit-identity requirement.
  const coordinatorSessionId =
    !agentSessionId && configuredApiSecret(loadConfig().api.secret)
      ? (
          await ensureCoordinatorSession({
            client: c.req.query("client") ?? c.req.header("x-orc-actor-name"),
            projects: projects ? resolveMcpProjects(projects) : undefined,
          })
        ).id
      : undefined;
  const callingSessionId = agentSessionId ?? coordinatorSessionId;
  // A reused agent transport can serve successive desktop and web turns.
  const desktopClient = chatSession && chatControl().desktopClient?.(chatSession);
  const previewScope =
    chatSession && desktopClient
      ? { sessionId: chatSession, clientId: desktopClient }
      : preview.sessionId && !chatSession
        ? { sessionId: preview.sessionId, clientId: preview.clientId }
        : undefined;
  const handler = createMcpHandler(() =>
    createMcpServer({
      publicApiBaseUrl: origin,
      memoryPrincipal: () => verifiedManager(agentSessionId, c.req.header("X-ORC-Turn")),
      projectsChanged: reassignSessions,
      mode,
      selection: selection.data,
      teamAsk: restricted ? undefined : teamTool(agentSessionId),
      requestSignal: c.req.raw.signal,
      allowCodeExecution: !restricted && !!configuredApiSecret(loadConfig().api.secret),
      ...(restricted
        ? {
            listed: (name: string) => RESTRICTED_TOOLS.test(name),
            denied: (name: string, args: Record<string, unknown>) =>
              !RESTRICTED_TOOLS.test(name) || isRestrictedUse(name, args),
          }
        : {}),
      ...(callingSessionId ? { agentSessionId: callingSessionId } : {}),
      ...(coordinatorSessionId ? { coordinatorSessionId } : {}),
      ...(previewScope ? { previewScope } : {}),
      ...(projects ? { projects } : {}),
      skillDownload: (name, ref, projectId) => skillDownloads.mint(name, ref, projectId, origin),
      padContentUrl: (id, mode, author, ifRevision) =>
        scratchpadContentUrls.mint(
          new ScratchpadStore(getSqlite()).at(id, ifRevision),
          mode,
          origin,
          author,
        ),
    }),
  );
  return handler.fetch(c.req.raw);
});

export { app as mcpRouter };
