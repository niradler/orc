import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type CallToolRequest,
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "@orc/core/config";
import { OrcError } from "@orc/core/errors";
import { createLogger } from "@orc/core/logger";
import { MCP_PROMPT_REQUEST_ARG, renderMcpPrompt } from "@orc/core/mcp-prompts";
import { ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { McpPromptStore } from "@orc/db/mcp-prompts";
import { z } from "zod";
import {
  type AssistantRecallHit,
  assistantHistoryTool,
  assistantRecallTool,
  searchAssistantHistory,
  searchAssistantRecall,
} from "./assistant-history.js";
import { codeToolListing, type ElicitFn, runCodeMode, scriptToolInfo } from "./code-mode.js";
import { createHumanElicit } from "./elicit.js";
import { maybeAugmentCallTool, registerMcpTasks, TASKS_EXTENSION_ID } from "./mcp-tasks.js";
import { normalizeMcpProjects, parseMcpProjects, resolveMcpProjects } from "./project-scope.js";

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
  executeToolDetailed,
  type ToolName,
  type ToolOptions,
  toolDefinitions,
} from "./tools.js";

const logger = createLogger("mcp");

type ListedTool = ServedTool;

function listing(tools: readonly { name: string; description: string; inputSchema: z.ZodType }[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.inputSchema, {
      target: "draft-7",
      io: "input",
    }),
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

function stripOutcomeMeta(outcome: CallToolOutcome): ToolResult {
  const { errorCode: _errorCode, ...result } = outcome;
  return result;
}

function mergeRecallMatches(
  lexical: AssistantRecallHit[],
  semantic: AssistantRecallHit[],
  limit: number,
) {
  const matches = new Map<string, AssistantRecallHit>();
  for (let rank = 0; rank < Math.max(lexical.length, semantic.length); rank++) {
    for (const hit of [lexical[rank], semantic[rank]]) {
      if (!hit) continue;
      const key = `${hit.conversation}#${hit.messageId}`;
      if (!matches.has(key)) matches.set(key, hit);
      if (matches.size === limit) return [...matches.values()];
    }
  }
  return [...matches.values()];
}

export interface McpServerOptions extends ToolOptions {
  assistantScope?:
    | {
        threadId: string;
        tools: readonly string[];
        project: { id: string; name: string } | null;
        semanticRecall?: (query: string, limit: number) => Promise<AssistantRecallHit[]>;
      }
    | undefined;
  mode?: McpMode;
  project?: string;
  projects?: string[];
  requestSignal?: AbortSignal;
  allowCodeExecution?: boolean;
}

export function createMcpServer({
  mode,
  project,
  projects,
  requestSignal,
  allowCodeExecution = true,
  ...options
}: McpServerOptions = {}) {
  if (project !== undefined && projects !== undefined)
    throw new Error("Use project or projects, not both");
  const names = projects ? normalizeMcpProjects(projects) : parseMcpProjects(project);
  const selected = names ? resolveMcpProjects(names) : undefined;
  const settings = loadConfig().mcp;
  const selectedMode = mode ?? settings.default_mode;
  const codeEnabled =
    !options.assistantScope &&
    selectedMode === "meta" &&
    allowCodeExecution &&
    settings.code_execution;
  const specEnabled =
    !options.assistantScope && allowCodeExecution && !selected && selectedMode === "meta";
  const exposedTools = options.assistantScope
    ? toolDefinitions.filter((tool) => options.assistantScope?.tools.includes(tool.name))
    : specEnabled
      ? [...toolDefinitions, ...specToolDefinitions]
      : toolDefinitions;
  const server = new Server(
    { name: "orc", version: "0.0.1" },
    {
      capabilities: options.assistantScope
        ? { tools: {} }
        : {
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

  // The set of tools this connection serves. Every lookup, listing and meta
  // search goes through it, so a future subset filter only changes this line.
  async function servedTools(args?: unknown): Promise<readonly ListedTool[]> {
    if (options.assistantScope) return exposedTools;
    const input = z
      .object({
        session_id: z.string().min(1).max(200).optional(),
        client_id: z.string().uuid().optional(),
      })
      .safeParse(args);
    const scope =
      (options.previewScope
        ? {
            ...options.previewScope,
            clientId:
              options.previewScope.clientId ?? (input.success ? input.data.client_id : undefined),
          }
        : undefined) ??
      (input.success && input.data.session_id
        ? { sessionId: input.data.session_id, clientId: input.data.client_id }
        : undefined);
    const available = await availablePreviewTools(scope);
    return exposedTools.filter(
      (tool) =>
        (!tool.name.startsWith("preview_") || available.has(tool.name)) &&
        (tool.name !== "session_attach_image" ||
          (options.agentSessionId && !options.coordinatorSessionId)) &&
        (tool.name !== "speak" || (options.agentSessionId && !options.coordinatorSessionId)),
    );
  }

  async function callToolInternal(
    name: string,
    args: unknown,
    scripted = false,
  ): Promise<CallToolOutcome> {
    logger.debug(
      `Tool call: ${name}`,
      options.assistantScope ||
        scripted ||
        isSpecTool(name) ||
        name === "session_handoff" ||
        name === "tool_invoke" ||
        name === "human_request" ||
        name === "command_request" ||
        name.startsWith("channel_")
        ? undefined
        : name.startsWith("preview_")
          ? undefined
          : args,
    );

    try {
      const assistant = options.assistantScope;
      if (assistant && (name === assistantHistoryTool.name || name === assistantRecallTool.name)) {
        const recall = name === assistantRecallTool.name;
        const parsed = (recall ? assistantRecallTool : assistantHistoryTool).inputSchema.safeParse(
          args,
        );
        if (!parsed.success)
          return {
            isError: true,
            content: [{ type: "text", text: "Pass a word or short search phrase." }],
          };
        const chat = new ChatStore(getSqlite());
        const semantic = recall
          ? ((await assistant.semanticRecall?.(parsed.data.query, parsed.data.limit)) ?? [])
          : [];
        const thread = chat.get(assistant.threadId);
        if (!thread?.assistant || (thread.projectId ?? null) !== (assistant.project?.id ?? null))
          return {
            isError: true,
            content: [{ type: "text", text: "Assistant conversation is unavailable." }],
          };
        const history = recall
          ? {
              mode: semantic.length ? "hybrid" : "lexical",
              matches: mergeRecallMatches(
                searchAssistantRecall(chat, thread, parsed.data).matches,
                semantic,
                parsed.data.limit,
              ),
            }
          : searchAssistantHistory(thread, parsed.data);
        return {
          content: [{ type: "text", text: JSON.stringify(history) }],
          structuredContent: history,
        };
      }
      // Request status remains readable after a target disconnects; scope is still checked.
      const toolDef = (
        name.startsWith("preview_") && name !== "preview_request_get"
          ? await servedTools(args)
          : exposedTools
      ).find((t) => t.name === name);
      if (!toolDef) {
        const isPreview = name.startsWith("preview_");
        return {
          content: [
            {
              type: "text" as const,
              text: isPreview
                ? `Preview capability unavailable for this session/desktop. Connect the intended desktop, select the session and check Browser permissions; refresh discovery. (${name})`
                : `Unknown tool: ${name}`,
            },
          ],
          isError: true,
          errorCode: isPreview ? "UNAVAILABLE" : "NOT_FOUND",
        };
      }

      let scopedArgs = args ?? {};
      if (options.assistantScope && typeof scopedArgs === "object" && !Array.isArray(scopedArgs)) {
        const { project, project_id, session_id, ...input } = scopedArgs as Record<string, unknown>;
        if (
          project_id !== undefined ||
          (project !== undefined && project !== options.assistantScope.project?.name) ||
          (session_id !== undefined && session_id !== options.agentSessionId)
        )
          return {
            isError: true,
            content: [
              { type: "text", text: "Assistant tools are limited to this conversation's project." },
            ],
          };
        scopedArgs = {
          ...input,
          ...(name === "kb_search" || name === "kb_evidence" ? { scope: "project" } : {}),
          ...(name.startsWith("kb_") ? { session_id: options.agentSessionId } : {}),
        };
      }
      if (selected && typeof scopedArgs === "object" && !Array.isArray(scopedArgs)) {
        const input = scopedArgs as Record<string, unknown>;
        const hasProject = "project" in toolDef.inputSchema.shape;
        const hasProjectId = "project_id" in toolDef.inputSchema.shape;
        const explicit = input.project !== undefined || input.project_id !== undefined;
        const skipDefaultProject =
          // Destructive: never turn an omitted target into the connection's project.
          name === "project_delete" ||
          name === "session_update" ||
          (name === "session_start" && input.cwd !== undefined) ||
          (name === "session_list" && (input.scope === "children" || input.parent !== undefined));
        // The connection's projects are autofill defaults, not a permission
        // boundary: any call may name another project. Fill one only when the
        // call omitted it and the default is unambiguous.
        if (!explicit && !skipDefaultProject && selected.length === 1) {
          if (hasProject) scopedArgs = { ...input, project: selected[0]?.name };
          else if (hasProjectId) scopedArgs = { ...input, project_id: selected[0]?.id };
        }
        if ("projects" in toolDef.inputSchema.shape && input.projects === undefined)
          scopedArgs = { ...scopedArgs, projects: selected.map((p) => p.name) };
      }
      const parsed = toolDef.inputSchema.safeParse(scopedArgs);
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
        ...options,
        ...(selected ? { projectScopes: selected } : {}),
        ...(options.assistantScope?.project
          ? { assistantProjectId: options.assistantScope.project.id }
          : {}),
      });
      const status = name.startsWith("preview_")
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
      logger.error(`Tool error: ${name}`, scripted ? undefined : err);
      const msg = err instanceof Error ? err.message : "Unknown error";
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
        errorCode: errorCodeFor(err),
      };
    }
  }

  async function callTool(name: string, args: unknown, scripted = false): Promise<ToolResult> {
    return stripOutcomeMeta(await callToolInternal(name, args, scripted));
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (options.assistantScope)
      return { tools: listing([assistantHistoryTool, assistantRecallTool, ...exposedTools]) };
    if (selectedMode === "full") return { tools: listing(await servedTools()) };
    const surface = [...metaToolListing(), ...(codeEnabled ? [codeToolListing] : [])];
    const speak =
      options.agentSessionId && !options.coordinatorSessionId
        ? listing(toolDefinitions.filter((tool) => tool.name === "speak"))
        : [];
    return { tools: [...surface, ...speak] };
  });

  // In meta mode a CallTool naming a real tool is routed through the same
  // callTool as tool_invoke, so clients that already know a name keep working;
  // the served set still bounds what is reachable.
  async function executeCallTool(
    request: CallToolRequest,
    signal: AbortSignal,
    elicit?: ElicitFn | undefined,
  ): Promise<ToolResult> {
    const { name, arguments: args } = request.params;
    if (name === codeToolListing.name) {
      if (codeEnabled) {
        return runCodeMode(
          await servedTools(),
          args,
          signal,
          (tool, input) => callToolInternal(tool, input, true),
          elicit,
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
      const invoke =
        name === "tool_invoke"
          ? z.object({ name: z.string().optional(), arguments: z.unknown().optional() }).parse(args)
          : null;
      const served =
        invoke && !invoke.name?.startsWith("preview_")
          ? exposedTools
          : await servedTools(invoke ? invoke.arguments : args);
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
  // HTTP/stateless connections ask through a durable human request (webchat,
  // Telegram); live stdio connections use spec elicitation.
  const humanElicit = (elicitSignal: AbortSignal): ElicitFn =>
    createHumanElicit({
      sessionId: options.agentSessionId,
      projectId: elicitProjectId,
      signal: elicitSignal,
    });

  server.setRequestHandler(CallToolRequestSchema, async (request, { signal, requestId }) => {
    if (options.assistantScope) return callTool(request.params.name, request.params.arguments);
    const specElicit =
      (elicitSignal: AbortSignal, related?: string | number): ElicitFn =>
      (params) => {
        const combined = params.signal
          ? AbortSignal.any([elicitSignal, params.signal])
          : elicitSignal;
        return server.elicitInput(
          {
            mode: "form",
            message: params.message,
            requestedSchema: params.requestedSchema,
          } as Parameters<typeof server.elicitInput>[0],
          {
            signal: combined,
            ...(related !== undefined ? { relatedRequestId: related } : {}),
          },
        );
      };
    const elicitFor = (elicitSignal: AbortSignal, related?: string | number): ElicitFn =>
      requestSignal ? humanElicit(elicitSignal) : specElicit(elicitSignal, related);
    // A task-augmented call returns a durable handle now and runs in the
    // background on its own signal, so it outlives this request/transport.
    const augmented = maybeAugmentCallTool(
      request,
      (taskSignal, taskCtx) =>
        executeCallTool(request, taskSignal, taskCtx.v2Elicit ?? elicitFor(taskSignal)),
      tasksOptions,
    );
    if (augmented) return augmented;
    const liveSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    return executeCallTool(request, liveSignal, elicitFor(liveSignal, requestId));
  });

  if (options.assistantScope) return server;
  registerMcpTasks(server, tasksOptions);
  registerSkillResources(server, { projectScopes: selected });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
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
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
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

export async function startStdioServer(mode?: McpMode) {
  const server = createMcpServer({
    agentSessionId: agentSessionFromEnv(),
    ...(agentSessionFromEnv()
      ? { previewScope: { sessionId: agentSessionFromEnv() as string } }
      : {}),
    ...(mode ? { mode } : {}),
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("MCP server running on stdio");
}
