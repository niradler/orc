import { describe, expect, it } from "bun:test";
import {
  ACPX_MCP_CONFLICT_MESSAGE,
  createAcpxParser,
  formatAcpxToolInput,
  formatAcpxToolOutput,
  parseAcpxLine,
} from "../acpx.js";

describe("parseAcpxLine", () => {
  it("returns null for malformed JSON", () => {
    expect(parseAcpxLine("not json")).toBeNull();
    expect(parseAcpxLine("")).toBeNull();
    expect(parseAcpxLine("{broken")).toBeNull();
  });

  it("parses error messages", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      error: { message: "something broke" },
    });
    const event = parseAcpxLine(line);
    expect(event).toEqual({ type: "error", data: "something broke" });
  });

  it("parses error with missing message", () => {
    const line = JSON.stringify({ jsonrpc: "2.0", error: {} });
    const event = parseAcpxLine(line);
    expect(event).toEqual({ type: "error", data: "ACPX error" });
  });

  it("parses result with stopReason", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    });
    const event = parseAcpxLine(line);
    expect(event?.type).toBe("result");
    expect((event?.data as Record<string, unknown> | undefined)?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
    });
  });

  it("returns null for result without stopReason or usage", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { sessionId: "abc" },
    });
    expect(parseAcpxLine(line)).toBeNull();
  });

  it("parses text content from agent_message_chunk", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello world" },
        },
      },
    });
    const event = parseAcpxLine(line);
    expect(event).toEqual({ type: "text", data: "Hello world" });
  });

  it("parses thinking content from agent_message_chunk", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "thinking", text: "Let me think..." },
        },
      },
    });
    const event = parseAcpxLine(line);
    expect(event).toEqual({ type: "thinking", data: "Let me think..." });
  });

  it("returns null for agent_message_chunk with empty content", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: { sessionUpdate: "agent_message_chunk", content: null },
      },
    });
    expect(parseAcpxLine(line)).toBeNull();
  });

  it("parses tool_call event", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-123",
          title: "ReadFile",
          rawInput: { path: "/tmp/test.ts" },
          _meta: { claudeCode: { toolName: "Read" } },
        },
      },
    });
    const event = parseAcpxLine(line);
    expect(event?.type).toBe("tool_use");
    const data = event?.data as Record<string, unknown>;
    expect(data.id).toBe("tc-123");
    expect(data.name).toBe("Read");
    expect(JSON.parse(data.input as string)).toEqual({ path: "/tmp/test.ts" });
  });

  it("uses title as fallback tool name", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-456",
          title: "Bash",
          rawInput: "ls -la",
        },
      },
    });
    const event = parseAcpxLine(line);
    const data = event?.data as Record<string, unknown>;
    expect(data.name).toBe("Bash");
    expect(data.input).toBe("ls -la");
  });

  it("parses tool_call_update (completed)", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          status: "completed",
          toolCallId: "tc-123",
          rawOutput: "file contents here",
          _meta: {
            claudeCode: { toolResponse: { stdout: "stdout", stderr: "" } },
          },
        },
      },
    });
    const event = parseAcpxLine(line);
    expect(event?.type).toBe("tool_result");
    const data = event?.data as Record<string, unknown>;
    expect(data.toolUseId).toBe("tc-123");
    expect(data.content).toBe("file contents here");
    expect(data.isError).toBe(false);
  });

  it("detects error from stderr in tool_call_update", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          status: "completed",
          toolCallId: "tc-789",
          _meta: {
            claudeCode: {
              toolResponse: { stdout: "output", stderr: "error happened" },
            },
          },
        },
      },
    });
    const event = parseAcpxLine(line);
    const data = event?.data as Record<string, unknown>;
    expect(data.isError).toBe(true);
    expect(data.content).toBe("output");
  });

  it("ignores tool_call_update that is not completed", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          status: "running",
          toolCallId: "tc-999",
        },
      },
    });
    expect(parseAcpxLine(line)).toBeNull();
  });

  it("ignores unknown session/update types", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "unknown_type" } },
    });
    expect(parseAcpxLine(line)).toBeNull();
  });

  it("ignores non session/update methods", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/start",
      params: {},
    });
    expect(parseAcpxLine(line)).toBeNull();
  });
});

