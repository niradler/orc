import { OrcError } from "@orcai/core/errors";
import type { HostRuntime } from "@orcai/core/exec-host";
import type { CacheTokenUsage, SessionCacheUsage } from "@orcai/core/usage";
import { claudeUsageTier, type UsageTier } from "@orcai/core/usage";
import { z } from "zod";
import { parsePiSession } from "./pi.js";
import { readTranscriptFile } from "./transcript-source.js";
import { parseOpenCodeUsage } from "./usage-parsers.js";

const Count = z.number().int().nonnegative();
const ClaudeUsage = z.object({
  speed: z.unknown().optional(),
  input_tokens: Count,
  output_tokens: Count.optional(),
  cache_read_input_tokens: Count,
  cache_creation_input_tokens: Count,
  cache_creation: z
    .object({
      ephemeral_5m_input_tokens: Count.optional(),
      ephemeral_1h_input_tokens: Count.optional(),
    })
    .optional(),
  output_tokens_details: z
    .object({
      thinking_tokens: Count.optional(),
    })
    .optional(),
});
const CodexUsage = z
  .object({
    input_tokens: Count,
    cached_input_tokens: Count,
    cache_write_input_tokens: Count.optional(),
    output_tokens: Count.optional(),
    reasoning_output_tokens: Count.optional(),
    total_tokens: Count.optional(),
  })
  .refine(
    (value) =>
      value.cached_input_tokens + (value.cache_write_input_tokens ?? 0) <= value.input_tokens,
  );

export type SessionRequestUsage = {
  tier?: UsageTier;
  recorded_at: string | null;
  ts: number | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  estimated: boolean;
};

export type SessionUsageDetail = {
  cache: SessionCacheUsage;
  requests: SessionRequestUsage[];
};

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

/** Only a provider that recorded this literal reason is trusted; timing is never a substitute. */
function recordedTrigger(value: unknown): "manual" | "auto" | null {
  return value === "manual" || value === "auto" ? value : null;
}

function parsedObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return object(value);
  try {
    return object(JSON.parse(value));
  } catch {
    return {};
  }
}

function codexTokens(value: z.infer<typeof CodexUsage>): CacheTokenUsage {
  return {
    input_tokens: value.input_tokens,
    cached_input_tokens: value.cached_input_tokens,
    cache_write_tokens: value.cache_write_input_tokens ?? null,
  };
}

export async function loadSessionUsageDetail(
  runtime: Pick<HostRuntime, "isFile" | "readFile"> & Partial<Pick<HostRuntime, "sqliteQuery">>,
  backend: string,
  path: string,
  externalId: string | null = null,
): Promise<SessionUsageDetail> {
  try {
    if (!(await runtime.isFile(path))) return emptySessionUsageDetail();
    if (backend === "opencode") {
      if (!externalId || !runtime.sqliteQuery) return emptySessionUsageDetail();
      return await readOpenCodeUsageDetail(
        runtime as Pick<HostRuntime, "sqliteQuery">,
        path,
        externalId,
      );
    }
    return readSessionUsageDetail(backend, await readTranscriptFile(runtime, path));
  } catch {
    throw new OrcError("Session cache usage could not be read", "CACHE_UNAVAILABLE", 503);
  }
}

export async function loadSessionCacheUsage(
  runtime: Pick<HostRuntime, "isFile" | "readFile"> & Partial<Pick<HostRuntime, "sqliteQuery">>,
  backend: string,
  path: string,
  externalId: string | null = null,
): Promise<SessionCacheUsage> {
  return (await loadSessionUsageDetail(runtime, backend, path, externalId)).cache;
}

export function emptySessionUsageDetail(): SessionUsageDetail {
  return {
    cache: emptySessionCacheUsage(),
    requests: [],
  };
}

export function emptySessionCacheUsage(): SessionCacheUsage {
  return {
    latest: null,
    totals: null,
    output_tokens: null,
    requests: null,
    compactions: null,
    timeline: null,
  };
}

type CachePoint = {
  recorded_at: string | null;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  context_tokens?: number;
};

