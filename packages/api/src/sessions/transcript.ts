import { statSync } from "node:fs";
import { codexExploration, codexToolFailed, fileToolKind, toolOrigin } from "@orcai/core/chat";
import { z } from "zod";
import { GeminiSession, geminiText } from "./gemini.js";
import { parsePiSession, piText } from "./pi.js";

export type TranscriptBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "tool_use";
      name: string;
      input: string;
      id?: string;
      result?: string;
      isError?: boolean;
    }
  | { type: "tool_result"; text: string; forId?: string; isError?: boolean };

export type TranscriptTurn = {
  index: number;
  outcome?: "interrupted" | "failed" | "completed";
  role: "user" | "assistant" | "tool" | "system" | "compaction";
  time: string | null;
  model?: string;
  blocks: TranscriptBlock[];
};

export type TranscriptPage = {
  total: number;
  offset: number;
  turns: TranscriptTurn[];
  matches: number[];
};

export const MAX_TRANSCRIPT_BYTES = 150 * 1024 * 1024;
const TEXT_MAX = 20_000;
const TOOL_INPUT_MAX = 2_000;
const TOOL_RESULT_MAX = 4_000;

const cut = (text: string, max: number) =>
  text.length > max
    ? `${JSON.parse(JSON.stringify(text.slice(0, max)))}\n… [${text.length - max} more characters]`
    : text;

async function* jsonLines(content: string): AsyncGenerator<Record<string, unknown>> {
  const parse = (line: string) => {
    if (!line.trim()) return null;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  // Large JSONL transcripts can contain millions of lines. Keep only the current slice.
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf("\n", start);
    const end = newline < 0 ? content.length : newline;
    const parsed = parse(content.slice(start, end));
    start = end + 1;
    if (parsed) yield parsed;
  }
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function toolInput(name: unknown, value: unknown): string {
  const input = stringify(value);
  if (input.length <= TOOL_INPUT_MAX) return input;
  // Partial JSON loses the entire diff. Keep complete, bounded edits only.
  if (input.length <= TEXT_MAX && typeof name === "string") {
    const { key, mcp } = toolOrigin(name);
    // Bound the line diff as well as length when many short lines are replaced.
    if (!mcp && fileToolKind(key) && (input.match(/\\n|\n/g)?.length ?? 0) <= 512) return input;
  }
  return cut(input, TOOL_INPUT_MAX);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : ((b as { text?: string }).text ?? "")))
      .filter(Boolean)
      .join("\n");
  }
  return stringify(content);
}

type RawBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  id?: string;
  tool_use_id?: string;
  is_error?: boolean;
};

function anthropicBlocks(content: unknown, textMax: number): TranscriptBlock[] {
  if (typeof content === "string") return [{ type: "text", text: cut(content, textMax) }];
  if (!Array.isArray(content)) return [];
  const out: TranscriptBlock[] = [];
  for (const raw of content as RawBlock[]) {
    if (raw.type === "text" && raw.text) out.push({ type: "text", text: cut(raw.text, textMax) });
    else if (raw.type === "thinking" && raw.thinking)
      out.push({ type: "thinking", text: cut(raw.thinking, textMax) });
    else if (raw.type === "tool_use")
      out.push({
        type: "tool_use",
        name: raw.name ?? "tool",
        input: toolInput(raw.name, raw.input),
        ...(raw.id ? { id: raw.id } : {}),
      });
    else if (raw.type === "tool_result")
      out.push({
        type: "tool_result",
        text: cut(resultText(raw.content), TOOL_RESULT_MAX),
        ...(raw.is_error === true ? { isError: true } : {}),
        ...(raw.tool_use_id ? { forId: raw.tool_use_id } : {}),
      });
  }
  return out;
}

const isSystemText = (text: string) =>
  /^\s*<(system-reminder|command-|local-command|environment_context|user_instructions)/.test(
    text,
  ) || /^\s*<([a-z][\w-]*)[\s>][\s\S]*<\/\1>\s*$/.test(text);
