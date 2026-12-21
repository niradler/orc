import { isAbsolute, join, posix } from "node:path";
import { loadConfig } from "@orcai/core/config";
import { type HostRuntime, hostRuntime, LIST_FILES_LIMIT, LOCAL_HOST } from "@orcai/core/exec-host";
import { USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { z } from "zod";
import { activityAdvanced, droppedTranscripts, oneLine } from "./common.js";
import { FileIndex } from "./file-index.js";
import type { SessionAdapter, SessionRecord } from "./types.js";
import { lifetimeUsage, type ParsedUsage, parsePiUsage } from "./usage-parsers.js";

const headerSchema = z.object({
  type: z.literal("session"),
  version: z.literal(3),
  id: z.uuid(),
  timestamp: z.string().datetime(),
  cwd: z.string().min(1),
});
const entrySchema = z.object({
  type: z.string(),
  id: z.string().min(1),
  parentId: z.string().nullable(),
  timestamp: z.string().datetime(),
  message: z
    .object({
      role: z.string(),
      content: z.unknown(),
      toolCallId: z.string().optional(),
      isError: z.boolean().optional(),
      model: z.string().optional(),
      usage: z
        .object({
          input: z.number().finite().nonnegative().optional(),
          output: z.number().finite().nonnegative().optional(),
          cacheRead: z.number().finite().nonnegative().optional(),
          cacheWrite: z.number().finite().nonnegative().optional(),
          reasoning: z.number().finite().nonnegative().optional(),
          totalTokens: z.number().finite().nonnegative().optional(),
        })
        .optional(),
    })
    .passthrough()
    .optional(),
  name: z.string().optional(),
  targetId: z.string().optional(),
  replacement: z.object({ content: z.unknown() }).nullable().optional(),
});

export function piText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) => {
      const text = z.object({ type: z.literal("text"), text: z.string() }).safeParse(part);
      return text.success ? [text.data.text] : [];
    })
    .join("\n");
}

/** Pi resumes the last entry's parent chain, rather than every branch in its append-only log. */
export function parsePiSession(content: string) {
  const records: unknown[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      /* A writer may have an incomplete final record. */
    }
  }
  const header = headerSchema.safeParse(records[0]);
  if (!header.success) return null;
  const entries = records.slice(1).flatMap((record) => {
    const parsed = entrySchema.safeParse(record);
    return parsed.success ? [parsed.data] : [];
  });
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: z.infer<typeof entrySchema>[] = [];
  const visited = new Set<string>();
  let entry = entries.at(-1);
  while (entry && !visited.has(entry.id)) {
    visited.add(entry.id);
    branch.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }
  branch.reverse();
  const edits = new Map(
    branch
      .filter((item) => item.type === "context_edit" && item.targetId)
      .map((item) => [item.targetId, item.replacement]),
  );
  const messages = branch.flatMap((item) => {
    if (item.type !== "message" || !item.message) return [];
    const replacement = edits.get(item.id);
    if (replacement === null) return [];
    return [
      {
        ...item,
        message: { ...item.message, ...(replacement ? { content: replacement.content } : {}) },
      },
    ];
  });
  return { header: header.data, entries, branch, messages };
}

