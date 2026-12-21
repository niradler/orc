import { type HostRuntime, hostRuntime, LOCAL_HOST, probeHost } from "@orcai/core/exec-host";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { z } from "zod";
import { activityAdvanced, oneLine, statusFromMtime } from "./common.js";
import type { SessionAdapter, SessionRecord } from "./types.js";
import { parseOpenCodeUsage } from "./usage-parsers.js";

const SESSION_LIMIT = 500;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const SessionRow = z.object({
  id: z.string().regex(SESSION_ID),
  parent_id: z.string().nullish(),
  directory: z.string().nullish(),
  title: z.string().nullish(),
  model: z.string().nullish(),
  time_created: z.number().finite(),
  time_updated: z.number().finite(),
  tokens_input: z.number().nullish(),
  tokens_output: z.number().nullish(),
  tokens_reasoning: z.number().nullish(),
  tokens_cache_read: z.number().nullish(),
  tokens_cache_write: z.number().nullish(),
});

const SESSION_COLUMNS =
  "id, parent_id, directory, title, model, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write";
const LEGACY_SESSION_COLUMNS =
  "id, parent_id, directory, title, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning";

/** Queries a table that may not exist in this OpenCode version's database. */
async function queryTable<T extends object>(
  runtime: HostRuntime,
  path: string,
  sql: string,
): Promise<T[]> {
  try {
    return await runtime.sqliteQuery<T>(path, sql);
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return [];
    throw error;
  }
}

function openCodeModel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const model = JSON.parse(raw) as { id?: string; modelID?: string; providerID?: string };
    const id = model.id ?? model.modelID;
    if (!id) return null;
    return model.providerID ? `${model.providerID}/${id}` : id;
  } catch {
    return null;
  }
}

async function openCodeArchivedIds(
  runtime: HostRuntime,
  path: string,
  table: "session" | "session_v2",
): Promise<string[]> {
  try {
    const rows = await runtime.sqliteQuery<{ id: string }>(
      path,
      `SELECT id FROM ${table} WHERE time_archived IS NOT NULL`,
    );
    return rows.map((row) => row.id);
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error)))
      return [];
    throw error;
  }
}

async function openCodeRunningSessions(
  runtime: HostRuntime,
  path: string,
  ids: string[],
): Promise<Map<string, boolean>> {
  if (!ids.length) return new Map();
  const list = ids.map((id) => `'${id}'`).join(",");
  try {
    const rows = await runtime.sqliteQuery<{
      id: string;
      time_busy: number | null;
      time_idle: number | null;
    }>(path, `SELECT id, time_busy, time_idle FROM session_v2 WHERE id IN (${list})`);
    return new Map(
      rows.map((row) => [
        row.id,
        typeof row.time_busy === "number" &&
          row.time_busy > (typeof row.time_idle === "number" ? row.time_idle : -1),
      ]),
    );
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error)))
      return new Map();
    throw error;
  }
}

/** Older OpenCode versions lack model/cache columns; fall back to the shared subset. */
async function sessionRows(
  runtime: HostRuntime,
  path: string,
  table: "session" | "session_v2",
  tail: string,
): Promise<Record<string, unknown>[]> {
  try {
    return await queryTable<Record<string, unknown>>(
      runtime,
      path,
      `SELECT ${SESSION_COLUMNS} FROM ${table} ${tail}`,
    );
  } catch (error) {
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error)))
      throw error;
    return queryTable<Record<string, unknown>>(
      runtime,
      path,
      `SELECT ${LEGACY_SESSION_COLUMNS} FROM ${table} ${tail}`,
    );
  }
}

export async function opencodeSessionUpdated(
  runtime: HostRuntime,
  dbPath: string,
  sessionId: string,
): Promise<number | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const where = `WHERE id = '${sessionId}'`;
  const rows = [
    ...(await queryTable<{ time_updated: number }>(
      runtime,
      dbPath,
      `SELECT time_updated FROM session_v2 ${where}`,
    )),
    ...(await queryTable<{ time_updated: number }>(
      runtime,
      dbPath,
      `SELECT time_updated FROM session ${where}`,
    )),
  ];
  return rows.length ? Math.max(...rows.map((row) => row.time_updated)) : null;
}