type Draft =
  | { terminal: NonNullable<TranscriptTurn["outcome"]> }
  | (Omit<TranscriptTurn, "index" | "outcome"> & { key?: string });

async function* claudeTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  for await (const line of jsonLines(content)) {
    const type = line.type;
    if ((type !== "user" && type !== "assistant") || line.isMeta) continue;
    const message = line.message as { id?: string; model?: unknown; content?: unknown } | undefined;
    const blocks = anthropicBlocks(message?.content, textMax);
    if (blocks.length === 0) continue;
    const time = (line.timestamp as string | undefined) ?? null;
    if (type === "user" && line.isCompactSummary === true) {
      yield { role: "compaction", time, blocks };
      continue;
    }
    if (type === "assistant") {
      const rawModel = typeof message?.model === "string" ? message.model.trim() : "";
      const model = rawModel && rawModel !== "<synthetic>" ? rawModel : undefined;
      yield {
        role: "assistant",
        time,
        ...(model ? { model } : {}),
        blocks,
        ...(message?.id ? { key: message.id } : {}),
      };
      continue;
    }
    const onlyResults = blocks.every((b) => b.type === "tool_result");
    const systemish = blocks.every((b) => b.type === "text" && isSystemText(b.text));
    yield {
      role: onlyResults ? "tool" : systemish ? "system" : "user",
      time,
      blocks,
    };
  }
}

async function* codexTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  let index = 0;
  let start = 0;
  let codeMode = false;
  let pending:
    | {
        time: string | null;
        block: ToolUse;
        completedItems: number;
        reads: Map<string, ToolUse>;
      }
    | undefined;
  for await (const line of jsonLines(content)) {
    const p = line.payload as Record<string, unknown> | undefined;
    if (index++ === 0 && line.type === "session_meta")
      start = Number(p?.subagent_history_start_ordinal) || 0;
    if (index <= start || !p) continue;
    // Code-mode rollouts nest command records inside an exec call with a different ID.
    // Keep unknown or mixed work under the wrapper, and pair each native read with its own output.
    if (codeMode && line.type === "event_msg" && p.type === "item_completed") {
      const item = p.item as Record<string, unknown> | undefined;
      if (pending) pending.completedItems++;
      if (item?.type === "CommandExecution") {
        const action = codexExploration(item.parsed_cmd);
        if (
          action &&
          action.input.length <= TOOL_INPUT_MAX &&
          typeof item.id === "string" &&
          item.id
        ) {
          const read: ToolUse = {
            type: "tool_use",
            id: item.id,
            ...action,
            ...(codexToolFailed(item.status, item.exit_code) ? { isError: true } : {}),
            ...(typeof item.aggregated_output === "string"
              ? { result: cut(item.aggregated_output, TOOL_RESULT_MAX) }
              : {}),
          };
          if (pending) pending.reads.set(item.id, read);
          // A background command may complete after the wrapper returned.
          else if (read.result !== undefined)
            yield {
              role: "assistant",
              time: typeof line.timestamp === "string" ? line.timestamp : null,
              blocks: [read],
            };
        }
      }
    }
    const aborted = line.type === "event_msg" && p.type === "turn_aborted";
    if (line.type !== "response_item" && !aborted) continue;
    if (pending) {
      const { time, block, completedItems, reads } = pending;
      pending = undefined;
      const matched = p.type === "custom_tool_call_output" && p.call_id === block.id;
      const native = [...reads.values()];
      if (matched && completedItems === 1 && native[0] && native[0].result === undefined) {
        block.name = native[0].name;
        block.input = native[0].input;
        if (native[0].isError) block.isError = true;
        yield { role: "assistant", time, blocks: [block] };
      } else {
        const complete = native.filter((tool) => tool.result !== undefined);
        if (matched && completedItems > 0 && complete.length === completedItems) {
          yield { role: "assistant", time, blocks: complete };
          continue;
        }
        yield { role: "assistant", time, blocks: [block, ...complete] };
      }
    }
    if (aborted) {
      yield { terminal: "interrupted" };
      continue;
    }
    const time = (line.timestamp as string | undefined) ?? null;
    const kind = String(p.type ?? "");
    if (kind === "message") {
      const role = p.role === "assistant" ? "assistant" : p.role === "user" ? "user" : null;
      if (!role) continue;
      const text = ((p.content as { text?: string }[] | undefined) ?? [])
        .map((b) => b.text ?? "")
        .filter(Boolean)
        .join("\n");
      if (!text) continue;
      yield {
        role: role === "user" && isSystemText(text) ? "system" : role,
        time,
        blocks: [{ type: "text", text: cut(text, textMax) }],
      };
    } else if (kind === "reasoning") {
      const summary = ((p.summary as { text?: string }[] | undefined) ?? [])
        .map((b) => b.text ?? "")
        .filter(Boolean)
        .join("\n");
      if (summary)
        yield {
          role: "assistant",
          time,
          blocks: [{ type: "thinking", text: cut(summary, textMax) }],
        };
    } else if (kind.endsWith("_call_output")) {
      const out = (p.output as { output?: unknown } | string | undefined) ?? "";
      const text =
        typeof out === "string" ? out : resultText((out as { output?: unknown }).output ?? out);
      yield {
        role: "tool",
        time,
        blocks: [
          {
            type: "tool_result",
            text: cut(text, TOOL_RESULT_MAX),
            ...(p.call_id ? { forId: String(p.call_id) } : {}),
          },
        ],
      };
    } else if (kind.endsWith("_call")) {
      const block = {
        type: "tool_use" as const,
        name: String(p.name ?? kind),
        input: toolInput(p.name, p.arguments ?? p.action ?? p.input ?? ""),
        ...(p.call_id ? { id: String(p.call_id) } : {}),
      };
      if (kind === "custom_tool_call" && block.name === "exec" && block.id) {
        codeMode = true;
        pending = { time, block, completedItems: 0, reads: new Map() };
      } else yield { role: "assistant", time, blocks: [block] };
    }
  }
  if (pending) yield { role: "assistant", time: pending.time, blocks: [pending.block] };
}