export function piAdapter(
  root?: string,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): SessionAdapter {
  const parsedFiles = new Map<
    string,
    {
      mtimeMs: number;
      size: number;
      value: { record: SessionRecord; usage: ParsedUsage } | "empty" | null;
    }
  >();
  const index = new FileIndex();
  return {
    backend: "pi",
    minIntervalMs: 5_000,
    async list(known, changed) {
      const records: SessionRecord[] = [];
      const directories = root ? [root] : await piSessionRoots(runtime);
      const listings = await Promise.all(
        directories.map((directory) => index.list(runtime, directory, changed)),
      );
      const files = listings.flat();
      const listedPaths = new Set(files.map((file) => file.path));
      const registered = new Map<string, string>();
      if (runtime.host.kind === "local") {
        for (const [id, before] of known) {
          const path = before.session?.transcriptPath;
          if (!path || listedPaths.has(path) || before.usageVersion === USAGE_EVENT_VERSION)
            continue;
          // Native registrations can use a custom session directory outside the scan roots.
          const file = await runtime.stat(path);
          if (!file) continue;
          registered.set(file.path, id);
          files.push(file);
        }
      }
      const seen = new Set<string>();
      const empty = new Set<string>();
      for (const file of files) {
        if (seen.has(file.path)) continue;
        seen.add(file.path);
        if (!file.path.endsWith(".jsonl") || file.size > 50 * 1024 * 1024) continue;
        let cached = parsedFiles.get(file.path);
        if (cached?.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
          cached = { mtimeMs: file.mtimeMs, size: file.size, value: null };
          parsedFiles.set(file.path, cached);
          let content: string;
          try {
            content = new TextDecoder().decode(await runtime.readFile(file.path, 50 * 1024 * 1024));
          } catch {
            parsedFiles.delete(file.path);
            continue;
          }
          const parsed = parsePiSession(content);
          // Pi creates the session file before the first prompt and writes its header with
          // the first turn. A file holding no session, or no message, cannot be opened, so
          // it leaves the list the way a deleted transcript does instead of becoming an
          // empty row for every Pi that was launched.
          if (!parsed || parsed.messages.length === 0) cached.value = "empty";
          else {
            const prompt = piText(
              parsed.messages.find((item) => item.message.role === "user")?.message.content,
            );
            const name = parsed.entries.filter((item) => item.type === "session_info").at(-1)?.name;
            const lastActivityAt = new Date(
              parsed.entries.reduce(
                (latest, item) => Math.max(latest, Date.parse(item.timestamp)),
                Date.parse(parsed.header.timestamp),
              ),
            );
            const usage = parsePiUsage(parsed.messages, lastActivityAt.getTime());
            cached.value = {
              usage,
              record: {
                backend: "pi",
                externalId: parsed.header.id,
                title: oneLine(name || prompt || parsed.header.id, 120),
                summary: oneLine(prompt, 400) || null,
                cwd: parsed.header.cwd,
                status: "stopped",
                createdAt: new Date(parsed.header.timestamp),
                lastActivityAt,
                transcriptPath: file.path,
                model: usage.model,
                tokensUsed: usage.tokens || null,
              },
            };
          }
        }
        if (cached.value === "empty") {
          empty.add(file.path);
          continue;
        }
        if (!cached.value) continue;
        const { usage } = cached.value;
        const record: SessionRecord = { ...cached.value.record };
        const registeredId = registered.get(file.path);
        if (registeredId && registeredId !== record.externalId) continue;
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
      for (const path of parsedFiles.keys()) if (!seen.has(path)) parsedFiles.delete(path);
      const listed = new Set(records.map((record) => record.externalId));
      const dropped = await droppedTranscripts(
        known,
        seen,
        listings.every((listing) => listing.length < LIST_FILES_LIMIT),
        runtime,
      );
      const droppedIds = new Set(dropped.map((record) => record.externalId));
      for (const [id, before] of known) {
        const record = before.session;
        if (!record || listed.has(id)) continue;
        const path = record.transcriptPath;
        // An empty or deleted copy only hides the row if there is no readable copy.
        if (path && !empty.has(path) && !droppedIds.has(id)) continue;
        if (!path && before.usageVersion === USAGE_EVENT_VERSION) continue;
        records.push({
          ...record,
          transcriptPath: null,
          ...(before.usageVersion !== USAGE_EVENT_VERSION
            ? {
                usageVersion: USAGE_EVENT_VERSION,
                usage: async () =>
                  lifetimeUsage(before.tokensUsed ?? 0, record.lastActivityAt.getTime()),
              }
            : {}),
        });
      }
      return records;
    },
  };
}

export async function piSessionRoots(runtime: HostRuntime): Promise<string[]> {
  const home = await runtime.home();
  const joinHost = runtime.host.kind === "ssh" ? posix.join : join;
  const absolute = runtime.host.kind === "ssh" ? posix.isAbsolute : isAbsolute;
  const configured = (loadConfig().providers?.instances ?? [])
    .filter((profile) => profile.agent === "pi")
    .flatMap((profile) => [
      ...(profile.home ? [profile.home] : []),
      ...profile.environment
        .filter((row) => row.name === "PI_CODING_AGENT_DIR" && !row.secret)
        .map((row) => row.value),
    ]);
  if (runtime.host.kind === "local" && process.env.PI_CODING_AGENT_DIR)
    configured.push(process.env.PI_CODING_AGENT_DIR);
  const roots = [joinHost(home, ".pi", "agent", "sessions")];
  for (const directory of configured) {
    const expanded =
      directory.startsWith("~/") || directory.startsWith("~\\")
        ? joinHost(home, directory.slice(2))
        : directory;
    if (absolute(expanded)) roots.push(joinHost(expanded, "sessions"));
  }
  return [...new Set(roots)];
}