export async function opencodeDbPath(runtime: HostRuntime): Promise<string> {
  const home = await runtime.home();
  const sep = runtime.host.kind === "ssh" || !home.includes("\\") ? "/" : "\\";
  const data =
    (runtime.host.kind === "ssh"
      ? (await probeHost(runtime.host)).dataHome
      : process.env.XDG_DATA_HOME) || [home, ".local", "share"].join(sep);
  return [data, "opencode", "opencode.db"].join(sep);
}

export function opencodeAdapter(
  dbPath: string | undefined = undefined,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): SessionAdapter {
  return {
    backend: "opencode",
    minIntervalMs: 30_000,
    async list(known) {
      const path = dbPath ?? (await opencodeDbPath(runtime));
      if (!(await runtime.isFile(path))) return [];
      // OpenCode 2.2+ keeps sessions in session_v2; the legacy session table
      // still holds conversations created before the migration, so read both.
      const tail = `WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ${SESSION_LIMIT}`;
      const childTail = `WHERE parent_id IS NOT NULL ORDER BY time_updated DESC LIMIT ${SESSION_LIMIT}`;
      const archived = new Set([
        ...(await openCodeArchivedIds(runtime, path, "session_v2")),
        ...(await openCodeArchivedIds(runtime, path, "session")),
      ]);
      const current = (await sessionRows(runtime, path, "session_v2", tail)).filter(
        (row) => !archived.has(String(row.id)),
      );
      const legacy = (await sessionRows(runtime, path, "session", tail)).filter(
        (row) => !archived.has(String(row.id)),
      );
      const parents = new Set([...current, ...legacy].map((row) => row.id));
      const candidates = [
        ...(await sessionRows(runtime, path, "session_v2", childTail)),
        ...(await sessionRows(runtime, path, "session", childTail)),
      ].filter((row) => !archived.has(String(row.id)));
      const children: typeof candidates = [];
      for (let grew = true; grew; ) {
        grew = false;
        for (const row of candidates)
          if (!parents.has(row.id) && parents.has(row.parent_id)) {
            children.push(row);
            parents.add(row.id);
            grew = true;
          }
      }
      const since = Date.now() - 86_400_000;
      const asking = new Set(
        [
          ...(await queryTable<{ session_id: string }>(
            runtime,
            path,
            `SELECT DISTINCT session_id FROM part WHERE session_id IN (SELECT id FROM session WHERE time_updated > ${since}) AND json_extract(data, '$.type') = 'tool' AND json_extract(data, '$.tool') = 'question' AND json_extract(data, '$.state.status') IN ('pending', 'running')`,
          )),
          ...(await queryTable<{ session_id: string }>(
            runtime,
            path,
            `SELECT DISTINCT m.session_id FROM session_message m, json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END, '$.content') c WHERE m.session_id IN (SELECT id FROM session_v2 WHERE time_updated > ${since}) AND json_extract(c.value, '$.type') = 'tool' AND coalesce(json_extract(c.value, '$.name'), json_extract(c.value, '$.tool')) = 'question' AND json_extract(c.value, '$.state.status') IN ('pending', 'running')`,
          )),
          ...(await queryTable<{ session_id: string }>(
            runtime,
            path,
            `SELECT DISTINCT session_id FROM session_part WHERE session_id IN (SELECT id FROM session_v2 WHERE time_updated > ${since}) AND json_valid(data) AND json_extract(data, '$.type') = 'tool' AND coalesce(json_extract(data, '$.name'), json_extract(data, '$.tool')) = 'question' AND json_extract(data, '$.state.status') IN ('pending', 'running')`,
          )),
        ].map((row) => row.session_id),
      );
      const seen = new Set<string>();
      const parsedRows: z.infer<typeof SessionRow>[] = [];
      for (const raw of [...current, ...legacy, ...children]) {
        const parsed = SessionRow.safeParse(raw);
        if (!parsed.success || seen.has(parsed.data.id)) continue;
        seen.add(parsed.data.id);
        parsedRows.push(parsed.data);
      }
      // A failed session/new before its first turn leaves an untitled, empty
      // row behind. It is not a conversation and must not show up as a raw id.
      const untitled = parsedRows.filter((row) => !row.title?.trim());
      if (untitled.length) {
        const ids = untitled.map((row) => `'${row.id}'`).join(",");
        const counts = new Map<string, number>();
        for (const table of ["session_message", "message"]) {
          const rows = await queryTable<{ session_id: string; n: number }>(
            runtime,
            path,
            `SELECT session_id, count(*) AS n FROM ${table} WHERE session_id IN (${ids}) GROUP BY session_id`,
          );
          for (const item of rows)
            counts.set(item.session_id, (counts.get(item.session_id) ?? 0) + item.n);
        }
        for (let index = parsedRows.length - 1; index >= 0; index--) {
          const row = parsedRows[index];
          if (row && !row.title?.trim() && !counts.get(row.id)) parsedRows.splice(index, 1);
        }
      }
      const running = await openCodeRunningSessions(
        runtime,
        path,
        parsedRows.map((row) => row.id),
      );
      const records: SessionRecord[] = [];
      for (const row of parsedRows) {
        const tokens =
          (row.tokens_input ?? 0) +
          (row.tokens_output ?? 0) +
          (row.tokens_reasoning ?? 0) +
          (row.tokens_cache_read ?? 0) +
          (row.tokens_cache_write ?? 0);
        const model = openCodeModel(row.model);
        const lifecycleRunning = running.get(row.id);
        const record: SessionRecord = {
          backend: "opencode",
          externalId: row.id,
          ...(row.parent_id ? { parentId: row.parent_id } : {}),
          title: oneLine(row.title || row.id, 120),
          cwd: row.directory || null,
          // Modern OpenCode tracks execution in time_busy/time_idle. Older
          // databases lack those columns, so recent writes remain the fallback.
          ...(asking.has(row.id)
            ? {
                status: "running",
                pendingHuman: true,
                waitingFor: { reason: "question", tool: null },
              }
            : {
                status:
                  lifecycleRunning === undefined
                    ? statusFromMtime(row.time_updated)
                    : lifecycleRunning
                      ? "running"
                      : "stopped",
                pendingHuman: false,
              }),
          createdAt: new Date(row.time_created),
          lastActivityAt: new Date(row.time_updated),
          transcriptPath: path,
          ...(model ? { model } : {}),
          tokensUsed: tokens || null,
        };
        const before = known.get(row.id);
        if (
          !before ||
          activityAdvanced(row.time_updated, before.lastActivityMs) ||
          before?.usageVersion !== USAGE_EVENT_VERSION
        ) {
          record.usage = async () => {
            const messages = await queryTable<{
              id: string;
              data: string;
              time_created: number;
            }>(
              runtime,
              path,
              // Compaction summaries are billed model requests with the same token
              // shape; excluding them undercounts the session's real consumption.
              `SELECT id, data, time_created FROM session_message WHERE session_id = '${row.id}' AND type IN ('assistant', 'compaction') ORDER BY seq`,
            );
            let usage = parseOpenCodeUsage(messages);
            if (!usage.events.length) {
              const legacyMessages = await queryTable<{
                id: string;
                data: string;
                time_created: number;
              }>(
                runtime,
                path,
                `SELECT id, data, time_created FROM message WHERE session_id = '${row.id}'`,
              );
              usage = parseOpenCodeUsage(
                legacyMessages.filter((message) => {
                  try {
                    return (JSON.parse(message.data) as { role?: string }).role === "assistant";
                  } catch {
                    return false;
                  }
                }),
              );
            }
            if (!usage.events.length && tokens > 0) {
              return {
                tokens,
                model,
                events: [
                  {
                    key: "session",
                    ts: row.time_updated,
                    model,
                    inputTokens: row.tokens_input ?? 0,
                    outputTokens: row.tokens_output ?? 0,
                    cacheReadTokens: row.tokens_cache_read ?? 0,
                    cacheWriteTokens: row.tokens_cache_write ?? 0,
                    reasoningTokens: row.tokens_reasoning ?? 0,
                    otherTokens: 0,
                    estimated: true,
                  },
                ],
              };
            }
            return usage;
          };
          record.usageVersion = USAGE_EVENT_VERSION;
        }
        records.push(record);
      }
      records.sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
      return records.slice(0, SESSION_LIMIT);
    },
  };
}