function stripCursorWrappers(text: string): string {
  const query = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  return (query?.[1] ?? text).replace(/<timestamp>[\s\S]*?<\/timestamp>\s*/g, "").trim();
}

async function* cursorTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  for await (const line of jsonLines(content)) {
    if (line.role !== "user" && line.role !== "assistant") continue;
    const message = line.message as { content?: unknown } | undefined;
    const blocks = anthropicBlocks(message?.content, textMax).map((b) =>
      b.type === "text" && line.role === "user" ? { ...b, text: stripCursorWrappers(b.text) } : b,
    );
    if (blocks.length === 0) continue;
    const onlyResults = blocks.every((b) => b.type === "tool_result");
    yield {
      role: onlyResults ? "tool" : line.role,
      time: typeof line.timestamp === "string" ? line.timestamp : null,
      blocks,
    };
  }
}

async function* geminiTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    yield* cursorTurns(content, textMax);
    return;
  }
  const result = GeminiSession.safeParse(parsed);
  if (!result.success) {
    yield* cursorTurns(content, textMax);
    return;
  }
  const data = result.data;
  for (const message of data.messages) {
    const blocks: TranscriptBlock[] = [];
    const text = geminiText(message.content);
    if (text) blocks.push({ type: "text", text: cut(text, textMax) });
    for (const tool of message.toolCalls ?? []) {
      blocks.push({
        type: "tool_use",
        id: tool.id,
        name: tool.name,
        input: toolInput(tool.name, tool.args),
        ...(tool.result != null
          ? {
              result: cut(geminiText(tool.result) || stringify(tool.result), TOOL_RESULT_MAX),
            }
          : {}),
      });
    }
    if (blocks.length)
      yield {
        role: message.type === "user" ? "user" : message.type === "gemini" ? "assistant" : "system",
        time: message.timestamp ?? null,
        blocks,
      };
  }
}

