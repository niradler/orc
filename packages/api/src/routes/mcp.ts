import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { configuredApiSecret, loadConfig } from "@orc/core/config";
import { ForbiddenError, ValidationError } from "@orc/core/errors";
import { createLogger } from "@orc/core/logger";
import { ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { ScratchpadStore } from "@orc/db/scratchpads";
import {
  type AssistantRecallHit,
  createMcpServer,
  type McpMode,
  parseMcpMode,
  parseMcpProjects,
  resolveMcpProjects,
} from "@orc/mcp";
import { Hono } from "hono";
import { z } from "zod";
import { clientOrigin } from "../lib/client-origin.js";
import { bearerAuth } from "../middleware/auth.js";
import { scratchpadContentUrls } from "../scratchpad-content.js";
import { activeAssistantProject, assistantSettings } from "../sessions/assistant.js";
import { semanticAssistantRecall } from "../sessions/assistant-recall.js";
import { ensureCoordinatorSession } from "../sessions/coordinator.js";
import { skillDownloads } from "../skill-downloads.js";
import { reassignSessions } from "./projects.js";

const logger = createLogger("api:mcp");

const app = new Hono();

// Defense-in-depth: the MCP HTTP endpoint exposes the full MCP tool surface
// (job execution, skill/file writes, knowledge indexing). Resolve the secret
// per-request (loadConfig is cached) so the guard reflects live config rather
// than whatever was set when this module was first imported.
app.use("/mcp", (c, next) => bearerAuth(loadConfig().api.secret)(c, next));

// Stateless mode: the SDK's WebStandardStreamableHTTPServerTransport explicitly
// rejects reuse when sessionIdGenerator is unset, so we create a fresh
// server+transport pair per request. This is the pattern recommended in the
// SDK docs for stateless HTTP MCP.
app.all("/mcp", async (c) => {
  let mode: McpMode;
  try {
    mode = parseMcpMode(c.req.query("mode") ?? loadConfig().mcp.default_mode);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Invalid mode" }, 400);
  }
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
  const agentSessionId = querySession ?? preview.sessionId ?? headerSession;
  const thread = agentSessionId ? new ChatStore(getSqlite()).assistantOwner(agentSessionId) : null;
  const project = thread?.projectId ? activeAssistantProject(thread.projectId) : null;
  if ((c.req.query("assistant") === "1" && !thread) || (thread?.projectId && !project))
    throw new ForbiddenError("Assistant conversation is unavailable.");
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
  const assistantScope =
    thread && agentSessionId
      ? {
          threadId: agentSessionId,
          project,
          tools: [] as string[],
          ...(project && assistantSettings().settings.memory
            ? {
                semanticRecall: async (query: string, limit: number) => {
                  let matches: AssistantRecallHit[] = [];
                  try {
                    matches = await semanticAssistantRecall(
                      agentSessionId,
                      query,
                      limit,
                      project.id,
                    );
                  } catch {
                    logger.warn("Semantic Assistant recall unavailable");
                  }
                  if (!activeAssistantProject(project.id))
                    throw new ForbiddenError("Assistant conversation is unavailable.");
                  return matches;
                },
              }
            : {}),
        }
      : undefined;
  if (assistantScope?.project) {
    const { settings } = assistantSettings();
    if (settings.knowledge) assistantScope.tools.push("kb_search", "kb_evidence");
    if (settings.memory) assistantScope.tools.push("memory_list", "memory_read");
  }
  const server = createMcpServer({
    publicApiBaseUrl: origin,
    projectsChanged: reassignSessions,
    mode: assistantScope ? "full" : mode,
    assistantScope,
    requestSignal: c.req.raw.signal,
    allowCodeExecution: !!configuredApiSecret(loadConfig().api.secret),
    ...(callingSessionId ? { agentSessionId: callingSessionId } : {}),
    ...(coordinatorSessionId ? { coordinatorSessionId } : {}),
    ...(preview.sessionId
      ? { previewScope: { sessionId: preview.sessionId, clientId: preview.clientId } }
      : {}),
    ...(projects && !assistantScope ? { projects } : {}),
    skillDownload: (name, ref, projectId) => skillDownloads.mint(name, ref, projectId, origin),
    padContentUrl: (id, mode, author, ifRevision) =>
      scratchpadContentUrls.mint(
        new ScratchpadStore(getSqlite()).at(id, ifRevision),
        mode,
        origin,
        author,
      ),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({});
  // handleRequest returns while the SSE body is still streaming, so the
  // per-request server is released on transport close, never in a finally.
  transport.onclose = () => {
    void server.close().catch((err) => logger.warn("mcp server close failed", err));
  };
  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } catch (err) {
    void server.close().catch(() => {});
    void transport.close().catch(() => {});
    throw err;
  }
});

export { app as mcpRouter };