type PartRow = { mid: string; mt: number; mdata: string; pdata: string | null };
type MessageRow = { mid: string; mt: number; mtype: string; mdata: string };
type MessagePartRow = { mid: string; ordinal: number; pdata: string };

const BackgroundResult = z.object({
  metadata: z.object({
    source: z.literal("subagent"),
    childID: z.string().min(1),
    state: z.enum(["completed", "failed", "interrupted"]),
  }),
  text: z.string(),
});
function backgroundText(text: string) {
  return text
    .replace(/^<background-result\b[^>]*>/, "")
    .replace(/<\/background-result>\s*$/, "")
    .trim();
}
const BackgroundTool = z
  .object({
    metadata: z.object({ sessionID: z.string().min(1) }),
  })
  .passthrough();

function normalizeV2Part(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const part = raw as Record<string, unknown>;
  if (part.type !== "tool") return part;
  const callId = part.id ?? part.callID;
  return {
    type: "tool",
    tool: part.name ?? part.tool ?? "tool",
    ...(callId ? { callID: callId } : {}),
    ...(part.state !== undefined ? { state: part.state } : {}),
  };
}

function compactionPart(data: unknown): Record<string, unknown> {
  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  return {
    type: "compaction",
    ...(typeof record.status === "string" ? { status: record.status } : {}),
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

/** OpenCode 2.6+ records `!command` shell turns as their own message type. */
function shellPart(data: unknown): Record<string, unknown> {
  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const output =
    record.output && typeof record.output === "object"
      ? (record.output as { output?: unknown }).output
      : record.output;
  const failed =
    record.status === "timeout" ||
    record.status === "killed" ||
    (typeof record.exit === "number" && record.exit !== 0);
  return {
    type: "tool",
    tool: "shell",
    ...(typeof record.shellID === "string" ? { callID: record.shellID } : {}),
    state: {
      status: record.status === "running" ? "running" : failed ? "error" : "completed",
      input: { command: typeof record.command === "string" ? record.command : "" },
      ...(typeof output === "string" ? { output } : {}),
    },
  };
}

function sessionErrorText(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; type?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.type === "string" && record.type.trim()) return record.type.trim();
  }
  return "";
}