function recordCachePoint(
  result: SessionCacheUsage,
  timeline: NonNullable<SessionCacheUsage["timeline"]>,
  point: CachePoint,
): void {
  const tokens: CacheTokenUsage = {
    input_tokens: point.input_tokens,
    cached_input_tokens: point.cached_input_tokens,
    cache_write_tokens: point.cache_write_tokens,
  };
  if (
    !result.latest ||
    !point.recorded_at ||
    !result.latest.recorded_at ||
    point.recorded_at >= result.latest.recorded_at
  )
    result.latest = {
      ...tokens,
      recorded_at: point.recorded_at,
      may_be_cold_after: null,
      context_tokens: point.context_tokens ?? point.input_tokens,
      context_window: null,
    };
  const totals = result.totals ?? {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
  };
  totals.input_tokens += tokens.input_tokens;
  totals.cached_input_tokens += tokens.cached_input_tokens;
  totals.cache_write_tokens =
    totals.cache_write_tokens !== null && tokens.cache_write_tokens !== null
      ? totals.cache_write_tokens + tokens.cache_write_tokens
      : null;
  result.totals = totals;
  result.output_tokens = (result.output_tokens ?? 0) + (point.output_tokens ?? 0);
  result.requests = (result.requests ?? 0) + 1;
  timeline.push({
    request: timeline.length + 1,
    recorded_at: point.recorded_at,
    context_tokens: point.context_tokens ?? point.input_tokens,
    cached_input_tokens: point.cached_input_tokens,
    output_tokens: point.output_tokens,
  });
}

/** Pi records per-assistant usage on the active branch and context edits for compaction. */
function readPiUsageDetail(bytes: Uint8Array): SessionUsageDetail {
  const result = emptySessionCacheUsage();
  const requests: SessionRequestUsage[] = [];
  let parsed: ReturnType<typeof parsePiSession>;
  try {
    parsed = parsePiSession(new TextDecoder().decode(bytes));
  } catch {
    return { cache: result, requests };
  }
  if (!parsed) return { cache: result, requests };
  const contextByEntry = parsed.branch.map((entry) => {
    const usage = entry.type === "message" ? entry.message?.usage : undefined;
    if (!usage) return null;
    return (
      Math.round(usage.input ?? 0) +
      Math.round(usage.cacheRead ?? 0) +
      Math.round(usage.cacheWrite ?? 0)
    );
  });
  const neighborContext = (index: number, step: -1 | 1): number | null => {
    for (let at = index + step; at >= 0 && at < contextByEntry.length; at += step) {
      const value = contextByEntry[at];
      if (value !== null && value !== undefined) return value;
    }
    return null;
  };
  const compactions: NonNullable<SessionCacheUsage["compactions"]> = [];
  for (const [index, entry] of parsed.branch.entries()) {
    if (entry.type !== "context_edit") continue;
    // Pi's context edits record what changed, never why, so the trigger stays unknown.
    compactions.push({
      recorded_at: timestamp(entry.timestamp),
      pre_tokens: neighborContext(index, -1),
      post_tokens: neighborContext(index, 1),
      trigger: null,
    });
  }
  result.compactions = compactions;
  const timeline: NonNullable<SessionCacheUsage["timeline"]> = [];
  for (const entry of parsed.messages) {
    const usage = entry.message?.usage;
    if (entry.message?.role !== "assistant" || !usage) continue;
    const cached = Math.round(usage.cacheRead ?? 0);
    const writes = Math.round(usage.cacheWrite ?? 0);
    const input = Math.round(usage.input ?? 0);
    const output = Math.round(usage.output ?? 0);
    const reasoning = Math.round(usage.reasoning ?? 0);
    const recordedAt = timestamp(entry.timestamp);
    recordCachePoint(result, timeline, {
      recorded_at: recordedAt,
      input_tokens: input + cached + writes,
      cached_input_tokens: cached,
      cache_write_tokens: writes,
      output_tokens: usage.output ?? null,
    });
    const total = input + output + cached + writes + reasoning;
    if (total > 0) {
      requests.push({
        recorded_at: recordedAt,
        ts: recordedAt ? Date.parse(recordedAt) : null,
        model:
          typeof entry.message.model === "string" && entry.message.model.trim()
            ? entry.message.model.trim()
            : null,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cached,
        cache_write_tokens: writes,
        reasoning_tokens: reasoning,
        total_tokens: total,
        estimated: false,
      });
    }
  }
  if (timeline.length) result.timeline = downsample(timeline);
  return { cache: result, requests };
}

