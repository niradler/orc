import { z } from "zod";
import { CODE_LIMITS, hasBoundedJsonShape } from "./code-protocol.js";
import { runCodeWorker } from "./code-runner.js";
import { assertNonSecretElicitSchema } from "./elicit.js";
import {
  type CallToolOutcome,
  closeNames,
  describeServedTool,
  type ServedTool,
  searchTools,
  type ToolErrorCode,
  type ToolResult,
} from "./meta-tools.js";
import { retiredToolMessage } from "./retired-tools.js";
import { discoverSpecTools, markExternal, type SpecDiscovery } from "./spec-discovery.js";

type ToolName = ServedTool["name"];

const readable: ReadonlySet<ToolName> = new Set<ToolName>([
  "context",
  "project_list",
  "task_list",
  "task_get",
  "search",
  "kb_list",
  "kb_search",
  "kb_read",
  "memory_list",
  "memory_read",
  "pad_list",
  "pad_get",
  "job_status",
  "monitor_status",
  "session_list",
  "session_options",
  "session_status",
  "session_search",
  "session_read",
  "skill_list",
  "skill_read",
  "agent_list",
  "agent_read",
  "flow_list",
  "flow_read",
  "flow_status",
  "preview_read",
  "spec_list",
  "spec_tools",
  "spec_describe",
]);
const writable: ReadonlySet<ToolName> = new Set<ToolName>([
  "task_create",
  "proxy",
  "task_update",
  "session_associate",
  "project_delete",
  "memory_create",
  "memory_update",
  "pad_create",
  "pad_update",
  "pad_delete",
  "session_send",
  "session_update",
  "session_delete",
  "spec_invoke",
]);

const outputHints: Partial<Record<ToolName, string>> = {
  context:
    "Structured data: { project, tasks, memories, last_session, active_workers }; text has markdown summary.",
  task_list:
    "Structured data: { tasks: [{ id, title, status, priority, progress, project_id, tags, ... }], count }; text has one task per line.",
  task_get:
    "Structured data: { tasks: [{ id, title, status, priority, progress, body, comments, ... }] }; text has formatted details.",
  flow_status:
    "Structured data: { id, task_id, flow_name, status, active, visits, vars, nodes, ... }; text has formatted ledger.",
  flow_list: "Structured data: { flows, broken }; text has one flow per line.",
  flow_read:
    "Structured data: { name, source, version, description, path, definition }; text has header + JSON.",
  job_status:
    "Without run_id, structured data: { jobs: [{ id, name, system, enabled, trigger_type, run_count, project_id }] }; text has one job per line.",
  memory_list:
    "Structured data: { memories, total }; text has one memory per line. Use memory_read with its name to fetch content.",
  memory_read:
    "Structured data: { name, description, content, priority, project_id }; text has markdown heading and content.",
  project_list:
    "Structured data: { projects: [{ id, name, status, description, tags, scope }] }; text has one project per line.",
  session_list:
    "Structured data: { sessions: [{ session_id, source, title, agent, model, status, waiting_for, project_id, cwd, host, parent_session_id, native_session_id, live_session_id, updated_at }], total, offset, limit, has_more, next_offset }.",
  session_options:
    "Structured data: { defaults, agents, hosts, providers: [{ id, name, agent, enabled, model }], profiles, models?, capabilities? }. Providers include disabled entries; select enabled providers for new sessions.",
};

const inputSchema = z.strictObject({
  code: z.string().min(1).max(CODE_LIMITS.sourceBytes).describe("JavaScript async function body"),
  timeout_ms: z.number().int().min(100).max(CODE_LIMITS.maxTimeoutMs).optional(),
});
const outputSchema = z.object({
  result: z.json(),
  logs: z.array(z.string()),
  truncated: z.boolean(),
  message: z.string().optional().describe("Why a truncated result was dropped"),
  result_chars: z.number().int().optional().describe("Size of the dropped result"),
  limit_chars: z.number().int().optional().describe("The result size limit"),
  preview: z.string().optional().describe("Bounded start of the dropped result"),
});