type OpenCodePart = {
  type?: string;
  text?: string;
  synthetic?: boolean;
  tool?: string;
  callID?: string;
  status?: string;
  reason?: string;
  summary?: string;
  error?: unknown;
  state?: {
    status?: string;
    input?: unknown;
    output?: unknown;
    content?: unknown;
    error?: unknown;
  };
};

function openCodeError(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; type?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.type === "string" && record.type.trim()) return record.type.trim();
  }
  return "";
}

async function* opencodeTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  for await (const line of jsonLines(content)) {
    const message = (line.message ?? {}) as {
      role?: string;
      outcome?: unknown;
      error?: { name?: unknown };
    };
    if (message.role === "idle") {
      const outcome = message.outcome;
      if (outcome === "interrupted" || outcome === "failed" || outcome === "succeeded")
        yield { terminal: outcome === "succeeded" ? "completed" : outcome };
      continue;
    }
    const parts = Array.isArray(line.parts) ? (line.parts as OpenCodePart[]) : [];
    const blocks: TranscriptBlock[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "compaction") {
        const summary = typeof part.summary === "string" ? part.summary.trim() : "";
        if (part.status === "failed") {
          const error = openCodeError(part.error);
          blocks.push({
            type: "text",
            text: error ? `Compaction failed: ${error}` : "Compaction failed.",
          });
        } else if (part.status === "running")
          blocks.push({ type: "text", text: "Compacting context…" });
        else if (summary) blocks.push({ type: "text", text: cut(summary, textMax) });
      } else if (part.type === "text" && part.text && !part.synthetic)
        blocks.push({ type: "text", text: cut(part.text, textMax) });
      else if (part.type === "reasoning" && part.text)
        blocks.push({ type: "thinking", text: cut(part.text, textMax) });
      else if (part.type === "tool") {
        const { output, content, error, status } = part.state ?? {};
        const failed = status === "error" || (status == null && error != null);
        const result = output ?? content;
        const outputText = resultText(result ?? "");
        const reason = failed ? openCodeError(error) : "";
        const text =
          reason && !outputText.includes(reason)
            ? [reason, outputText].filter(Boolean).join("\n")
            : outputText;
        blocks.push({
          type: "tool_use",
          name: part.tool ?? "tool",
          input: toolInput(part.tool, part.state?.input ?? ""),
          ...(part.callID ? { id: part.callID } : {}),
          ...(failed ? { isError: true } : {}),
          ...(result != null || failed ? { result: cut(text, TOOL_RESULT_MAX) } : {}),
        });
      }
    }
    if (blocks.length) {
      yield {
        role:
          message.role === "user"
            ? "user"
            : message.role === "assistant"
              ? "assistant"
              : message.role === "compaction"
                ? "compaction"
                : message.role === "shell"
                  ? "tool"
                  : "system",
        time: typeof line.time === "number" ? new Date(line.time).toISOString() : null,
        blocks,
      };
    }
    if (message.role === "assistant" && message.error?.name === "MessageAbortedError")
      yield { terminal: "interrupted" };
  }
}

async function* piTurns(content: string, textMax: number): AsyncGenerator<Draft> {
  const session = parsePiSession(content);
  if (!session) return;
  const blockSchema = z.object({
    type: z.string(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    arguments: z.unknown().optional(),
  });
  for (const entry of session.messages) {
    const message = entry.message;
    if (!["user", "assistant", "toolResult"].includes(message.role)) continue;
    const blocks: TranscriptBlock[] = [];
    if (message.role === "toolResult") {
      blocks.push({
        type: "tool_result",
        text: cut(piText(message.content), TOOL_RESULT_MAX),
        ...(message.isError === true ? { isError: true } : {}),
        ...(message.toolCallId ? { forId: message.toolCallId } : {}),
      });
    } else if (typeof message.content === "string") {
      blocks.push({ type: "text", text: cut(message.content, textMax) });
    } else if (Array.isArray(message.content)) {
      for (const raw of message.content) {
        const parsed = blockSchema.safeParse(raw);
        if (!parsed.success) continue;
        const block = parsed.data;
        if (block.type === "text" && block.text)
          blocks.push({ type: "text", text: cut(block.text, textMax) });
        else if (block.type === "thinking" && block.thinking)
          blocks.push({ type: "thinking", text: cut(block.thinking, textMax) });
        else if (block.type === "toolCall" && block.id && block.name)
          blocks.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: toolInput(block.name, block.arguments),
          });
        else if (block.type === "image") blocks.push({ type: "text", text: "[Image]" });
      }
    }
    if (blocks.length)
      yield {
        role:
          message.role === "toolResult" ? "tool" : message.role === "user" ? "user" : "assistant",
        time: entry.timestamp,
        blocks,
      };
  }
}

