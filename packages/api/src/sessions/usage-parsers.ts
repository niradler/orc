import {
  ClaudeLimitSchema,
  claudeBillingState,
  claudeUsageTier,
  type UsageTier,
} from "@orcai/core/usage";
export type UsageEventInput = {
  billing?: string | null;
  tier?: UsageTier;
  key: string;
  ts: number;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  otherTokens: number;
  estimated: boolean;
};

export type ParsedUsage = {
  source?: "lifetime";
  events: UsageEventInput[];
  tokens: number;
  model: string | null;
  permissionMode?: string | null;
};

type Json = Record<string, unknown>;

function count(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function timestamp(value: unknown, fallback: number): number {
  const parsed =
    typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null;
}

export function eventTotal(event: UsageEventInput): number {
  return (
    event.inputTokens +
    event.outputTokens +
    event.cacheReadTokens +
    event.cacheWriteTokens +
    event.reasoningTokens +
    event.otherTokens
  );
}

function finish(events: UsageEventInput[], fallbackModel: string | null): ParsedUsage {
  const unique = new Map<string, UsageEventInput>();
  for (const event of events) {
    if (eventTotal(event) <= 0) continue;
    unique.set(event.key, event);
  }
  const kept = [...unique.values()].sort((a, b) => a.ts - b.ts);
  return {
    events: kept,
    tokens: kept.reduce((sum, event) => sum + eventTotal(event), 0),
    model: [...kept].reverse().find((event) => event.model)?.model ?? fallbackModel,
  };
}

/**
 * A whole-session total as one estimated request, for sources that only expose a
 * lifetime count. Sessions keep reporting usage instead of staying unindexable.
 */
export function lifetimeUsage(
  tokens: number,
  ts: number,
  model: string | null = null,
): ParsedUsage {
  const total = count(tokens);
  if (total <= 0) return { events: [], tokens: 0, model, source: "lifetime" };
  return {
    source: "lifetime",
    events: [
      {
        key: "session",
        ts,
        model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        otherTokens: total,
        estimated: true,
      },
    ],
    tokens: total,
    model,
  };
}

function emptyEvent(key: string, ts: number): UsageEventInput {
  return {
    key,
    ts,
    model: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    otherTokens: 0,
    estimated: false,
  };
}

export type ClaudeUsageScanner = {
  line(line: string, fallbackTs: number): void;
  result(): ParsedUsage;
};

export function claudeUsageScanner(): ClaudeUsageScanner {
  const events = new Map<string, UsageEventInput>();
  let billing: string | null = null;
  let resetsAt = Infinity;
  let model: string | null = null;
  let permissionMode: string | null = null;
  let index = 0;
  return {
    line(line, fallbackTs) {
      index += 1;
      const mode = line.lastIndexOf('"permissionMode":"');
      if (mode !== -1) permissionMode = claudePermissionMode(line, mode);
      if (!line.includes('"usage"') && !line.includes('"rate_limit_event"')) return;
      let parsed: Json;
      try {
        parsed = JSON.parse(line) as Json;
      } catch {
        return;
      }
      if (parsed.type === "rate_limit_event") {
        const limit = ClaudeLimitSchema.safeParse(parsed.rate_limit_info);
        resetsAt =
          limit.success && limit.data.resetsAt !== undefined
            ? limit.data.resetsAt * 1000
            : Infinity;
        billing = limit.success ? claudeBillingState(limit.data) : null;
        return;
      }
      const message = parsed.message as Json | undefined;
      const usage = message?.usage as Json | undefined;
      if (parsed.type !== "assistant" || !message || !usage || message.model === "<synthetic>")
        return;
      const messageId = text(message.id);
      const requestId = text(parsed.requestId);
      const id = requestId
        ? JSON.stringify([messageId, requestId])
        : (messageId ?? `claude-${index}`);
      const previous = events.get(id);
      const outputDetails = usage.output_tokens_details as Json | undefined;
      const reasoning = Math.max(
        previous?.reasoningTokens ?? 0,
        count(outputDetails?.thinking_tokens),
      );
      const output = Math.max(
        (previous?.outputTokens ?? 0) + (previous?.reasoningTokens ?? 0),
        count(usage.output_tokens),
      );
      const event = emptyEvent(id, previous?.ts ?? timestamp(parsed.timestamp, fallbackTs));
      event.model = text(message.model) ?? previous?.model ?? null;
      event.inputTokens = Math.max(previous?.inputTokens ?? 0, count(usage.input_tokens));
      event.outputTokens = Math.max(0, output - reasoning);
      event.reasoningTokens = Math.min(output, reasoning);
      event.cacheReadTokens = Math.max(
        previous?.cacheReadTokens ?? 0,
        count(usage.cache_read_input_tokens),
      );
      event.cacheWriteTokens = Math.max(
        previous?.cacheWriteTokens ?? 0,
        count(usage.cache_creation_input_tokens),
      );
      if (event.ts >= resetsAt) billing = null;
      event.billing = previous ? (previous.billing ?? null) : billing;
      event.tier = claudeUsageTier(
        usage.speed ?? previous?.tier,
        event.inputTokens + event.cacheReadTokens + event.cacheWriteTokens,
      );
      model = event.model ?? model;
      events.set(id, event);
    },
    result: () => ({ ...finish([...events.values()], model), permissionMode }),
  };
}

/** Claude stores one usage record per assistant message in the transcript JSONL. */
export function parseClaudeUsage(content: string, fallbackTs = 0): ParsedUsage {
  const scanner = claudeUsageScanner();
  for (const line of content.split("\n")) scanner.line(line, fallbackTs);
  return scanner.result();
}

function claudePermissionMode(line: string, index: number): string | null {
  const end = line.indexOf('"', index + 18);
  if (end === -1) return null;
  try {
    return text(JSON.parse(line.slice(index + 17, end + 1)));
  } catch {
    return null;
  }
}

function codexEvent(
  usage: Json,
  key: string,
  ts: number,
  model: string | null,
  includesReasoning: boolean,
): UsageEventInput {
  const event = emptyEvent(key, ts);
  const input = count(usage.input_tokens);
  const cached = Math.min(input, count(usage.cached_input_tokens));
  const cacheWrite = Math.min(input - cached, count(usage.cache_write_input_tokens));
  const output = count(usage.output_tokens);
  const reasoning = count(usage.reasoning_output_tokens);
  event.model = model;
  event.inputTokens = input - cached - cacheWrite;
  event.cacheReadTokens = cached;
  event.cacheWriteTokens = cacheWrite;
  event.outputTokens = includesReasoning ? Math.max(0, output - reasoning) : output;
  event.reasoningTokens = includesReasoning ? Math.min(output, reasoning) : reasoning;
  const reported = count(usage.total_tokens);
  const split = eventTotal(event);
  if (reported > split) event.otherTokens = reported - split;
  return event;
}

/**
 * Codex records per-turn usage as `token_count` events. `last_token_usage` is that
 * turn's delta; cached input is inside `input_tokens`, and with reasoning enabled
 * `output_tokens` includes `reasoning_output_tokens`.
 */
export function parseCodexUsage(
  content: string,
  expectedTokens: number | null,
  fallbackTs = 0,
): ParsedUsage {
  const events: UsageEventInput[] = [];
  let model: string | null = null;
  let permissionMode: string | null = null;
  let index = 0;
  let previousCumulative: string | null = null;
  const seenEvents = new Set<string>();
  let turnEvents: UsageEventInput[] = [];
  let requestEvents: UsageEventInput[] = [];
  const flush = () => {
    events.push(...(requestEvents.length ? requestEvents : turnEvents));
    turnEvents = [];
    requestEvents = [];
  };
  for (const line of content.split("\n")) {
    index += 1;
    if (
      !line.includes('"model"') &&
      !line.includes('"token_count"') &&
      !line.includes('"token_usage_record"')
    )
      continue;
    let parsed: Json;
    try {
      parsed = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const payload = parsed.payload as Json | undefined;
    if (parsed.type === "session_meta" || parsed.type === "turn_context") {
      if (parsed.type === "turn_context") flush();
      const settings = payload?.settings as Json | undefined;
      model = text(payload?.model) ?? text(settings?.model) ?? model;
      const sandbox = payload?.sandbox_policy as Json | string | undefined;
      const scope =
        typeof sandbox === "string"
          ? sandbox
          : (text(sandbox?.type) ?? Object.keys(sandbox ?? {})[0]);
      if (scope) permissionMode = `${text(payload?.approval_policy) ?? "default"}/${scope}`;
      continue;
    }
    if (parsed.type === "token_usage_record") {
      const usage = payload?.usage as Json | undefined;
      const id = text(payload?.response_id);
      if (usage && id)
        requestEvents.push(
          codexEvent(usage, `request:${id}`, timestamp(parsed.timestamp, fallbackTs), model, true),
        );
      continue;
    }
    if (parsed.type !== "event_msg" || payload?.type !== "token_count") continue;
    const info = payload.info as Json | undefined;
    const last = info?.last_token_usage as Json | undefined;
    if (!last) continue;
    const cumulative = info?.total_token_usage as Json | undefined;
    const fields = [
      "input_tokens",
      "cached_input_tokens",
      "cache_write_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
    ];
    const signature = JSON.stringify(fields.map((field) => count(last[field])));
    const current = cumulative
      ? JSON.stringify(fields.map((field) => count(cumulative[field])))
      : null;
    const identity = JSON.stringify([parsed.timestamp ?? index, signature, current]);
    if (seenEvents.has(identity)) continue;
    seenEvents.add(identity);
    if (cumulative) {
      if (current === previousCumulative) continue;
      previousCumulative = current;
    }
    turnEvents.push(
      codexEvent(
        last,
        `codex-${index}`,
        timestamp(parsed.timestamp, fallbackTs),
        model,
        info?.last_usage_includes_reasoning !== false,
      ),
    );
  }
  flush();
  const parsed: ParsedUsage = { ...finish(events, model), permissionMode };
  const expected = count(expectedTokens);
  if (!parsed.events.length && expected > 0) {
    return { ...lifetimeUsage(expected, fallbackTs || Date.now()), model, permissionMode };
  }
  if (expected > parsed.tokens) {
    const remainder = emptyEvent("remainder", fallbackTs || Date.now());
    remainder.otherTokens = expected - parsed.tokens;
    remainder.estimated = true;
    parsed.events.push(remainder);
    parsed.tokens = expected;
  }
  return parsed;
}

type PiEntry = {
  id?: unknown;
  timestamp?: unknown;
  message?:
    | {
        role?: unknown;
        model?: unknown;
        timestamp?: unknown;
        usage?:
          | {
              input?: unknown;
              output?: unknown;
              cacheRead?: unknown;
              cacheWrite?: unknown;
              reasoning?: unknown;
              totalTokens?: unknown;
            }
          | undefined;
      }
    | undefined;
};

/** Pi reports usage on each assistant message in the active branch. */
export function parsePiUsage(entries: readonly PiEntry[], fallbackTs = 0): ParsedUsage {
  const events: UsageEventInput[] = [];
  let model: string | null = null;
  let index = 0;
  for (const entry of entries) {
    index += 1;
    const message = entry.message;
    if (message?.role !== "assistant" || !message.usage) continue;
    const usage = message.usage;
    const event = emptyEvent(
      text(entry.id) ?? `pi-${index}`,
      timestamp(entry.timestamp, timestamp(message.timestamp, fallbackTs)),
    );
    event.model = text(message.model);
    event.inputTokens = count(usage.input);
    event.outputTokens = count(usage.output);
    event.cacheReadTokens = count(usage.cacheRead);
    event.cacheWriteTokens = count(usage.cacheWrite);
    event.reasoningTokens = count(usage.reasoning);
    const reported = count(usage.totalTokens);
    const split = eventTotal(event);
    if (reported > split) event.otherTokens = reported - split;
    model = event.model ?? model;
    events.push(event);
  }
  return finish(events, model);
}

/** Gemini exposes a single per-message total, not an input/output split. */
export function parseGeminiUsage(
  messages: readonly {
    timestamp?: string | undefined;
    tokens?: { total: number } | null | undefined;
  }[],
  fallbackTs = 0,
): ParsedUsage {
  const events: UsageEventInput[] = [];
  messages.forEach((message, index) => {
    const total = count(message.tokens?.total);
    if (total <= 0) return;
    const event = emptyEvent(`gemini-${index}`, timestamp(message.timestamp, fallbackTs));
    event.otherTokens = total;
    event.estimated = true;
    events.push(event);
  });
  return finish(events, null);
}

export type OpenCodeMessageRow = {
  id: string;
  data: string;
  time_created?: number | null;
};

/** OpenCode 2.2+ keeps per-assistant usage and model inline in `session_message.data`. */
export function parseOpenCodeUsage(rows: readonly OpenCodeMessageRow[]): ParsedUsage {
  const events: UsageEventInput[] = [];
  let model: string | null = null;
  let permissionMode: string | null = null;
  for (const row of rows) {
    let data: Json;
    try {
      data = JSON.parse(row.data) as Json;
    } catch {
      continue;
    }
    permissionMode = text(data.agent) ?? text(data.mode) ?? permissionMode;
    const tokens = data.tokens as Json | undefined;
    if (!tokens) continue;
    const cache = tokens.cache as Json | undefined;
    const modelInfo = data.model as Json | undefined;
    const provider = text(modelInfo?.providerID) ?? text(data.providerID);
    const id =
      text(modelInfo?.id) ?? text(modelInfo?.modelID) ?? text(data.modelID) ?? text(data.model);
    const time = data.time as Json | undefined;
    const event = emptyEvent(row.id, timestamp(time?.created, row.time_created ?? 0));
    event.model = id ? (provider ? `${provider}/${id}` : id) : null;
    event.inputTokens = count(tokens.input);
    event.outputTokens = count(tokens.output);
    event.reasoningTokens = count(tokens.reasoning);
    event.cacheReadTokens = count(cache?.read);
    event.cacheWriteTokens = count(cache?.write);
    model = event.model ?? model;
    events.push(event);
  }
  return { ...finish(events, model), permissionMode };
}