export const codeToolListing = {
  name: "tool_execute",
  description:
    "Batch independent ORC reads or filter large results with an async JavaScript body. Use await and return JSON. Prefer tool_invoke for one small call. Use tools.search(query, { limit, offset }) for scriptable tools and tools.describe(name, { connection? }) for schemas. For a direct call inside the script, await tools.call(name, args, { connection?, timeout_ms? }) returns { ok: true, data, text } or { ok: false, error: { code, message } }. Use tools.allSettled(calls, opts?) for independent calls and tools.pick(value, keys) to limit output. Calls specify name, args?, connection?, timeout_ms?, or are tools.call promises. Use the connection supplied by Spec search for external tools. Writes run serially and may commit before failure. Check state before retrying a write. Use await tools.elicit(message, requestedSchema) for non-secret input. Handle accept, decline or cancel. Only the JSON return value and bounded logs reach the conversation. " +
    `Results over ${CODE_LIMITS.resultChars} characters are dropped, so summarize before returning.`,
  inputSchema: z.toJSONSchema(inputSchema, { target: "draft-7", io: "input" }),
  outputSchema: z.toJSONSchema(outputSchema, { target: "draft-7" }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
};

const nameSchema = z.string().min(1).max(200);
const connectionSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(100)
  .optional();
const callTimeoutSchema = z.number().finite().positive().optional();
const requestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("search"),
    connection: connectionSchema,
    name: z.string().max(300),
    args: z.object({
      limit: z.number().int().min(1).max(25).default(8),
      offset: z.number().int().min(0).max(100).default(0),
    }),
  }),
  z.object({ operation: z.literal("describe"), name: nameSchema, connection: connectionSchema }),
  z.object({
    operation: z.literal("call"),
    connection: connectionSchema,
    name: nameSchema,
    args: z.record(z.string(), z.json()),
    timeout_ms: callTimeoutSchema,
  }),
  z.object({
    operation: z.literal("elicit"),
    connection: connectionSchema,
    name: z.string().min(1).max(2000),
    args: z.record(z.string(), z.json()),
  }),
]);

export type ElicitFn = (params: {
  message: string;
  requestedSchema: Record<string, unknown>;
  signal?: AbortSignal | undefined;
}) => Promise<{
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown> | undefined;
}>;

export function toolEffect(name: ToolName): "read" | "write" | undefined {
  if (readable.has(name)) return "read";
  if (writable.has(name)) return "write";
}

function callEffect(name: ToolName, args: Record<string, unknown>): "read" | "write" | undefined {
  if (name === "proxy" && args.action === "list") return "read";
  return toolEffect(name);
}

/** Uses of a scriptable tool that scripts may not make. */
function isScriptBlocked(name: ToolName, args: Record<string, unknown>): boolean {
  switch (name) {
    case "memory_update":
      return args.revert !== undefined;
    case "preview_read":
      return args.format === "screenshot";
    case "flow_list":
      return args.catalog !== undefined;
    case "flow_status":
      return args.run_id !== undefined || args.saved_runs !== undefined;
    default:
      return false;
  }
}

export function scriptToolInfo(name: ToolName) {
  const effect = toolEffect(name);
  return {
    scriptable: effect !== undefined,
    ...(effect ? { effect } : {}),
    ...(outputHints[name] ? { output: outputHints[name] } : {}),
  };
}

function encodeReply(reply: { value: unknown } | { error: string }): string {
  const payload = JSON.stringify(reply);
  if (Buffer.byteLength(payload) <= CODE_LIMITS.responseBytes) return payload;
  return JSON.stringify({
    error: "Tool response exceeded the bridge limit. Narrow the tool arguments.",
  });
}

type BridgeCallReply =
  | { ok: true; data: unknown; text: string }
  | { ok: true; text: string; parseJson?: true }
  | { ok: false; error: { code: ToolErrorCode; message: string } };

function encodeCallReply(reply: BridgeCallReply): string {
  const payload = JSON.stringify(reply);
  if (Buffer.byteLength(payload) <= CODE_LIMITS.responseBytes) return payload;
  if (reply.ok && "data" in reply) {
    const compact = JSON.stringify({ ok: true, data: reply.data, text: "" });
    if (Buffer.byteLength(compact) <= CODE_LIMITS.responseBytes) return compact;
  }
  return JSON.stringify({
    ok: false,
    error: {
      code: "LIMIT_EXCEEDED",
      message: "Tool response exceeded the bridge limit. Narrow the tool arguments.",
    },
  });
}

function classifyErrorCode(message: string): ToolErrorCode {
  if (/^Invalid args:/i.test(message)) return "INVALID_ARGS";
  if (/^Unknown tool:|not found/i.test(message)) return "NOT_FOUND";
  if (/timed out/i.test(message)) return "TIMEOUT";
  if (
    /forbidden|only the session that started|requires a bound|scoped to projects|outside the selected MCP|disabled|not allowed|not callable/i.test(
      message,
    )
  )
    return "FORBIDDEN";
  if (/conflict|already exists|limit .* reached|busy/i.test(message)) return "CONFLICT";
  if (/unauthorized/i.test(message)) return "UNAUTHORIZED";
  if (/unavailable/i.test(message)) return "UNAVAILABLE";
  return "TOOL_ERROR";
}