const readers: Record<string, (content: string, textMax: number) => AsyncGenerator<Draft>> = {
  pi: piTurns,
  claude: claudeTurns,
  codex: codexTurns,
  cursor: cursorTurns,
  "cursor-agent": cursorTurns,
  gemini: geminiTurns,
  opencode: opencodeTurns,
};

export const hasTranscriptReader = (backend: string) => Object.hasOwn(readers, backend);

type ToolUse = Extract<TranscriptBlock, { type: "tool_use" }>;

function pairToolCalls(turns: TranscriptTurn[]): TranscriptTurn[] {
  const calls = new Map<string, ToolUse>();
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type === "tool_use" && block.id) calls.set(block.id, block);
    }
  }
  for (const turn of turns) {
    if (turn.role !== "tool") continue;
    turn.blocks = turn.blocks.filter((block) => {
      const call = block.type === "tool_result" && block.forId ? calls.get(block.forId) : undefined;
      if (!call || block.type !== "tool_result") return true;
      call.result = block.text;
      if (block.isError) call.isError = true;
      return false;
    });
  }
  return turns.filter((turn) => turn.blocks.length > 0).map((turn, index) => ({ ...turn, index }));
}

// Bound both source text and object count. Large files remain pageable on demand.
const PARSE_CACHE_SIZE = 4;
const MAX_CACHED_CODE_UNITS = 2 * 1024 * 1024;
const MAX_CACHED_BLOCKS = 10_000;
const parseCache = new Map<string, { stamp: string; turns: TranscriptTurn[] }>();

export async function parseTranscriptContent(
  content: string,
  backend: string,
  cacheKey: string,
  stamp: string,
  textMax = TEXT_MAX,
): Promise<TranscriptTurn[]> {
  const reader = readers[backend];
  if (!reader) throw new Error(`No transcript reader for ${backend}`);
  const cached = parseCache.get(cacheKey);
  if (cached?.stamp === stamp) return cached.turns;

  const turns: TranscriptTurn[] = [];
  let lastKey: string | undefined;
  let answer: TranscriptTurn | undefined;
  for await (const draft of reader(content, textMax)) {
    // Terminal events can follow paired tool output and system notices.
    if ("terminal" in draft) {
      if (answer) answer.outcome = draft.terminal;
      continue;
    }
    const prev = turns[turns.length - 1];
    if (draft.key && prev && lastKey === draft.key && prev.role === "assistant") {
      prev.blocks.push(...draft.blocks);
      if (draft.model && !prev.model) prev.model = draft.model;
    } else {
      turns.push({
        index: turns.length,
        role: draft.role,
        time: draft.time,
        ...(draft.model ? { model: draft.model } : {}),
        blocks: [...draft.blocks],
      });
      if (draft.role === "assistant") answer = turns.at(-1);
      if (draft.role === "user") answer = undefined;
      lastKey = draft.key;
    }
  }
  const paired = pairToolCalls(turns);
  parseCache.delete(cacheKey);
  if (
    content.length > MAX_CACHED_CODE_UNITS ||
    paired.reduce((count, turn) => count + turn.blocks.length, 0) > MAX_CACHED_BLOCKS
  )
    return paired;
  parseCache.set(cacheKey, { stamp, turns: paired });
  if (parseCache.size > PARSE_CACHE_SIZE) {
    parseCache.delete(parseCache.keys().next().value as string);
  }
  return paired;
}