it("keeps thoughts out of fenced answers in mixed ACP content", () => {
  const update = {
    sessionUpdate: "agent_message_chunk",
    content: [
      { type: "text", text: "```ts\n" },
      { content: { type: "thinking", text: "check the type" } },
      { type: "text", text: "let n = 1;\n```" },
    ],
  };
  expect(
    createAcpxParser()(JSON.stringify({ method: "session/update", params: { update } })),
  ).toEqual([
    { type: "text", data: "```ts\n" },
    { type: "thinking", data: "check the type" },
    { type: "text", data: "let n = 1;\n```" },
  ]);
});

it("preserves ACP thought chunks, array text and structured failed tool output", () => {
  const event = (update: unknown) =>
    parseAcpxLine(JSON.stringify({ method: "session/update", params: { update } }));
  expect(
    event({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Provider thought" },
    }),
  ).toEqual({ type: "thinking", data: "Provider thought" });
  expect(
    event({
      sessionUpdate: "agent_message_chunk",
      content: [{ content: { type: "text", text: "First " } }, { type: "text", text: "second" }],
    }),
  ).toEqual({ type: "text", data: "First second" });
  expect(
    event({
      sessionUpdate: "tool_call_update",
      status: "failed",
      toolCallId: "failed-call",
      rawOutput: { error: "Denied" },
    }),
  ).toEqual({
    type: "tool_result",
    data: { toolUseId: "failed-call", content: "Denied", isError: true },
  });
});

it("should merge cursor MCP tool updates into one named call with readable input and output", () => {
  const parse = createAcpxParser();
  const line = (update: unknown) =>
    parse(JSON.stringify({ method: "session/update", params: { update } }));
  expect(
    line({ sessionUpdate: "tool_call", toolCallId: "m1", title: "MCP: tool", rawInput: {} }),
  ).toEqual([{ type: "tool_use", data: { id: "m1", name: "MCP: tool", input: "" } }]);
  expect(
    line({
      sessionUpdate: "tool_call_update",
      toolCallId: "m1",
      title: "orc: tool_search",
      rawInput: { providerIdentifier: "orc", toolName: "tool_search", args: { query: "tasks" } },
    }),
  ).toEqual([
    {
      type: "tool_use",
      data: { id: "m1", name: "orc: tool_search", input: '{\n  "query": "tasks"\n}' },
    },
  ]);
  expect(
    line({
      sessionUpdate: "tool_call_update",
      toolCallId: "m1",
      status: "completed",
      rawOutput: { success: true },
    }),
  ).toEqual([{ type: "tool_result", data: { toolUseId: "m1", content: "", isError: false } }]);
  expect(
    line({ sessionUpdate: "tool_call_update", toolCallId: "m1", title: "orc: tool_search" }),
  ).toEqual([]);
});

it("should format execute and read tool output and flag non-zero exit codes", () => {
  expect(formatAcpxToolInput({ command: "ls -la" })).toBe("ls -la");
  expect(
    formatAcpxToolOutput({
      status: "completed",
      rawOutput: { exitCode: 2, stdout: "a\n", stderr: "b" },
    }),
  ).toEqual({ content: "a\nb", isError: true });
  expect(
    formatAcpxToolOutput({ status: "completed", rawOutput: { exitCode: 0, stdout: "" } }),
  ).toEqual({ content: "", isError: false });
  expect(formatAcpxToolOutput({ status: "completed", rawOutput: { content: "file" } })).toEqual({
    content: "file",
    isError: false,
  });
});

it("keeps OpenCode file text when rawOutput contains only display metadata", () => {
  const content = [{ type: "content", content: { type: "text", text: "1: LAKE83" } }];
  expect(
    formatAcpxToolOutput({
      status: "completed",
      content,
      rawOutput: { metadata: { truncated: false } },
    }),
  ).toEqual({ content: "1: LAKE83", isError: false });
  expect(
    formatAcpxToolOutput({
      status: "failed",
      content,
      rawOutput: { error: "Denied", metadata: {} },
    }),
  ).toEqual({ content: "Denied", isError: true });
});

it("should explain an acpx MCP config conflict instead of the raw queue error", () => {
  const line = JSON.stringify({
    error: {
      message: "Session queue owner uses a different MCP config; close the session before retrying",
      data: { detailCode: "QUEUE_MCP_CONFIG_CONFLICT" },
    },
  });
  expect(parseAcpxLine(line)).toEqual({ type: "error", data: ACPX_MCP_CONFLICT_MESSAGE });
});