function textContent(result: ToolResult): string {
  return result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
}

function asBridgeValue(result: ToolResult): string {
  const text = textContent(result);
  if (result.isError) return encodeReply({ error: text.slice(0, 512) || "Tool failed" });
  if (result.structuredContent) return encodeReply({ value: result.structuredContent });
  if (Buffer.byteLength(text) > CODE_LIMITS.responseBytes) {
    return encodeReply({
      error: "Tool response exceeded the bridge limit. Narrow the tool arguments.",
    });
  }
  try {
    return encodeReply({ value: JSON.parse(text) });
  } catch {
    return encodeReply({ value: text });
  }
}

function asBridgeCallResult(result: CallToolOutcome): string {
  const text = textContent(result);
  if (result.isError) {
    const message = text.slice(0, 512) || "Tool failed";
    return encodeCallReply({
      ok: false,
      error: { code: result.errorCode ?? classifyErrorCode(message), message },
    });
  }
  if (result.structuredContent !== undefined) {
    return encodeCallReply({ ok: true, data: result.structuredContent, text });
  }
  if (Buffer.byteLength(text) > CODE_LIMITS.responseBytes) {
    return encodeCallReply({
      ok: false,
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Tool response exceeded the bridge limit. Narrow the tool arguments.",
      },
    });
  }
  try {
    JSON.parse(text);
    return encodeCallReply({ ok: true, text, parseJson: true });
  } catch {
    return encodeCallReply({ ok: true, text });
  }
}

async function searchSpec(
  call: (name: string, args: unknown) => Promise<CallToolOutcome>,
  connection: string,
  query: string,
  limit: number,
  offset: number,
): Promise<string> {
  const result = await call("spec_tools", {
    connection,
    query,
    limit: Math.min(50, limit + offset),
  });
  if (result.isError) return asBridgeValue(result);
  const hits = z
    .array(z.object({ id: z.string(), description: z.string() }))
    .parse(JSON.parse(result.content[0]?.text ?? "[]"));
  return encodeReply({
    value: {
      tools: hits
        .slice(offset, offset + limit)
        .map((hit) => ({ name: hit.id, description: hit.description })),
      total: hits.length,
    },
  });
}

function toolError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function clampCallTimeout(requested: number | undefined, capMs: number): number | undefined {
  if (requested === undefined) return undefined;
  return Math.max(1, Math.min(Math.floor(requested), capMs));
}

