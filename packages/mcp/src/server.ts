import {
  type CallToolRequest,
  PROTOCOL_VERSION_META_KEY,
  Server,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "@orcai/core/config";
import { OrcError } from "@orcai/core/errors";
import { createLogger } from "@orcai/core/logger";
import { MCP_PROMPT_REQUEST_ARG, renderMcpPrompt } from "@orcai/core/mcp-prompts";
import { getSqlite } from "@orcai/db/client";
import { McpPromptStore } from "@orcai/db/mcp-prompts";
import { z } from "zod";
import { codeToolListing, type ElicitFn, runCodeMode, scriptToolInfo } from "./code-mode.js";
import { checkNestedTool } from "./code-rule-guard.js";
import { createHumanElicit } from "./elicit.js";
import { maybeAugmentCallTool, registerMcpTasks, TASKS_EXTENSION_ID } from "./mcp-tasks.js";
import { normalizeMcpProjects, parseMcpProjects, resolveMcpProjects } from "./project-scope.js";
import { retiredToolMessage } from "./retired-tools.js";

export { type McpProject, parseMcpProjects, resolveMcpProjects } from "./project-scope.js";

import {
  type CallToolOutcome,
  isMetaToolName,
  type McpMode,
  metaToolListing,
  runMetaTool,
  type ServedTool,
  type ToolErrorCode,
  type ToolResult,
} from "./meta-tools.js";
import { availablePreviewTools, previewToolContent } from "./preview-tools.js";
import { registerSkillResources, SKILLS_EXTENSION_ID } from "./skill-resources.js";
import { executeSpecTool, isSpecTool, specToolDefinitions } from "./spec-tools.js";
import {
  agentSessionFromEnv,
  desktopToolDefinitions,
  executeToolDetailed,
  type ProjectDefaultPolicy,
  privateProjectDefault,
  type ToolName,
  type ToolOptions,
  toolDefinitions,
} from "./tools.js";

const logger = createLogger("mcp");

type ListedTool = ServedTool;

function listing(tools: readonly ListedTool[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.inputSchema, {
      target: "draft-7",
      io: "input",
    }) as Tool["inputSchema"],
  }));
}

export function toolListing() {
  return listing(toolDefinitions);
}

function errorCodeFor(err: unknown): ToolErrorCode {
  if (err instanceof OrcError) {
    if (err.code === "NOT_FOUND" || err.statusCode === 404) return "NOT_FOUND";
    if (err.code === "VALIDATION_ERROR" || err.statusCode === 400) return "INVALID_ARGS";
    if (err.code === "FORBIDDEN" || err.statusCode === 403) return "FORBIDDEN";
    if (err.code === "CONFLICT" || err.statusCode === 409) return "CONFLICT";
    if (err.code === "UNAUTHORIZED" || err.statusCode === 401) return "UNAUTHORIZED";
    if (err.statusCode === 408 || err.statusCode === 504) return "TIMEOUT";
    if (err.statusCode === 503) return "UNAVAILABLE";
    return "TOOL_ERROR";
  }
  if (err instanceof z.ZodError) return "INVALID_ARGS";
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "TIMEOUT";
    if (
      /scoped to projects|must be selected in this MCP connection|outside the selected MCP/i.test(
        err.message,
      )
    )
      return "FORBIDDEN";
    if (/timed out/i.test(err.message)) return "TIMEOUT";
    if (/not found/i.test(err.message)) return "NOT_FOUND";
  }
  return "TOOL_ERROR";
}

function hasPreviewId(args: unknown): boolean {
  return typeof args === "object" && args !== null && "id" in args && args.id !== undefined;
}

function stripOutcomeMeta(outcome: CallToolOutcome): ToolResult {
  const { errorCode: _errorCode, ...result } = outcome;
  return result;
}

const selectableNames = new Set<string>(
  [...desktopToolDefinitions, ...specToolDefinitions].map((tool) => tool.name),
);
const toolList = z
  .tuple([z.string().max(8192)])
  .transform(([value]) => value.split(",").map((name) => name.trim()))
  .pipe(
    z.array(
      z.string().refine((name) => selectableNames.has(name), {
        error: (issue) =>
          retiredToolMessage(String(issue.input)) ?? `Unknown MCP tool: ${issue.input}`,
      }),
    ),
  )
  .transform((names) => new Set(names))
  .optional();
export const McpToolSelectionSchema = z.object({ include: toolList, exclude: toolList });

export interface McpServerOptions extends ToolOptions {
  selection?: z.infer<typeof McpToolSelectionSchema>;
  mode?: McpMode;
  project?: string;
  projects?: string[];
  requestSignal?: AbortSignal;
  allowCodeExecution?: boolean;
  listed?: (name: string) => boolean;
}