type OpenCodeUsageRow = { id: string; data: string; time_created: number };

async function openCodeRows<T extends object>(
  runtime: Pick<HostRuntime, "sqliteQuery">,
  path: string,
  sql: string,
): Promise<T[]> {
  try {
    return await runtime.sqliteQuery<T>(path, sql);
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error)))
      return [];
    throw error;
  }
}

/** OpenCode keeps per-request usage in its local database rather than the transcript file. */
async function readOpenCodeUsageDetail(
  runtime: Pick<HostRuntime, "sqliteQuery">,
  path: string,
  sessionId: string,
): Promise<SessionUsageDetail> {
  const result = emptySessionCacheUsage();
  const requests: SessionRequestUsage[] = [];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return { cache: result, requests };
  const current = await openCodeRows<OpenCodeUsageRow & { type: string }>(
    runtime,
    path,
    `SELECT id, type, data, time_created FROM session_message WHERE session_id = '${sessionId}' AND type IN ('assistant', 'compaction') ORDER BY seq`,
  );
  let rows: OpenCodeUsageRow[];
  let compactions: {
    index: number;
    id: string;
    time: number;
    trigger: "manual" | "auto" | null;
  }[];
  if (current.length) {
    rows = current;
    compactions = current.flatMap((row, index) => {
      if (row.type !== "compaction") return [];
      const data = parsedObject(row.data);
      return [
        {
          index,
          id: row.id,
          time: row.time_created,
          trigger: recordedTrigger(data.reason ?? data.trigger),
        },
      ];
    });
  } else {
    rows = (
      await openCodeRows<OpenCodeUsageRow & { role: string | null }>(
        runtime,
        path,
        `SELECT id, json_extract(data, '$.role') AS role, data, time_created FROM message WHERE session_id = '${sessionId}' ORDER BY time_created`,
      )
    ).filter((row) => row.role === "assistant");
    compactions = [];
  }
  if (!rows.length) return { cache: result, requests };
  const usage = parseOpenCodeUsage(rows);
  const timeline: NonNullable<SessionCacheUsage["timeline"]> = [];
  for (const event of usage.events) {
    const recordedAt = event.ts > 0 ? new Date(event.ts).toISOString() : null;
    recordCachePoint(result, timeline, {
      recorded_at: recordedAt,
      input_tokens: event.inputTokens + event.cacheReadTokens + event.cacheWriteTokens,
      cached_input_tokens: event.cacheReadTokens,
      cache_write_tokens: event.cacheWriteTokens,
      output_tokens: event.outputTokens,
      context_tokens:
        event.inputTokens +
        event.outputTokens +
        event.reasoningTokens +
        event.cacheReadTokens +
        event.cacheWriteTokens,
    });
    const total =
      event.inputTokens +
      event.outputTokens +
      event.cacheReadTokens +
      event.cacheWriteTokens +
      event.reasoningTokens;
    if (total > 0) {
      requests.push({
        recorded_at: recordedAt,
        ts: event.ts > 0 ? event.ts : null,
        model: event.model,
        input_tokens: event.inputTokens,
        output_tokens: event.outputTokens,
        cache_read_tokens: event.cacheReadTokens,
        cache_write_tokens: event.cacheWriteTokens,
        reasoning_tokens: event.reasoningTokens,
        total_tokens: total,
        estimated: event.estimated,
      });
    }
  }
  const eventContext = new Map(
    usage.events.map((event) => [
      event.key,
      event.inputTokens +
        event.outputTokens +
        event.reasoningTokens +
        event.cacheReadTokens +
        event.cacheWriteTokens,
    ]),
  );
  const compactionIds = new Set(compactions.map((entry) => entry.id));
  const contextByRow = rows.map((row) =>
    compactionIds.has(row.id) ? null : (eventContext.get(row.id) ?? null),
  );
  const neighborContext = (index: number, step: -1 | 1) => {
    for (let at = index + step; at >= 0 && at < contextByRow.length; at += step) {
      const value = contextByRow[at];
      if (value !== null && value !== undefined) return value;
    }
    return null;
  };
  result.compactions = compactions.map((entry) => ({
    recorded_at:
      Number.isFinite(entry.time) && entry.time > 0 ? new Date(entry.time).toISOString() : null,
    pre_tokens: neighborContext(entry.index, -1),
    post_tokens: neighborContext(entry.index, 1),
    trigger: entry.trigger,
  }));
  if (timeline.length) result.timeline = downsample(timeline);
  return { cache: result, requests };
}