function modelRefText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const model = raw as { providerID?: unknown; id?: unknown };
  if (typeof model.id !== "string" || !model.id) return "";
  return typeof model.providerID === "string" && model.providerID
    ? `${model.providerID}/${model.id}`
    : model.id;
}

/** Session events OpenCode 2.6+ shows as transcript notices instead of model messages. */
function v2Notice(type: string, data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const description = typeof record.description === "string" ? record.description.trim() : "";
  if (type === "system") return description || "Instructions updated";
  if (type === "synthetic") return description || null;
  if (type === "skill") {
    const name = typeof record.name === "string" ? record.name.trim() : "";
    return name ? `Skill ${name}` : null;
  }
  if (type === "idle") {
    const error = sessionErrorText(record.error);
    return error ? `Error: ${error}` : null;
  }
  if (type === "agent-switched") {
    const agent = typeof record.agent === "string" ? record.agent : "";
    if (!agent) return null;
    const previous = typeof record.previous === "string" ? record.previous : "";
    return previous && previous !== agent
      ? `Switched agent from ${previous} to ${agent}`
      : `Switched agent to ${agent}`;
  }
  if (type === "model-switched") {
    const model = modelRefText(record.model);
    if (!model) return null;
    const previous = modelRefText(record.previous);
    return previous && previous !== model
      ? `Switched model from ${previous} to ${model}`
      : `Switched model to ${model}`;
  }
  if (type === "location-switched") {
    const location = record.location as { directory?: unknown } | undefined;
    const directory = typeof location?.directory === "string" ? location.directory : "";
    return directory ? `Moved to ${directory}` : null;
  }
  return null;
}