export async function runCodeMode(
  served: readonly ServedTool[],
  input: unknown,
  signal: AbortSignal,
  callTool: (name: string, args: unknown) => Promise<CallToolOutcome>,
  elicit?: ElicitFn | undefined,
  checkTarget?: (
    name: string,
    args: Record<string, unknown>,
  ) => ((signal: AbortSignal) => Promise<void>) | undefined,
): Promise<ToolResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success || Buffer.byteLength(parsed.data.code) > CODE_LIMITS.sourceBytes) {
    return toolError(
      "Expected a JavaScript code body of up to 32 KiB and an optional timeout_ms from 100 to 25000.",
    );
  }
  const tools = served.filter((tool) => toolEffect(tool.name));
  const execTimeoutMs = parsed.data.timeout_ms ?? CODE_LIMITS.defaultTimeoutMs;
  try {
    const output = await runCodeWorker(parsed.data.code, execTimeoutMs, signal, (payload) => {
      if (payload.length > CODE_LIMITS.requestChars || !hasBoundedJsonShape(payload))
        throw new Error("Tool request exceeded its size or complexity limit");
      const request = requestSchema.parse(JSON.parse(payload));
      if (request.operation === "elicit") {
        return {
          serial: true,
          pause: true,
          async dispatch(dispatchSignal) {
            if (!elicit)
              return encodeReply({
                error: "Elicitation is unavailable on this call.",
              });
            try {
              assertNonSecretElicitSchema(request.args);
              const result = await elicit({
                message: request.name,
                requestedSchema: request.args,
                signal: dispatchSignal,
              });
              return encodeReply({ value: result });
            } catch (err) {
              return encodeReply({
                error: err instanceof Error ? err.message : "Elicitation failed",
              });
            }
          },
        };
      }
      const connection = request.connection;
      if (connection) {
        if (!tools.some((tool) => tool.name === "spec_invoke")) {
          return {
            serial: false,
            envelope: request.operation === "call",
            async dispatch() {
              const message = "Spec tools are unavailable on this connection";
              return request.operation === "call"
                ? encodeCallReply({ ok: false, error: { code: "UNAVAILABLE", message } })
                : encodeReply({ error: message });
            },
          };
        }
        return {
          serial: request.operation === "call",
          envelope: request.operation === "call",
          ...(request.operation === "call"
            ? {
                toolName: "spec_invoke",
                authorize: () =>
                  checkTarget?.("spec_invoke", {
                    connection,
                    tool: request.name,
                    args: request.args,
                  }),
                timeoutMs: clampCallTimeout(request.timeout_ms, execTimeoutMs),
              }
            : {}),
          async dispatch() {
            if (request.operation === "search")
              return searchSpec(
                callTool,
                connection,
                request.name,
                request.args.limit,
                request.args.offset,
              );
            if (request.operation === "describe")
              return asBridgeValue(
                markExternal(
                  await callTool("spec_describe", { connection, tool: request.name }),
                  connection,
                ),
              );
            return asBridgeCallResult(
              await callTool("spec_invoke", {
                connection,
                tool: request.name,
                args: request.args,
              }),
            );
          },
        };
      }
      const tool = tools.find((candidate) => candidate.name === request.name);
      if (request.operation === "call" && tool && isScriptBlocked(tool.name, request.args))
        return {
          serial: false,
          envelope: true,
          async dispatch() {
            const message = `"${tool.name}" with these arguments is not callable from tool_execute; use tool_invoke instead.`;
            return encodeCallReply({ ok: false, error: { code: "FORBIDDEN", message } });
          },
        };
      return {
        serial:
          request.operation === "call" && !!tool && callEffect(tool.name, request.args) === "write",
        envelope: request.operation === "call",
        ...(request.operation === "call"
          ? {
              ...(tool
                ? { toolName: tool.name, authorize: () => checkTarget?.(tool.name, request.args) }
                : {}),
              timeoutMs: clampCallTimeout(request.timeout_ms, execTimeoutMs),
            }
          : {}),
        async dispatch() {
          if (request.operation === "search") {
            const hits = request.name.trim()
              ? searchTools(tools, request.name, tools.length)
              : tools;
            const { offset, limit } = request.args;
            const native = hits.slice(offset, offset + limit).map((hit) => ({
              name: hit.name,
              description: hit.description.split(/\r?\n/)[0]?.slice(0, 180),
              effect: toolEffect(hit.name),
            }));
            const specAvailable = tools.some((tool) => tool.name === "spec_invoke");
            const discovery = specAvailable
              ? await discoverSpecTools(callTool, request.name.trim() ? [request.name] : [])
              : ({ connections: [], hitsByQuery: new Map(), partial: false } as SpecDiscovery);
            const external = (discovery.hitsByQuery.get(request.name) ?? []).map((hit) => ({
              name: hit.name,
              description: hit.description.split(/\r?\n/)[0]?.slice(0, 180),
              connection: hit.connection,
              external: true as const,
            }));
            return encodeReply({
              value: {
                tools: [...native, ...external],
                total: hits.length + external.length,
                connections: discovery.connections,
                ...(discovery.partial ? { partial: true } : {}),
              },
            });
          }
          if (!tool) {
            const existsInServed = served.some((candidate) => candidate.name === request.name);
            if (existsInServed) {
              const message = `Tool "${request.name}" is not callable from tool_execute; use tool_invoke instead.`;
              return request.operation === "call"
                ? encodeCallReply({ ok: false, error: { code: "FORBIDDEN", message } })
                : encodeReply({ error: message });
            }
            const close = closeNames(tools, request.name);
            const hint = close.length > 0 ? ` Close names: ${close.join(", ")}` : "";
            const message =
              retiredToolMessage(request.name) ?? `Unknown tool: ${request.name}.${hint}`;
            return request.operation === "call"
              ? encodeCallReply({ ok: false, error: { code: "NOT_FOUND", message } })
              : encodeReply({ error: message });
          }
          if (request.operation === "describe") {
            return encodeReply({
              value: {
                ...describeServedTool(tool),
                ...scriptToolInfo(tool.name),
              },
            });
          }
          return asBridgeCallResult(await callTool(tool.name, request.args));
        },
      };
    });
    const structuredContent = { ...output };
    return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent };
  } catch (error) {
    return toolError(error instanceof Error ? error.message : "Code execution failed");
  }
}
