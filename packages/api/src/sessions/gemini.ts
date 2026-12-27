import { join } from "node:path";
import { type HostRuntime, hostRuntime, LIST_FILES_LIMIT, LOCAL_HOST } from "@orcai/core/exec-host";
import { userHome } from "@orcai/core/home";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { z } from "zod";
import { activityAdvanced, droppedTranscripts, oneLine } from "./common.js";
import { FileIndex } from "./file-index.js";
import type { SessionAdapter, SessionRecord } from "./types.js";
import { type ParsedUsage, parseGeminiUsage } from "./usage-parsers.js";

export const GEMINI_TMP_DIR = join(userHome(), ".gemini", "tmp");
export const GeminiSession = z.object({
  sessionId: z.string().min(1),
  startTime: z.string().datetime(),
  lastUpdated: z.string().datetime(),
  summary: z.string().optional(),
  directories: z.array(z.string()).optional(),
  messages: z.array(
    z.object({
      type: z.string(),
      timestamp: z.string().optional(),
      content: z.unknown(),
      tokens: z.object({ total: z.number().nonnegative() }).nullish(),
      toolCalls: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            args: z.unknown(),
            result: z.unknown().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export function geminiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      typeof part === "string" ? [part] : part && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
}

export function geminiAdapter(
  root: string | undefined = undefined,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): SessionAdapter {
  const parsedFiles = new Map<
    string,
    { mtimeMs: number; size: number; value: { record: SessionRecord; usage: ParsedUsage } | null }
  >();
  const index = new FileIndex();
  return {
    backend: "gemini",
    minIntervalMs: 30_000,
    async list(known, changed) {
      const sessions = root ?? join(await runtime.home(), ".gemini", "tmp");
      const records: SessionRecord[] = [];
      const files = await index.list(runtime, sessions, changed);
      for (const file of files) {
        if (!file.path.endsWith(".json") || !file.path.split(/[\\/]/).pop()?.startsWith("session-"))
          continue;
        if (file.size > 50 * 1024 * 1024) continue;
        let cached = parsedFiles.get(file.path);
        if (cached?.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
          cached = { mtimeMs: file.mtimeMs, size: file.size, value: null };
          parsedFiles.set(file.path, cached);
          let content: unknown;
          try {
            content = JSON.parse(
              new TextDecoder().decode(await runtime.readFile(file.path, 50 * 1024 * 1024)),
            );
          } catch {
            parsedFiles.delete(file.path);
            continue;
          }
          const parsed = GeminiSession.safeParse(content);
          if (!parsed.success) continue;
          const data = parsed.data;
          const prompt = geminiText(
            data.messages.find((message) => message.type === "user")?.content,
          );
          const lastActivityAt = new Date(data.lastUpdated);
          const usage = parseGeminiUsage(data.messages, lastActivityAt.getTime());
          cached.value = {
            usage,
            record: {
              backend: "gemini",
              externalId: data.sessionId,
              title: oneLine(data.summary || prompt || data.sessionId, 120),
              summary: oneLine(prompt, 400) || null,
              cwd: data.directories?.[0] ?? null,
              status: "stopped",
              createdAt: new Date(data.startTime),
              lastActivityAt,
              transcriptPath: file.path,
              tokensUsed: usage.tokens || null,
            },
          };
        }
        if (!cached.value) continue;
        const { usage } = cached.value;
        const record: SessionRecord = { ...cached.value.record };
        const lastActivityAt = record.lastActivityAt;
        const before = known.get(record.externalId);
        if (
          !before ||
          activityAdvanced(lastActivityAt, before.lastActivityMs) ||
          before?.usageVersion !== USAGE_EVENT_VERSION
        ) {
          record.usage = async () => usage;
          record.usageVersion = USAGE_EVENT_VERSION;
        }
        records.push(record);
      }
      const listed = new Set(records.map((record) => record.externalId));
      const present = new Set(files.map((file) => file.path));
      for (const path of parsedFiles.keys()) if (!present.has(path)) parsedFiles.delete(path);
      for (const record of await droppedTranscripts(
        known,
        present,
        files.length < LIST_FILES_LIMIT,
        runtime,
      ))
        if (!listed.has(record.externalId)) records.push(record);
      return records;
    },
  };
}