/** Normalizes an OpenCode 2.2+ message (inline parts) into the legacy part shapes. */
function v2Parts(data: unknown): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  if (!data || typeof data !== "object") return parts;
  const message = data as { text?: unknown; synthetic?: unknown; content?: unknown };
  if (typeof message.text === "string" && message.text)
    parts.push({
      type: "text",
      text: message.text,
      ...(message.synthetic === true ? { synthetic: true } : {}),
    });
  if (Array.isArray(message.content)) {
    for (const raw of message.content) {
      const part = normalizeV2Part(raw);
      if (part) parts.push(part);
    }
  }
  return parts;
}

function noticeLine(time: number, text: string): string {
  return JSON.stringify({
    time,
    message: { role: "system" },
    parts: [{ type: "text", text }],
  });
}

/** Serializes one session's messages and parts as JSON lines for the opencode transcript reader. */
export async function opencodeTranscriptBytes(
  runtime: HostRuntime,
  dbPath: string,
  sessionId: string,
): Promise<Uint8Array> {
  if (!SESSION_ID.test(sessionId)) throw new Error("Malformed OpenCode session id");
  // OpenCode 2.2+ stores whole messages in session_message. Newer releases keep
  // assistant parts in session_part and leave the inline content array empty;
  // older sessions keep messages and parts in separate tables.
  const messages = await queryTable<MessageRow>(
    runtime,
    dbPath,
    `SELECT m.id AS mid, m.time_created AS mt, m.type AS mtype, m.data AS mdata FROM session_message m WHERE m.session_id = '${sessionId}' ORDER BY m.seq`,
  );
  if (messages.length) {
    const storedParts = await queryTable<MessagePartRow>(
      runtime,
      dbPath,
      `SELECT message_id AS mid, ordinal, data AS pdata FROM session_part WHERE session_id = '${sessionId}' ORDER BY message_id, ordinal`,
    );
    const partsByMessage = new Map<string, Record<string, unknown>[]>();
    for (const row of storedParts) {
      const part = normalizeV2Part(safeJson(row.pdata));
      if (!part) continue;
      const list = partsByMessage.get(row.mid) ?? [];
      list.push(part);
      partsByMessage.set(row.mid, list);
    }
    // The launcher only reports that work started. The later synthetic message
    // carries the actual result and is otherwise omitted from chat history.
    const results = new Map<string, string>();
    const childResults = new Map<string, Map<string, string>>();
    for (const row of messages) {
      if (row.mtype !== "synthetic") continue;
      const result = BackgroundResult.safeParse(safeJson(row.mdata));
      if (!result.success) continue;
      const text = backgroundText(result.data.text);
      if (text) results.set(result.data.metadata.childID, text);
    }
    // OpenCode delivers a grandchild's result to its immediate parent only.
    // Follow native ownership rather than trusting IDs from tool text.
    if (results.size) {
      const nested = await queryTable<{ branch: string; data: string }>(
        runtime,
        dbPath,
        `WITH RECURSIVE children(id, branch) AS (
          SELECT id, id FROM session_v2 WHERE parent_id = '${sessionId}'
          UNION
          SELECT s.id, c.branch FROM session_v2 s JOIN children c ON s.parent_id = c.id
        )
        SELECT c.branch, m.data FROM children c
        JOIN session_message m ON m.session_id = c.id
        WHERE m.type = 'synthetic' ORDER BY m.time_created, m.seq`,
      );
      for (const row of nested) {
        const result = BackgroundResult.safeParse(safeJson(row.data));
        if (!result.success) continue;
        const text = backgroundText(result.data.text);
        if (!text) continue;
        const branch = childResults.get(row.branch) ?? new Map<string, string>();
        branch.set(result.data.metadata.childID, text);
        childResults.set(row.branch, branch);
      }
    }
    for (const parts of partsByMessage.values()) {
      for (const part of parts) {
        if (part.tool !== "subagent") continue;
        const state = BackgroundTool.safeParse(part.state);
        if (!state.success) continue;
        const output = results.get(state.data.metadata.sessionID);
        if (!output) continue;
        const nested = childResults.get(state.data.metadata.sessionID);
        part.state = {
          ...state.data,
          output: nested ? [...new Set([output, ...nested.values()])].join("\n\n") : output,
        };
      }
    }
    const v2Lines: string[] = [];
    const noticeTypes = new Set([
      "system",
      "synthetic",
      "skill",
      "idle",
      "agent-switched",
      "model-switched",
      "location-switched",
    ]);
    for (const row of messages) {
      const data = safeJson(row.mdata);
      if (row.mtype === "compaction") {
        v2Lines.push(
          JSON.stringify({
            time: row.mt,
            message: { role: "compaction" },
            parts: [compactionPart(data)],
          }),
        );
        continue;
      }
      if (row.mtype === "shell") {
        v2Lines.push(
          JSON.stringify({
            time: row.mt,
            message: { role: "shell" },
            parts: [shellPart(data)],
          }),
        );
        continue;
      }
      if (noticeTypes.has(row.mtype)) {
        if (row.mtype === "idle") {
          const outcome = (data as { outcome?: unknown } | null)?.outcome;
          if (outcome === "interrupted" || outcome === "failed" || outcome === "succeeded")
            v2Lines.push(
              JSON.stringify({ time: row.mt, message: { role: "idle", outcome }, parts: [] }),
            );
        }
        const notice = v2Notice(row.mtype, data);
        if (notice) v2Lines.push(noticeLine(row.mt, notice));
        continue;
      }
      const stored = partsByMessage.get(row.mid);
      const parts = stored?.length ? stored : v2Parts(data);
      const aborted =
        row.mtype === "assistant" &&
        (data as { error?: { type?: unknown } } | null)?.error?.type === "aborted";
      if (parts.length || aborted) {
        v2Lines.push(
          JSON.stringify({
            time: row.mt,
            message: {
              role: row.mtype,
              ...(aborted ? { error: { name: "MessageAbortedError" } } : {}),
            },
            parts,
          }),
        );
      }
      if (row.mtype !== "assistant" || !data || typeof data !== "object") continue;
      const record = data as { error?: unknown; retry?: { attempt?: unknown; error?: unknown } };
      if (record.retry && typeof record.retry === "object") {
        const attempt = typeof record.retry.attempt === "number" ? record.retry.attempt : null;
        const error = sessionErrorText(record.retry.error) || "retrying";
        v2Lines.push(noticeLine(row.mt, `Retry${attempt ? ` attempt ${attempt}` : ""}: ${error}`));
      } else if (record.error !== undefined) {
        const error = sessionErrorText(record.error);
        if (error === "Step interrupted") v2Lines.push(noticeLine(row.mt, "Interrupted"));
        else if (error) v2Lines.push(noticeLine(row.mt, `Error: ${error}`));
      }
    }
    return new TextEncoder().encode(v2Lines.join("\n"));
  }
  const rows = await queryTable<PartRow>(
    runtime,
    dbPath,
    `SELECT m.id AS mid, m.time_created AS mt, m.data AS mdata, p.data AS pdata FROM message m LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = '${sessionId}' ORDER BY m.time_created, m.id, p.time_created, p.id`,
  );
  const grouped: { id: string; time: number; message: unknown; parts: unknown[] }[] = [];
  for (const row of rows) {
    let current = grouped[grouped.length - 1];
    if (current?.id !== row.mid) {
      current = { id: row.mid, time: row.mt, message: safeJson(row.mdata), parts: [] };
      grouped.push(current);
    }
    if (row.pdata) current.parts.push(safeJson(row.pdata));
  }
  const lines = grouped.map(({ time, message, parts }) => JSON.stringify({ time, message, parts }));
  return new TextEncoder().encode(lines.join("\n"));
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