async function parseTranscript(path: string, backend: string): Promise<TranscriptTurn[]> {
  const stat = statSync(path);
  if (stat.size > MAX_TRANSCRIPT_BYTES) throw new Error("Transcript is too large to render");
  return parseTranscriptContent(
    await Bun.file(path).text(),
    backend,
    path,
    `${stat.mtimeMs}:${stat.size}`,
  );
}

function transcriptPage(
  turns: TranscriptTurn[],
  opts: { offset?: number; limit?: number; q?: string | undefined },
): TranscriptPage {
  const needle = opts.q?.trim().toLowerCase();
  const matches: number[] = [];
  if (needle) {
    for (const turn of turns) {
      const text = turn.blocks
        .map((block) =>
          block.type === "tool_use"
            ? `${block.name} ${block.input} ${block.result ?? ""}`
            : block.text,
        )
        .join("\n")
        .toLowerCase();
      if (text.includes(needle)) matches.push(turn.index);
    }
  }
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  return {
    total: turns.length,
    offset,
    turns: turns.slice(offset, offset + limit),
    matches,
  };
}

// The viewer requests successive pages. Keep at most one oversized parse during
// that transfer, then release it on the last page or if the reader goes away.
let paging:
  | {
      key: string;
      stamp: string;
      turns: TranscriptTurn[];
      expiry: ReturnType<typeof setTimeout>;
    }
  | undefined;

function releasePaging(): void {
  clearTimeout(paging?.expiry);
  paging = undefined;
}

export async function readTranscriptBytes(
  bytes: Uint8Array,
  backend: string,
  cacheKey: string,
  opts: { offset?: number; limit?: number; q?: string | undefined } = {},
): Promise<TranscriptPage> {
  const stamp = transcriptStamp(bytes, backend);
  const turns =
    paging?.key === cacheKey && paging.stamp === stamp
      ? paging.turns
      : await parseBytes(bytes, backend, cacheKey, stamp);
  const page = transcriptPage(turns, opts);
  if (paging?.key === cacheKey) releasePaging();
  if (page.offset + page.turns.length < page.total && parseCache.get(cacheKey)?.turns !== turns) {
    releasePaging();
    const expiry = setTimeout(releasePaging, 3000);
    expiry.unref();
    paging = { key: cacheKey, stamp, turns, expiry };
  }
  return page;
}

function transcriptStamp(bytes: Uint8Array, backend: string): string {
  if (bytes.byteLength > MAX_TRANSCRIPT_BYTES) throw new Error("Transcript is too large to render");
  return `${backend}:${bytes.byteLength}:${Bun.hash(bytes)}`;
}

export async function parseTranscriptBytes(
  bytes: Uint8Array,
  backend: string,
  cacheKey: string,
  { fullText = false }: { fullText?: boolean } = {},
): Promise<TranscriptTurn[]> {
  const stamp = transcriptStamp(bytes, backend);
  if (!fullText) return parseBytes(bytes, backend, cacheKey, stamp);
  return parseBytes(bytes, backend, `${cacheKey}:full`, stamp, Number.POSITIVE_INFINITY);
}

async function parseBytes(
  bytes: Uint8Array,
  backend: string,
  cacheKey: string,
  stamp: string,
  textMax?: number,
): Promise<TranscriptTurn[]> {
  const cached = parseCache.get(cacheKey);
  if (cached?.stamp === stamp) return cached.turns;
  return parseTranscriptContent(new TextDecoder().decode(bytes), backend, cacheKey, stamp, textMax);
}

export async function readTranscript(
  path: string,
  backend: string,
  opts: { offset?: number; limit?: number; q?: string | undefined } = {},
): Promise<TranscriptPage> {
  return transcriptPage(await parseTranscript(path, backend), opts);
}
