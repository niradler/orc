import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import {
  parseClaudeUsage,
  parseCodexUsage,
  parseGeminiUsage,
  parseOpenCodeUsage,
  parsePiUsage,
} from "../sessions/usage-parsers";

test("should merge Claude streamed usage once and separate thinking from output", () => {
  const lines = [
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-13T10:00:00.000Z",
      message: {
        id: "msg-1",
        model: "claude-sonnet",
        usage: {
          input_tokens: 10,
          output_tokens: 50,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20,
          output_tokens_details: { thinking_tokens: 30 },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-13T10:00:01.000Z",
      message: {
        id: "msg-1",
        model: "claude-sonnet",
        usage: { input_tokens: 10, output_tokens: 70 },
      },
    }),
    JSON.stringify({ type: "user", message: { content: "hi" } }),
  ];
  const usage = parseClaudeUsage(lines.join("\n"), 0);
  expect(usage.tokens).toBe(200);
  expect(usage.model).toBe("claude-sonnet");
  expect(usage.events).toHaveLength(1);
  expect(usage.events[0]).toMatchObject({
    key: "msg-1",
    inputTokens: 10,
    outputTokens: 40,
    reasoningTokens: 30,
    cacheReadTokens: 100,
    cacheWriteTokens: 20,
  });
});

test("should use Codex turn deltas, uncache cached input, and preserve unread totals", () => {
  const lines = [
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-6" } }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-11-13T10:00:00.000Z",
      payload: {
        type: "token_count",
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 400,
            cache_write_input_tokens: 10,
            output_tokens: 100,
            reasoning_output_tokens: 40,
            total_tokens: 1100,
          },
        },
      },
    }),
    "not json",
  ];
  const usage = parseCodexUsage(lines.join("\n"), 1500, 0);
  expect(usage.model).toBe("gpt-6");
  expect(usage.events).toHaveLength(2);
  expect(usage.events[0]).toMatchObject({
    inputTokens: 590,
    cacheReadTokens: 400,
    cacheWriteTokens: 10,
    outputTokens: 60,
    reasoningTokens: 40,
  });
  expect(usage.events[1]).toMatchObject({ key: "remainder", otherTokens: 400, estimated: true });
  expect(usage.tokens).toBe(1500);
});

test("should ignore replayed Codex counters and retain equal requests when totals advance", () => {
  const event = (total: number, at: number) => ({
    type: "event_msg",
    timestamp: new Date(at).toISOString(),
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        total_token_usage: {
          input_tokens: total,
          output_tokens: total / 5,
          total_tokens: total * 1.2,
        },
      },
    },
  });
  const content = [
    { type: "turn_context", payload: { model: "gpt-6" } },
    event(100, 1000),
    event(100, 2000),
    event(200, 3000),
    event(200, 4000),
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  const usage = parseCodexUsage(content, 240);
  expect(usage.tokens).toBe(240);
  expect(usage.events).toHaveLength(2);
  expect(usage.events.every((row) => row.model === "gpt-6")).toBe(true);
});

test("should exclude Claude local placeholders and use request identity for repeated message ids", () => {
  const line = (requestId: string, model: string) =>
    JSON.stringify({
      type: "assistant",
      requestId,
      message: { id: "message", model, usage: { input_tokens: 10, output_tokens: 5 } },
    });
  const usage = parseClaudeUsage(
    [line("a", "claude-sonnet"), line("b", "claude-sonnet"), line("c", "<synthetic>")].join("\n"),
  );
  expect(usage.tokens).toBe(30);
  expect(usage.events).toHaveLength(2);
});

test("should retain Codex requests at the same timestamp when cumulative counters advance", () => {
  const last = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
  const line = (multiple: number) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-07T00:00:00Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: last,
          total_token_usage: {
            input_tokens: 100 * multiple,
            output_tokens: 20 * multiple,
            total_tokens: 120 * multiple,
          },
        },
      },
    });
  const parsed = parseCodexUsage([line(1), line(2), line(2)].join("\n"), null);
  expect(parsed.tokens).toBe(240);
  expect(parsed.events).toHaveLength(2);
});

test("should prefer identified Codex requests over context counters and attribute model switches", () => {
  const usage = {
    input_tokens: 100,
    cached_input_tokens: 60,
    output_tokens: 20,
    reasoning_output_tokens: 10,
    total_tokens: 120,
  };
  const request = {
    type: "token_usage_record",
    timestamp: "2026-12-01T12:00:00Z",
    payload: { response_id: "response-1", usage },
  };
  const content = [
    { type: "turn_context", payload: { model: "gpt-6" } },
    request,
    request,
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage } } },
    { type: "turn_context", payload: { model: "gpt-6-mini" } },
    { ...request, payload: { response_id: "response-2", usage } },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  const parsed = parseCodexUsage(content, 240);
  expect(parsed.tokens).toBe(240);
  expect(parsed.events).toHaveLength(2);
  expect(parsed.events.map((row) => row.model)).toEqual(["gpt-6", "gpt-6-mini"]);
});