const TIMELINE_POINTS = 200;

function downsample<T extends { context_tokens: number }>(points: T[]): T[] {
  if (points.length <= TIMELINE_POINTS) return points;
  const size = points.length / TIMELINE_POINTS;
  return Array.from({ length: TIMELINE_POINTS }, (_, bucket) =>
    points
      .slice(Math.floor(bucket * size), Math.floor((bucket + 1) * size))
      .reduce((peak, point) => (point.context_tokens > peak.context_tokens ? point : peak)),
  );
}

function modelText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function readSessionUsageDetail(backend: string, bytes: Uint8Array): SessionUsageDetail {
  if (backend === "pi") return readPiUsageDetail(bytes);
  const result = emptySessionCacheUsage();
  const requests: SessionRequestUsage[] = [];
  if (backend !== "claude" && backend !== "codex") return { cache: result, requests };
  const compactions: NonNullable<SessionCacheUsage["compactions"]> = [];
  const timeline: NonNullable<SessionCacheUsage["timeline"]> = [];
  let codexTotal: number | null = null;
  let codexModel: string | null = null;
  let codexSegment = 0;
  let codexWindow: number | null = null;
  result.compactions = compactions;
  const codexCompactedAt: number[] = [];
  const codexSegmentsUseRecords: boolean[] = [];
  const codexResponses = new Set<string>();
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (backend === "codex") {
    let hasRecord = false;
    for (const line of lines) {
      if (!line.includes('"turn_context"') && !line.includes('"token_usage_record"')) continue;
      let row: Record<string, unknown>;
      try {
        row = object(JSON.parse(line));
      } catch {
        continue;
      }
      if (row.type === "turn_context") {
        codexSegmentsUseRecords.push(hasRecord);
        hasRecord = false;
      } else if (row.type === "token_usage_record") {
        hasRecord = true;
      }
    }
    codexSegmentsUseRecords.push(hasRecord);
  }
  const seen = new Set<string>();
  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = object(JSON.parse(line));
    } catch {
      continue;
    }
    const recordedAt = timestamp(row.timestamp);
    if (backend === "claude") {
      if (row.type === "system" && row.subtype === "compact_boundary") {
        const meta = object(row.compactMetadata);
        const tokens = (value: unknown) => {
          const parsed = Count.safeParse(value);
          return parsed.success ? parsed.data : null;
        };
        compactions.push({
          recorded_at: recordedAt,
          pre_tokens: tokens(meta.preTokens),
          post_tokens: tokens(meta.postTokens),
          trigger: recordedTrigger(meta.trigger),
        });
        continue;
      }
      if (row.type !== "assistant") continue;
      const message = object(row.message);
      if (message.model === "<synthetic>") continue;
      const usage = ClaudeUsage.safeParse(message.usage);
      if (!usage.success || (typeof message.id === "string" && seen.has(message.id))) continue;
      if (typeof message.id === "string") seen.add(message.id);
      const value = usage.data;
      const writes = value.cache_creation_input_tokens ?? 0;
      const tokens: CacheTokenUsage = {
        input_tokens: value.input_tokens + value.cache_read_input_tokens + writes,
        cached_input_tokens: value.cache_read_input_tokens,
        cache_write_tokens: value.cache_creation_input_tokens ?? null,
      };
      let lifetime = 0;
      if ((value.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) lifetime = 3600;
      else if ((value.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0) lifetime = 300;
      const mayBeColdAfter =
        lifetime && recordedAt
          ? new Date(Date.parse(recordedAt) + lifetime * 1000).toISOString()
          : null;
      if (
        !result.latest ||
        !recordedAt ||
        !result.latest.recorded_at ||
        recordedAt >= result.latest.recorded_at
      )
        result.latest = {
          ...tokens,
          recorded_at: recordedAt,
          may_be_cold_after: mayBeColdAfter,
          context_tokens: tokens.input_tokens,
          context_window: null,
        };
      const totals = result.totals ?? {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
      };
      totals.input_tokens += tokens.input_tokens;
      totals.cached_input_tokens += tokens.cached_input_tokens;
      totals.cache_write_tokens =
        totals.cache_write_tokens !== null && tokens.cache_write_tokens !== null
          ? totals.cache_write_tokens + tokens.cache_write_tokens
          : null;
      result.totals = totals;
      result.output_tokens = (result.output_tokens ?? 0) + (value.output_tokens ?? 0);
      result.requests = (result.requests ?? 0) + 1;
      timeline.push({
        request: timeline.length + 1,
        recorded_at: recordedAt,
        context_tokens: tokens.input_tokens,
        cached_input_tokens: tokens.cached_input_tokens,
        output_tokens: value.output_tokens ?? null,
      });
      const rawOutput = value.output_tokens ?? 0;
      const reasoning = Math.min(rawOutput, value.output_tokens_details?.thinking_tokens ?? 0);
      const output = Math.max(0, rawOutput - reasoning);
      const total =
        value.input_tokens + output + value.cache_read_input_tokens + writes + reasoning;
      if (total > 0) {
        requests.push({
          recorded_at: recordedAt,
          ts: recordedAt ? Date.parse(recordedAt) : null,
          model: modelText(message.model),
          tier: claudeUsageTier(value.speed, tokens.input_tokens),
          input_tokens: value.input_tokens,
          output_tokens: output,
          cache_read_tokens: value.cache_read_input_tokens,
          cache_write_tokens: writes,
          reasoning_tokens: reasoning,
          total_tokens: total,
          estimated: false,
        });
      }
    } else {
      const payload = object(row.payload);
      if (row.type === "session_meta" || row.type === "turn_context") {
        if (row.type === "turn_context") codexSegment += 1;
        const settings = object(payload.settings);
        codexModel = modelText(payload.model) ?? modelText(settings.model) ?? codexModel;
        continue;
      }
      if (row.type === "compacted") {
        compactions.push({
          recorded_at: recordedAt,
          pre_tokens: timeline.at(-1)?.context_tokens ?? null,
          post_tokens: null,
          trigger: null,
        });
        codexCompactedAt.push(timeline.length);
        continue;
      }
      const useRecords = codexSegmentsUseRecords[codexSegment] === true;
      if (row.type === "token_usage_record") {
        const id = modelText(payload.response_id);
        const usage = CodexUsage.safeParse(payload.usage);
        if (!id || !usage.success || codexResponses.has(id)) continue;
        codexResponses.add(id);
        const cached = usage.data.cached_input_tokens;
        const writes = usage.data.cache_write_input_tokens ?? 0;
        const input = usage.data.input_tokens;
        const freshInput = Math.max(0, input - cached - writes);
        const rawOutput = usage.data.output_tokens ?? 0;
        const rawReasoning = usage.data.reasoning_output_tokens ?? 0;
        const output = Math.max(0, rawOutput - rawReasoning);
        const reasoning = Math.min(rawOutput, rawReasoning);
        const reqTotal = freshInput + output + cached + writes + reasoning;
        const context = usage.data.total_tokens ?? input;
        timeline.push({
          request: timeline.length + 1,
          recorded_at: recordedAt,
          context_tokens: context,
          cached_input_tokens: cached,
          output_tokens: usage.data.output_tokens ?? null,
        });
        if (reqTotal > 0) {
          requests.push({
            recorded_at: recordedAt,
            ts: recordedAt ? Date.parse(recordedAt) : null,
            model: codexModel,
            input_tokens: freshInput,
            output_tokens: output,
            cache_read_tokens: cached,
            cache_write_tokens: writes,
            reasoning_tokens: reasoning,
            total_tokens: reqTotal,
            estimated: false,
          });
        }
        const totals = result.totals ?? {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
        };
        totals.input_tokens += input;
        totals.cached_input_tokens += cached;
        totals.cache_write_tokens =
          totals.cache_write_tokens !== null ? totals.cache_write_tokens + writes : null;
        result.totals = totals;
        result.output_tokens = (result.output_tokens ?? 0) + rawOutput;
        if (
          !result.latest ||
          !recordedAt ||
          !result.latest.recorded_at ||
          recordedAt >= result.latest.recorded_at
        ) {
          result.latest = {
            input_tokens: input,
            cached_input_tokens: cached,
            cache_write_tokens: usage.data.cache_write_input_tokens ?? null,
            recorded_at: recordedAt,
            may_be_cold_after: null,
            context_tokens: context,
            context_window: codexWindow,
          };
        }
        continue;
      }
      if (row.type !== "event_msg" || payload.type !== "token_count") continue;
      const info = object(payload.info);
      const window = Count.positive().safeParse(info.model_context_window);
      if (window.success) {
        codexWindow = window.data;
        if (result.latest) result.latest.context_window = codexWindow;
      }
      if (useRecords) continue;
      const latest = CodexUsage.safeParse(info.last_token_usage);
      if (!latest.success || latest.data.input_tokens === 0) continue;
      const totals = CodexUsage.safeParse(info.total_token_usage);
      const total = totals.success ? totals.data.input_tokens : null;
      const context = latest.data.total_tokens ?? latest.data.input_tokens;
      if (total === null || total !== codexTotal) {
        timeline.push({
          request: timeline.length + 1,
          recorded_at: recordedAt,
          context_tokens: context,
          cached_input_tokens: latest.data.cached_input_tokens,
          output_tokens: latest.data.output_tokens ?? null,
        });
        const cached = latest.data.cached_input_tokens;
        const writes = latest.data.cache_write_input_tokens ?? 0;
        const freshInput = Math.max(0, latest.data.input_tokens - cached - writes);
        const rawOutput = latest.data.output_tokens ?? 0;
        const rawReasoning = latest.data.reasoning_output_tokens ?? 0;
        const includesReasoning = info.last_usage_includes_reasoning !== false;
        const output = includesReasoning ? Math.max(0, rawOutput - rawReasoning) : rawOutput;
        const reasoning = includesReasoning ? Math.min(rawOutput, rawReasoning) : rawReasoning;
        const reqTotal = freshInput + output + cached + writes + reasoning;
        if (reqTotal > 0) {
          requests.push({
            recorded_at: recordedAt,
            ts: recordedAt ? Date.parse(recordedAt) : null,
            model: codexModel,
            input_tokens: freshInput,
            output_tokens: output,
            cache_read_tokens: cached,
            cache_write_tokens: writes,
            reasoning_tokens: reasoning,
            total_tokens: reqTotal,
            estimated: false,
          });
        }
      }
      codexTotal = total;
      if (
        !result.latest ||
        !recordedAt ||
        !result.latest.recorded_at ||
        recordedAt >= result.latest.recorded_at
      ) {
        result.latest = {
          ...codexTokens(latest.data),
          recorded_at: recordedAt,
          may_be_cold_after: null,
          context_tokens: context,
          context_window: window.success ? window.data : null,
        };
        result.totals = totals.success ? codexTokens(totals.data) : null;
        result.output_tokens = totals.success ? (totals.data.output_tokens ?? null) : null;
      }
    }
  }
  codexCompactedAt.forEach((at, index) => {
    const compaction = compactions[index];
    if (compaction) compaction.post_tokens = timeline[at]?.context_tokens ?? null;
  });
  if (timeline.length) {
    result.requests ??= timeline.length;
    result.timeline = downsample(timeline);
  }
  return { cache: result, requests };
}

export function readSessionCacheUsage(backend: string, bytes: Uint8Array): SessionCacheUsage {
  return readSessionUsageDetail(backend, bytes).cache;
}