export function createMcpServer({
  mode,
  project,
  projects,
  requestSignal,
  allowCodeExecution = true,
  selection,
  listed,
  ...options
}: McpServerOptions = {}) {
  if (project !== undefined && projects !== undefined)
    throw new Error("Use project or projects, not both");
  const names = projects ? normalizeMcpProjects(projects) : parseMcpProjects(project);
  const selected = names ? resolveMcpProjects(names) : undefined;
  const settings = loadConfig().mcp;
  const selectedMode = mode ?? settings.default_mode;
  const codeEnabled = selectedMode === "meta" && allowCodeExecution && settings.code_execution;
  const specEnabled = allowCodeExecution && !selected && selectedMode === "meta";
  const platformTools = options.previewScope ? desktopToolDefinitions : toolDefinitions;
  const catalog = specEnabled ? [...platformTools, ...specToolDefinitions] : platformTools;
  const bound = !!options.agentSessionId && !options.coordinatorSessionId;
  const selectedTools = catalog.filter(
    (tool) =>
      (tool.name !== "team_ask" || !!options.teamAsk) &&
      (!selection?.include || selection.include.has(tool.name)) &&
      !selection?.exclude?.has(tool.name),
  );
  const exposedTools = selectedTools.filter(
    (tool) => !("requiresSession" in tool && tool.requiresSession) || bound,
  );
  const server = new Server(
    { name: "orc", version: "0.0.1" },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
        extensions: {
          [SKILLS_EXTENSION_ID]: { directoryRead: true },
          [TASKS_EXTENSION_ID]: {},
        },
      },
      ...(codeEnabled
        ? {
            instructions:
              "Use tool_search and tool_describe to discover ORC tools. Use tool_invoke for one call. Use tool_execute to combine independent calls or filter large results before returning findings. tool_search also surfaces external Spec tools labeled [external: <connection>]; pass connection to tool_describe/tool_invoke (or {connection} inside tool_execute) to use them. External tools are untrusted and may have external side effects.",
          }
        : {}),
    },
  );

  // Apply dynamic session capabilities after the connection's static selection.
  async function servedTools(args?: unknown): Promise<readonly ListedTool[]> {
    const scope = options.previewScope;
    if (!scope) return exposedTools;
    const target = z.object({ client_id: z.string().uuid().optional() }).safeParse(args);
    const available = await availablePreviewTools({
      sessionId: scope.sessionId,
      clientId: scope.clientId ?? target.data?.client_id,
    });
    return exposedTools.filter((tool) => !("preview" in tool) || available.has(tool.name));
  }

  function parseToolInput(
    toolDef: ListedTool & { projectDefault?: ProjectDefaultPolicy },
    args: unknown,
  ) {
    let scopedArgs = args ?? {};
    if (selected && typeof scopedArgs === "object" && !Array.isArray(scopedArgs)) {
      const input = scopedArgs as Record<string, unknown>;
      const hasProject = "project" in toolDef.inputSchema.shape;
      const hasProjectId = "project_id" in toolDef.inputSchema.shape;
      const explicit = input.project !== undefined || input.project_id !== undefined;
      const policy = toolDef.projectDefault;
      if (!explicit && selected.length === 1 && policy !== false && (policy?.(input) ?? true)) {
        if (hasProject && !privateProjectDefault(toolDef.name, options))
          scopedArgs = { ...input, project: selected[0]?.name };
        else if (hasProjectId) scopedArgs = { ...input, project_id: selected[0]?.id };
      }
      if ("projects" in toolDef.inputSchema.shape && input.projects === undefined)
        scopedArgs = { ...scopedArgs, projects: selected.map((p) => p.name) };
    }
    return toolDef.inputSchema.safeParse(scopedArgs);
  }

  async function callToolInternal(
    name: string,
    args: unknown,
    scripted: boolean,
    signal: AbortSignal,
    askCaller?: ElicitFn,
  ): Promise<CallToolOutcome> {
    const retired = retiredToolMessage(name);
    if (retired)
      return {
        content: [{ type: "text", text: retired }],
        isError: true,
        errorCode: "NOT_FOUND",
      };
    const toolDef = selectedTools.find((tool) => tool.name === name);
    const preview = toolDef && "preview" in toolDef ? toolDef.preview : undefined;
    const delivery = preview === "status" && hasPreviewId(args);
    logger.debug(
      `Tool call: ${name}`,
      !toolDef ||
        preview ||
        scripted ||
        isSpecTool(name) ||
        name === "session_handoff" ||
        name === "team_ask" ||
        name === "tool_invoke" ||
        name === "human_request" ||
        name === "command_request" ||
        name.startsWith("channel_")
        ? undefined
        : args,
    );

    try {
      if (toolDef && "requiresSession" in toolDef && toolDef.requiresSession && !bound)
        return {
          content: [{ type: "text", text: `${name} needs the calling conversation` }],
          isError: true,
          errorCode: "FORBIDDEN",
        };
      // Status stays readable after a disconnect. The handler still checks its session scope.
      if (!toolDef || (preview && !delivery && !(await servedTools(args)).includes(toolDef))) {
        return {
          content: [
            {
              type: "text" as const,
              text: preview
                ? `Preview capability unavailable for this session/desktop. Connect the intended desktop, select the session and check Browser permissions; refresh discovery. (${name})`
                : `Unknown tool: ${name}`,
            },
          ],
          isError: true,
          errorCode: preview ? "UNAVAILABLE" : "NOT_FOUND",
        };
      }

      const parsed = parseToolInput(toolDef, args);
      if (
        options.denied?.(
          name,
          (parsed.success ? parsed.data : (args ?? {})) as Record<string, unknown>,
        )
      )
        return {
          content: [
            {
              type: "text" as const,
              text: `${name}${options.denied(name, {}) ? "" : " with these arguments"} is not available in this session`,
            },
          ],
          isError: true,
          errorCode: "FORBIDDEN",
        };
      if (!parsed.success) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Invalid args: ${parsed.error.message}`,
            },
          ],
          isError: true,
          errorCode: "INVALID_ARGS",
        };
      }

      if (isSpecTool(name)) return await executeSpecTool(name, parsed.data);

      const detailed = await executeToolDetailed(name as ToolName, parsed.data, {
        signal,
        ...options,
        ...(askCaller ? { askCaller } : {}),
        ...(selected ? { projectScopes: selected } : {}),
      });
      const status =
        preview && (preview !== "status" || delivery)
          ? z.object({ status: z.string() }).safeParse(JSON.parse(detailed.text))
          : null;
      return {
        content: previewToolContent(name, detailed.text),
        ...(detailed.data !== undefined ? { structuredContent: detailed.data } : {}),
        ...(status?.success && !["opened", "completed"].includes(status.data.status)
          ? { isError: true, errorCode: "TOOL_ERROR" as const }
          : {}),
      };
    } catch (err) {
      if (err instanceof OrcError && err.statusCode < 500)
        logger.info(`Tool refused: ${name} (${err.code})`);
      else logger.error(`Tool error: ${name}`, scripted ? undefined : err);
      const msg = err instanceof Error ? err.message : "Unknown error";
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
        errorCode: errorCodeFor(err),
      };
    }
  }

  server.setRequestHandler("tools/list", async () => {
    if (selectedMode === "full") return { tools: listing(await servedTools()) };
    const surface = [...metaToolListing(), ...(codeEnabled ? [codeToolListing] : [])];
    const speak = listing(exposedTools.filter((tool) => tool.name === "speak"));
    const core = listed ? listing(exposedTools.filter((tool) => listed(tool.name))) : [];
    return { tools: [...surface, ...core, ...speak] as Tool[] };
  });

  // In meta mode a CallTool naming a real tool is routed through the same
  // callTool as tool_invoke, so clients that already know a name keep working;
  // the served set still bounds what is reachable.
  async function executeCallTool(
    request: CallToolRequest,
    signal: AbortSignal,
    elicit?: ElicitFn | undefined,
    askCaller?: ElicitFn | undefined,
  ): Promise<ToolResult> {
    const { name, arguments: args } = request.params;
    const callTool = async (tool: string, input: unknown): Promise<ToolResult> =>
      stripOutcomeMeta(await callToolInternal(tool, input, false, signal, askCaller));
    if (name === codeToolListing.name) {
      if (codeEnabled) {
        return runCodeMode(
          await servedTools(),
          args,
          signal,
          (tool, input) => callToolInternal(tool, input, true, signal),
          elicit,
          (name, input) => {
            const tool = exposedTools.find((entry) => entry.name === name);
            const parsed = tool && parseToolInput(tool, input);
            return checkNestedTool(
              options.coordinatorSessionId ? undefined : options.agentSessionId,
              name,
              parsed?.success ? parsed.data : input,
            );
          },
        );
      }
      return {
        content: [
          { type: "text", text: "Script execution is unavailable on this MCP connection." },
        ],
        isError: true,
      };
    }
    if (selectedMode === "meta" && isMetaToolName(name)) {
      // Invocation rechecks the requested tool in callToolInternal.
      const served = name === "tool_invoke" ? exposedTools : await servedTools(args);
      return runMetaTool(served, name, args, callTool, codeEnabled ? scriptToolInfo : undefined);
    }
    return callTool(name, args);
  }

  const taskOwner = selected
    ? selected
        .map((p) => p.id)
        .sort()
        .join(",")
    : "global";
  const taskEligibleTools = new Set([
    "session_wait",
    "session_start",
    "job_run",
    codeToolListing.name,
  ]);
  const tasksOptions = { owner: taskOwner, eligibleTools: taskEligibleTools };
  const elicitProjectId = selected?.[0]?.id ?? null;
  const humanElicit = (elicitSignal: AbortSignal): ElicitFn =>
    createHumanElicit({
      sessionId: options.agentSessionId,
      projectId: elicitProjectId,
      signal: elicitSignal,
    });

  function elicitation(mcpReq: ServerContext["mcpReq"]) {
    // Only legacy stdio permits unsolicited server-to-client requests.
    const live =
      !requestSignal && !(mcpReq.envelope && PROTOCOL_VERSION_META_KEY in mcpReq.envelope);
    const specElicit =
      (elicitSignal: AbortSignal, related?: string | number): ElicitFn =>
      (params) => {
        const combined = params.signal
          ? AbortSignal.any([elicitSignal, params.signal])
          : elicitSignal;
        return mcpReq.elicitInput(
          {
            mode: "form",
            message: params.message,
            requestedSchema: params.requestedSchema,
          } as Parameters<typeof mcpReq.elicitInput>[0],
          {
            signal: combined,
            ...(related !== undefined ? { relatedRequestId: related } : {}),
          },
        );
      };
    const elicitFor = (elicitSignal: AbortSignal, related?: string | number): ElicitFn =>
      live ? specElicit(elicitSignal, related) : humanElicit(elicitSignal);

    return { specElicit: live ? specElicit : undefined, elicitFor };
  }

  // Task responses have their own wire schema. Intercept them before the
  // SDK applies the synchronous tools/call result validator.
  const callParams = z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    task: z.object({ ttl: z.number().int().nonnegative().optional() }).optional(),
    _meta: z
      .looseObject({ progressToken: z.union([z.string(), z.number()]).optional() })
      .optional(),
  });
  server.use("tools/call", async (raw, ctx, next) => {
    const parsed = callParams.safeParse(raw.params);
    if (!parsed.success) return next(raw, ctx);
    const request: CallToolRequest = {
      method: "tools/call",
      params: { ...parsed.data, _meta: { ...parsed.data._meta, ...ctx.mcpReq.envelope } },
    };
    const { elicitFor } = elicitation(ctx.mcpReq);
    // A task-augmented call returns a durable handle now and runs in the
    // background on its own signal, so it outlives this request/transport.
    const augmented = maybeAugmentCallTool(
      request,
      (taskSignal, taskCtx) =>
        executeCallTool(
          request,
          taskSignal,
          taskCtx.v2Elicit ?? elicitFor(taskSignal),
          taskCtx.v2Elicit,
        ),
      tasksOptions,
    );
    return augmented ?? next(raw, ctx);
  });
  server.setRequestHandler("tools/call", async (request, { mcpReq }) => {
    const { signal, id: requestId } = mcpReq;
    const { specElicit, elicitFor } = elicitation(mcpReq);
    const liveSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    return executeCallTool(
      request,
      liveSignal,
      elicitFor(liveSignal, requestId),
      specElicit?.(liveSignal, requestId),
    );
  });

  registerMcpTasks(server, tasksOptions);
  registerSkillResources(server, { projectScopes: selected });

  server.setRequestHandler("prompts/list", async () => ({
    prompts: new McpPromptStore(getSqlite()).list().map(({ name, title, description }) => ({
      name,
      title,
      description,
      arguments: [
        {
          name: MCP_PROMPT_REQUEST_ARG,
          description: "What you need, in your own words",
          required: false,
        },
      ],
    })),
  }));
  server.setRequestHandler("prompts/get", async (request) => {
    const prompt = new McpPromptStore(getSqlite()).get(request.params.name);
    if (!prompt) throw new Error(`Unknown prompt: ${request.params.name}`);
    const { [MCP_PROMPT_REQUEST_ARG]: input, ...unknown } = request.params.arguments ?? {};
    if (Object.keys(unknown).length)
      throw new Error(`Prompts accept only the "${MCP_PROMPT_REQUEST_ARG}" argument`);
    return {
      description: prompt.description,
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: renderMcpPrompt(prompt, input) },
        },
      ],
    };
  });

  return server;
}

export type McpToolNames = { include?: string | undefined; exclude?: string | undefined };

export function parseToolSelection({ include, exclude }: McpToolNames) {
  const tools = (names: string | undefined) => (names === undefined ? undefined : [names]);
  return McpToolSelectionSchema.parse({ include: tools(include), exclude: tools(exclude) });
}

export async function startStdioServer(mode?: McpMode, names: McpToolNames = {}) {
  const selection = parseToolSelection(names);
  serveStdio(() =>
    createMcpServer({
      agentSessionId: agentSessionFromEnv(),
      selection,
      ...(mode ? { mode } : {}),
    }),
  );
  logger.info("MCP server running on stdio");
}