test("should split Pi and OpenCode usage and keep their model identity", () => {
  const pi = parsePiUsage(
    [
      {
        id: "entry-1",
        timestamp: "2026-11-13T10:00:00.000Z",
        message: {
          role: "assistant",
          model: "deepseek-v4",
          usage: {
            input: 100,
            output: 20,
            cacheRead: 300,
            cacheWrite: 5,
            reasoning: 10,
            totalTokens: 440,
          },
        },
      },
    ],
    0,
  );
  expect(pi.model).toBe("deepseek-v4");
  expect(pi.tokens).toBe(440);
  expect(pi.events[0]).toMatchObject({
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 300,
    cacheWriteTokens: 5,
    reasoningTokens: 10,
    otherTokens: 5,
  });

  const opencode = parseOpenCodeUsage([
    {
      id: "message-1",
      time_created: 1_760_000_000_000,
      data: JSON.stringify({
        model: { providerID: "bailian-cli", modelID: "deepseek-v4.1-flash" },
        tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 9, write: 0 } },
      }),
    },
    { id: "message-2", data: "not json" },
  ]);
  expect(opencode.model).toBe("bailian-cli/deepseek-v4.1-flash");
  expect(opencode.tokens).toBe(20);
  expect(opencode.events[0]).toMatchObject({
    key: "message-1",
    inputTokens: 7,
    outputTokens: 3,
    reasoningTokens: 1,
    cacheReadTokens: 9,
  });

  const legacy = parseOpenCodeUsage([
    {
      id: "message-3",
      data: JSON.stringify({
        modelID: "big-pickle",
        providerID: "opencode",
        tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
      }),
    },
  ]);
  expect(legacy.model).toBe("opencode/big-pickle");
});

test("should mark Gemini and unsplit totals as estimated instead of inventing a split", () => {
  const usage = parseGeminiUsage(
    [
      { timestamp: "2026-11-13T10:00:00.000Z", tokens: { total: 120 } },
      { tokens: null },
      { tokens: { total: 30 } },
    ],
    1_760_000_000_000,
  );
  expect(usage.tokens).toBe(150);
  expect(usage.events).toHaveLength(2);
  expect(usage.events.every((event) => event.estimated)).toBe(true);
  expect(usage.events.every((event) => event.otherTokens > 0)).toBe(true);
  expect(usage.events[0]?.model).toBeNull();
});

test("should keep the latest permission mode from Claude, Codex and OpenCode sessions", () => {
  const jsonl = (lines: object[]) => lines.map((line) => JSON.stringify(line)).join("\n");
  const claude = parseClaudeUsage(
    jsonl([
      { type: "permission-mode", permissionMode: "default" },
      { type: "user", permissionMode: "plan", message: { content: "hi" } },
    ]),
  );
  expect(claude.permissionMode).toBe("plan");
  expect(parseClaudeUsage("").permissionMode).toBeNull();
  const context = (approval: string | undefined, sandbox: object) => ({
    type: "turn_context",
    payload: { model: "gpt-6", approval_policy: approval, sandbox_policy: sandbox },
  });
  const codex = parseCodexUsage(
    jsonl([
      context("on-request", { type: "read-only" }),
      context("never", { type: "danger-full-access" }),
    ]),
    null,
  );
  expect(codex.permissionMode).toBe("never/danger-full-access");
  expect(parseCodexUsage(jsonl([context(undefined, { granular: {} })]), null).permissionMode).toBe(
    "default/granular",
  );
  const assistant = (id: string, fields: object) => ({
    id,
    data: JSON.stringify({ role: "assistant", tokens: { input: 1, output: 1 }, ...fields }),
  });
  expect(
    parseOpenCodeUsage([
      assistant("m1", { agent: "build", mode: "build" }),
      assistant("m2", { agent: "plan", mode: "plan" }),
      { id: "m3", data: "not json" },
    ]).permissionMode,
  ).toBe("plan");
  expect(parseOpenCodeUsage([assistant("m1", { mode: "build" })]).permissionMode).toBe("build");
  expect(parseOpenCodeUsage([assistant("m1", {})]).permissionMode).toBeNull();
});

test("should not keep the transcript alive through the parsed permission mode", () => {
  const kept = Array.from(
    { length: 10 },
    () =>
      parseClaudeUsage(`${"x".repeat(20 * 2 ** 20)}\n{"permissionMode":"bypassPermissions"}`)
        .permissionMode,
  );
  Bun.gc(true);
  expect(kept[0]).toBe("bypassPermissions");
  expect(heapStats().extraMemorySize).toBeLessThan(100 * 2 ** 20);
});
