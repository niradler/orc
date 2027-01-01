import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathLabel } from "@orcai/core/display-path";
import { type HostRuntime, hostRuntime, LIST_FILES_LIMIT, LOCAL_HOST } from "@orcai/core/exec-host";
import { sessionTitlePrefix, userHome } from "@orcai/core/home";
import { CLAUDE_TOKENS_VERSION, USAGE_EVENT_VERSION } from "@orcai/core/usage";
import { z } from "zod";
import {
  activityAdvanced,
  droppedTranscripts,
  isAlive,
  oneLine,
  promptText,
  statusFromMtime,
} from "./common.js";
import { FileIndex } from "./file-index.js";
import { TranscriptScans } from "./transcript-scan.js";
import type { SessionAdapter, SessionRecord, SessionWaiting } from "./types.js";
import { claudeUsageScanner, lifetimeUsage } from "./usage-parsers.js";

// Resolved per call so a changed HOME (tests, provider homes) is honored.
export function claudeRegistryDir(): string {
  return join(userHome(), ".claude", "sessions");
}
export const CLAUDE_DESKTOP_DIR = join(
  userHome(),
  "Library",
  "Application Support",
  "Claude",
  "claude-code-sessions",
);
export const CLAUDE_PROJECTS_DIR = join(userHome(), ".claude", "projects");

const RegistryEntry = z.object({
  pid: z.number().int(),
  entrypoint: z.string().optional().catch(undefined),
  sessionId: z.string().min(1),
  cwd: z.string(),
  name: z.string().optional(),
  nameSource: z.string().optional(),
  status: z.string().optional(),
  waitingFor: z.string().nullish(),
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  procStart: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional()
    .catch(undefined),
});
export type RegistryEntry = z.infer<typeof RegistryEntry>;

const DesktopEntry = z.object({
  sessionId: z.string().optional(),
  cliSessionId: z.string().min(1),
  spawnedFrom: z
    .object({ sessionId: z.string().min(1) })
    .nullish()
    .catch(null),
  cwd: z.string(),
  title: z.string().optional(),
  createdAt: z.number().optional(),
  lastActivityAt: z.number().optional(),
  isArchived: z.boolean().optional(),
});

export function readRegistryFile(path: string): RegistryEntry | null {
  try {
    return RegistryEntry.parse(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return null;
  }
}

function registryName(entry: RegistryEntry): string | null {
  return entry.nameSource === "derived" ? null : entry.name || null;
}

function waitingReason(waitingFor: string | null | undefined): SessionWaiting["reason"] {
  if (waitingFor === "input needed") return "question";
  return /permission|sandbox|worker/.test(waitingFor ?? "") ? "permission" : "dialog";
}

function registryRunState(
  entry: RegistryEntry,
  alive: boolean,
): Pick<SessionRecord, "status" | "pendingHuman" | "waitingFor" | "background"> {
  if (!alive) return { status: "stopped" };
  if (entry.status === "waiting")
    return {
      status: "running",
      pendingHuman: true,
      waitingFor: { reason: waitingReason(entry.waitingFor), tool: null },
    };
  if (entry.status === "busy") return { status: "running", pendingHuman: false };
  return { status: "idle", pendingHuman: false, background: entry.status === "shell" };
}

/**
 * Live idle signal for one Claude CLI session, read from its registry file.
 * Registry filenames are not guaranteed to be the session id, so match the
 * sessionId inside each entry. Null when absent, so callers never guess from stale status.
 */
export function registryIdle(runtimeId: string, dir: string = claudeRegistryDir()): boolean | null {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return null;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const entry = readRegistryFile(join(dir, file));
    if (entry?.sessionId !== runtimeId) continue;
    return registryRunState(entry, isAlive(entry.pid)).status === "idle";
  }
  return null;
}

export function registryRecord(entry: RegistryEntry): SessionRecord {
  const now = Date.now();
  return {
    backend: "claude",
    externalId: entry.sessionId,
    title: registryName(entry) || pathLabel(entry.cwd) || "Claude session",
    cwd: entry.cwd,
    pid: entry.pid,
    ...registryRunState(entry, isAlive(entry.pid)),
    createdAt: new Date(entry.startedAt ?? now),
    lastActivityAt: new Date(entry.updatedAt ?? now),
  };
}

function firstPromptFromText(content: string): string | null {
  for (const line of content.slice(0, 200_000).split("\n")) {
    if (!line.includes('"type":"user"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.isMeta) continue;
      const body = entry?.message?.content;
      const text =
        typeof body === "string"
          ? body
          : Array.isArray(body)
            ? body.find((block: { type?: string }) => block.type === "text")?.text
            : null;
      const prompt = promptText(text);
      if (prompt) return oneLine(prompt, 400);
    } catch {}
  }
  return null;
}

export type TranscriptMeta = {
  customTitle: string | null;
  aiTitle: string | null;
  prompt: string | null;
  firstAt: number | null;
  lastAt: number | null;
  pendingTool: string | null;
};

function lineField(line: string, field: string): string | null {
  try {
    const value = JSON.parse(line)?.[field];
    return typeof value === "string" && value.trim() ? oneLine(value, 120) : null;
  } catch {
    return null;
  }
}

function lineTime(line: string): number | null {
  if (!line.includes('"timestamp"')) return null;
  try {
    const value = Date.parse(JSON.parse(line)?.timestamp);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

type MetaScan = TranscriptMeta & {
  lines: number;
  chars: number;
  pending: { id: string; name: string } | null;
  timeLines: string[];
};

function metaScan(): MetaScan {
  return {
    customTitle: null,
    aiTitle: null,
    prompt: null,
    firstAt: null,
    lastAt: null,
    pendingTool: null,
    lines: 0,
    chars: 0,
    pending: null,
    timeLines: [],
  };
}

function metaLine(scan: MetaScan, line: string): void {
  scan.lines += 1;
  scan.chars += line.length + 1;
  if (scan.lines <= 200 && scan.firstAt === null) scan.firstAt = lineTime(line);
  if (scan.prompt === null && scan.chars - 1 <= 200_000) scan.prompt = firstPromptFromText(line);
  if (line.includes('"type":"custom-title"')) scan.customTitle = lineField(line, "customTitle");
  if (line.includes('"type":"ai-title"')) scan.aiTitle = lineField(line, "aiTitle");
  const toolUse = line.lastIndexOf('"type":"tool_use"');
  if (toolUse !== -1) {
    scan.pending = null;
    try {
      const blocks = JSON.parse(line)?.message?.content;
      const call = Array.isArray(blocks)
        ? blocks.findLast((block: { type?: string }) => block.type === "tool_use")
        : null;
      if (typeof call?.id === "string" && typeof call.name === "string")
        scan.pending = { id: call.id, name: call.name };
    } catch {}
    scan.pendingTool = scan.pending?.name ?? null;
  }
  if (scan.pending && line.includes(`"tool_use_id":"${scan.pending.id}"`, Math.max(toolUse, 0)))
    scan.pendingTool = null;
  if (line.includes('"timestamp"')) {
    scan.timeLines.push(line);
    if (scan.timeLines.length > 3) scan.timeLines.shift();
  }
}

function metaFinish(scan: MetaScan): void {
  for (let index = scan.timeLines.length - 1; index >= 0; index--) {
    const time = lineTime(scan.timeLines[index] ?? "");
    if (time !== null) {
      scan.lastAt = time;
      break;
    }
  }
  scan.timeLines = [];
}

function metaOf(scan: MetaScan): TranscriptMeta {
  const { customTitle, aiTitle, prompt, firstAt, lastAt, pendingTool } = scan;
  return { customTitle, aiTitle, prompt, firstAt, lastAt, pendingTool };
}

export function transcriptMeta(content: string): TranscriptMeta {
  const scan = metaScan();
  for (const line of content.split("\n")) metaLine(scan, line);
  metaFinish(scan);
  return metaOf(scan);
}

export function isClaudeProcessName(title: string, cwd: string | null | undefined): boolean {
  const folder = cwd ? basename(cwd) : "";
  if (!folder) return false;
  return (
    title === folder ||
    title === pathLabel(cwd ?? "") ||
    new RegExp(`^${RegExp.escape(folder)}-[0-9a-f]{2}$`, "i").test(title)
  );
}

export function storedTitle(
  title: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  return title && title !== "New session" && !isClaudeProcessName(title, cwd) ? title : null;
}

const LAUNCH_TOLERANCE_MS = 5_000;

const SubagentMeta = z.object({
  agentType: z.string().optional(),
  description: z.string().optional(),
  parentAgentId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,200}$/)
    .optional(),
});

export function claudeAdapter(
  dirs: {
    registry?: string | string[];
    desktop?: string | null;
    projects?: string | string[] | null;
  } = {},
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): SessionAdapter {
  const desktopCache = new Map<
    string,
    {
      mtime: number;
      record: SessionRecord | null;
      desktopId?: string;
      cliId?: string;
      spawnedFrom?: string;
    }
  >();
  const metaCache = new Map<string, { mtime: number; meta: TranscriptMeta }>();
  const transcriptScans = new TranscriptScans(
    () => ({ usage: claudeUsageScanner(), meta: metaScan() }),
    (state, line, file) => {
      state.usage.line(line, file.mtimeMs);
      metaLine(state.meta, line);
    },
    (state) => metaFinish(state.meta),
  );
  const subagentScans = new TranscriptScans(metaScan, metaLine, metaFinish);
  const files = new FileIndex();
  const registryCache = new Map<
    string,
    { mtime: number; entry: RegistryEntry | null; starter: string | null | undefined }
  >();
  // A short SDK run can exit between registry and transcript notifications.
  // Retain only recent candidates in this adapter, never in the session store.
  const deferredSdk = new Map<
    string,
    { entry: RegistryEntry; seenAt: number; starter: string | null | undefined }
  >();
  const subagentCache = new Map<
    string,
    { mtime: number; title: string | null; parentAgentId?: string }
  >();

  const list = (value: string | string[] | null | undefined, fallback: string): string[] => {
    if (value === null) return [];
    if (Array.isArray(value)) return value;
    return value ? [value] : [fallback];
  };
  return {
    backend: "claude",
    minIntervalMs: 30_000,
    async list(known, changed) {
      const home = await runtime.home();
      const registryDirs = list(dirs.registry, join(home, ".claude", "sessions"));
      const desktopDir =
        dirs.desktop === undefined
          ? join(home, "Library", "Application Support", "Claude", "claude-code-sessions")
          : dirs.desktop;
      const projectsDirs = list(dirs.projects, join(home, ".claude", "projects"));
      const transcripts = new Map<string, { path: string; mtimeMs: number; size: number }>();
      const subagents: {
        path: string;
        parentId: string;
        mtimeMs: number;
        birthtimeMs: number;
        size: number;
      }[] = [];
      const subagentMeta = new Map<string, number>();
      const present = new Set<string>();
      let complete = true;
      for (const projectsDir of projectsDirs) {
        const listed = await files.list(runtime, projectsDir, changed);
        complete &&= listed.length < LIST_FILES_LIMIT;
        for (const file of listed) {
          present.add(file.path);
          if (basename(dirname(file.path)) === "subagents") {
            if (file.path.endsWith(".meta.json")) subagentMeta.set(file.path, file.mtimeMs);
            else if (basename(file.path).startsWith("agent-") && file.path.endsWith(".jsonl"))
              subagents.push({
                path: file.path,
                parentId: basename(dirname(dirname(file.path))),
                mtimeMs: file.mtimeMs,
                birthtimeMs: file.birthtimeMs,
                size: file.size,
              });
            continue;
          }
          if (!file.path.endsWith(".jsonl")) continue;
          const id = basename(file.path, ".jsonl");
          // Copied account directories can repeat a session id; the first home
          // (default first) keeps it so metadata and transcript stay together.
          if (!transcripts.has(id))
            transcripts.set(id, { path: file.path, mtimeMs: file.mtimeMs, size: file.size });
        }
      }
      if (complete) {
        transcriptScans.retain(new Set([...transcripts.values()].map((file) => file.path)));
        subagentScans.retain(new Set(subagents.map((file) => file.path)));
      }
      const records = new Map<string, SessionRecord>();

      if (desktopDir) {
        for (const file of await files.list(runtime, desktopDir, changed)) {
          if (!basename(file.path).startsWith("local_") || !file.path.endsWith(".json")) continue;
          const path = file.path;
          const mtime = file.mtimeMs;
          let cached = desktopCache.get(path);
          if (cached?.mtime !== mtime) {
            let record: SessionRecord | null = null;
            let link: { desktopId?: string; cliId?: string; spawnedFrom?: string } = {};
            try {
              const d = DesktopEntry.parse(
                JSON.parse(new TextDecoder().decode(await runtime.readFile(path, 2 * 1024 * 1024))),
              );
              link = {
                cliId: d.cliSessionId,
                ...(d.sessionId ? { desktopId: d.sessionId } : {}),
                ...(d.spawnedFrom ? { spawnedFrom: d.spawnedFrom.sessionId } : {}),
              };
              if (!d.isArchived) {
                const last = new Date(d.lastActivityAt ?? d.createdAt ?? Date.now());
                record = {
                  backend: "claude",
                  externalId: d.cliSessionId,
                  title: d.title || pathLabel(d.cwd) || "Claude session",
                  cwd: d.cwd,
                  status: "stopped",
                  createdAt: new Date(d.createdAt ?? last.getTime()),
                  lastActivityAt: last,
                };
              }
            } catch {}
            cached = { mtime, record, ...link };
            desktopCache.set(path, cached);
          }
          if (cached.record) records.set(cached.record.externalId, { ...cached.record });
        }
        const cliByDesktopId = new Map(
          [...desktopCache.values()].flatMap((entry) =>
            entry.desktopId && entry.cliId ? [[entry.desktopId, entry.cliId] as const] : [],
          ),
        );
        for (const entry of desktopCache.values()) {
          const record = entry.record && records.get(entry.record.externalId);
          const parent = entry.spawnedFrom && cliByDesktopId.get(entry.spawnedFrom);
          if (record) record.spawnedFromId = parent && parent !== record.externalId ? parent : null;
        }
      }

      const registrySeen = new Set<string>();
      const launches = new Map<string, { starter: string; at: number }>();
      const chosenNames = new Map<string, string>();
      const desktopTitles = new Map(
        [...records.values()].flatMap((record) =>
          record.title ? [[record.externalId, record.title] as const] : [],
        ),
      );
      for (const registryDir of registryDirs) {
        const listed = await files.list(runtime, registryDir, changed, 10_000);
        if (!changed) {
          const paths = new Set(listed.map((file) => file.path));
          for (const path of registryCache.keys())
            if (path.startsWith(registryDir) && !paths.has(path)) registryCache.delete(path);
        }
        for (const file of listed) {
          if (!file.path.endsWith(".json")) continue;
          let cached = registryCache.get(file.path);
          if (cached?.mtime !== file.mtimeMs) {
            let parsed: RegistryEntry | null = null;
            try {
              parsed = RegistryEntry.parse(
                JSON.parse(
                  new TextDecoder().decode(await runtime.readFile(file.path, 1024 * 1024)),
                ),
              );
            } catch {}
            const sameProcess =
              parsed !== null &&
              cached?.entry?.pid === parsed.pid &&
              cached.entry.procStart === parsed.procStart;
            cached = {
              mtime: file.mtimeMs,
              entry: parsed,
              starter: sameProcess ? cached?.starter : undefined,
            };
            registryCache.set(file.path, cached);
          }
          const entry = cached.entry;
          if (!entry) continue;
          // Claude registers even --no-session-persistence processes while they run.
          if (runtime.host.kind === "local" && entry.cwd.startsWith(sessionTitlePrefix())) continue;
          if (entry.procStart && cached.starter === undefined)
            cached.starter = await runtime.claudeStarter(entry.pid, entry.procStart).then(
              (starter) => starter ?? null,
              () => undefined,
            );
          // A one-shot SDK call can register without ever writing a transcript.
          // Keep live updates for sessions already tracked by ORC or Claude Desktop.
          if (
            entry.entrypoint === "sdk-cli" &&
            !transcripts.has(entry.sessionId) &&
            !records.has(entry.sessionId) &&
            !known.has(entry.sessionId)
          ) {
            deferredSdk.set(entry.sessionId, {
              entry,
              seenAt: Date.now(),
              starter: cached.starter,
            });
            continue;
          }
          if (registrySeen.has(entry.sessionId)) continue;
          registrySeen.add(entry.sessionId);
          const now = Date.now();
          const named = registryName(entry);
          if (named) chosenNames.set(entry.sessionId, named);
          const live: SessionRecord = {
            backend: "claude",
            externalId: entry.sessionId,
            title: named || "New session",
            cwd: entry.cwd,
            pid: entry.pid,
            ...registryRunState(entry, await runtime.processAlive(entry.pid)),
            createdAt: new Date(entry.startedAt ?? now),
            lastActivityAt: new Date(entry.updatedAt ?? now),
          };
          if (cached.starter)
            launches.set(entry.sessionId, { starter: cached.starter, at: entry.startedAt ?? now });
          const base = records.get(entry.sessionId);
          records.set(entry.sessionId, {
            ...base,
            ...live,
            title: named || base?.title || live.title,
            createdAt: base?.createdAt ?? live.createdAt,
          });
        }
      }

      const now = Date.now();
      for (const [id, { entry, seenAt, starter }] of deferredSdk) {
        const transcript = transcripts.get(id);
        if (records.has(id) || known.has(id)) {
          deferredSdk.delete(id);
        } else if (transcript) {
          deferredSdk.delete(id);
          const named = registryName(entry);
          if (named) chosenNames.set(id, named);
          if (starter) launches.set(id, { starter, at: entry.startedAt ?? seenAt });
          records.set(id, {
            backend: "claude",
            externalId: id,
            title: named || "New session",
            cwd: entry.cwd,
            status: "stopped",
            createdAt: new Date(entry.startedAt ?? seenAt),
            lastActivityAt: new Date(transcript.mtimeMs),
          });
        } else if (now - seenAt > 120_000 || deferredSdk.size > 10_000) {
          deferredSdk.delete(id);
        }
      }

      for (const [id, before] of known) {
        if (
          !records.has(id) &&
          before.session &&
          (!before.session.transcriptPath ||
            before.session.title === "New session" ||
            before.tokensVersion !== CLAUDE_TOKENS_VERSION ||
            before.usageVersion !== USAGE_EVENT_VERSION) &&
          transcripts.has(id)
        ) {
          records.set(id, { ...before.session });
        } else if (
          !records.has(id) &&
          before.session &&
          !transcripts.has(id) &&
          before.usageVersion !== USAGE_EVENT_VERSION
        ) {
          // No transcript is left to index. Report the known session once so the settle
          // loop below writes its lifetime total instead of leaving it pending forever.
          const title =
            before.session.title !== "New session" &&
            !storedTitle(before.session.title, before.session.cwd)
              ? "New session"
              : before.session.title;
          records.set(id, { ...before.session, title });
        } else if (
          !records.has(id) &&
          before.session &&
          !transcripts.has(id) &&
          before.session.title !== "New session" &&
          !storedTitle(before.session.title, before.session.cwd)
        ) {
          records.set(id, { ...before.session, title: "New session" });
        }
      }
      for (const record of await droppedTranscripts(known, present, complete, runtime))
        records.set(record.externalId, {
          ...(records.get(record.externalId) ?? record),
          transcriptPath: null,
        });
      for (const record of records.values()) {
        const transcript = transcripts.get(record.externalId);
        if (!transcript) continue;
        record.transcriptPath = transcript.path;
        const before = known.get(record.externalId);
        const mtime = transcript.mtimeMs;
        const cached = metaCache.get(record.externalId);
        const changed =
          cached?.mtime !== mtime && (!before || activityAdvanced(mtime, before.lastActivityMs));
        if (
          changed ||
          ((record.waitingFor || before?.session?.title === "New session") &&
            cached?.mtime !== mtime) ||
          before?.tokensUsed == null ||
          before?.tokensVersion !== CLAUDE_TOKENS_VERSION
        ) {
          const scan = await transcriptScans.scan(runtime, transcript.path, transcript);
          const tokens = scan.usage.result().tokens;
          record.tokens = async () => tokens;
          record.tokensVersion = CLAUDE_TOKENS_VERSION;
          const meta = metaOf(scan.meta);
          metaCache.set(record.externalId, { mtime, meta });
          record.summary = meta.prompt;
        }
        const meta = metaCache.get(record.externalId)?.meta;
        let tool = meta?.pendingTool ?? null;
        if (record.waitingFor && (tool === "Agent" || tool === "Task")) {
          const child = subagents
            .filter((subagent) => subagent.parentId === record.externalId)
            .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
          tool = child ? (await subagentScans.scan(runtime, child.path, child)).pendingTool : null;
          if (tool === "Agent" || tool === "Task") tool = null;
        }
        if (record.waitingFor && tool)
          record.waitingFor = {
            reason: tool === "AskUserQuestion" ? "question" : record.waitingFor.reason,
            tool,
          };
        if (meta) {
          record.title =
            meta.customTitle ||
            chosenNames.get(record.externalId) ||
            desktopTitles.get(record.externalId) ||
            meta.aiTitle ||
            storedTitle(before?.session?.title, record.cwd) ||
            (meta.prompt ? oneLine(meta.prompt, 120) : null) ||
            storedTitle(record.title, record.cwd) ||
            "New session";
          if (meta.firstAt) record.createdAt = new Date(meta.firstAt);
        } else {
          record.title =
            chosenNames.get(record.externalId) ||
            desktopTitles.get(record.externalId) ||
            storedTitle(before?.session?.title, record.cwd) ||
            record.title;
        }
        record.lastActivityAt = new Date(
          Math.max(
            record.lastActivityAt.getTime(),
            meta ? (meta.lastAt ?? mtime) : (before?.lastActivityMs ?? mtime),
          ),
        );
        if (changed || before?.usageVersion !== USAGE_EVENT_VERSION) {
          record.usage = async () =>
            (await transcriptScans.scan(runtime, transcript.path, transcript)).usage.result();
          record.usageVersion = USAGE_EVENT_VERSION;
        }
      }
      for (const [id, launch] of launches) {
        const record = records.get(id);
        if (!record || record.spawnedFromId || launch.starter === id) continue;
        const createdAt = Math.min(
          record.createdAt.getTime(),
          known.get(id)?.session?.createdAt.getTime() ?? Number.POSITIVE_INFINITY,
        );
        // Resuming an older conversation does not make the resumer its starter.
        if (createdAt >= launch.at - LAUNCH_TOLERANCE_MS) record.shellStarterId = launch.starter;
      }
      // A registry or desktop entry without a transcript has nothing left to index.
      // Settle it once so Coverage stops reporting it as pending; if a transcript
      // appears later, the normal activity check indexes it then.
      for (const record of records.values()) {
        if (transcripts.has(record.externalId)) continue;
        const before = known.get(record.externalId);
        if (before?.usageVersion === USAGE_EVENT_VERSION) continue;
        const lifetime = before?.tokensUsed ?? 0;
        record.usage = async () => lifetimeUsage(lifetime, record.lastActivityAt.getTime());
        record.usageVersion = USAGE_EVENT_VERSION;
      }
      const parents = new Map<string, { cwd: string | null; live: boolean }>();
      for (const [id, before] of known)
        parents.set(id, { cwd: before.session?.cwd ?? null, live: false });
      for (const record of records.values())
        parents.set(record.externalId, {
          cwd: record.cwd ?? null,
          live: record.status !== "stopped",
        });
      const subagentPaths = new Set(subagents.map((subagent) => subagent.path));
      for (const subagent of subagents) {
        const parent = parents.get(subagent.parentId);
        if (!parent) continue;
        const metaPath = subagent.path.replace(/\.jsonl$/, ".meta.json");
        const metaMtime = subagentMeta.get(metaPath);
        let cached = subagentCache.get(metaPath);
        if (metaMtime !== undefined && cached?.mtime !== metaMtime) {
          let title: string | null = null;
          let parentAgentId: string | undefined;
          try {
            const meta = SubagentMeta.parse(
              JSON.parse(new TextDecoder().decode(await runtime.readFile(metaPath, 64 * 1024))),
            );
            title = meta.description || meta.agentType || null;
            parentAgentId = meta.parentAgentId;
          } catch {}
          cached = { mtime: metaMtime, title, ...(parentAgentId ? { parentAgentId } : {}) };
          subagentCache.set(metaPath, cached);
        }
        const parentAgent = cached?.parentAgentId && `agent-${cached.parentAgentId}`;
        records.set(basename(subagent.path, ".jsonl"), {
          backend: "claude",
          externalId: basename(subagent.path, ".jsonl"),
          parentId:
            parentAgent && subagentPaths.has(join(dirname(subagent.path), `${parentAgent}.jsonl`))
              ? parentAgent
              : subagent.parentId,
          title: oneLine(cached?.title || "Subagent", 120),
          cwd: parent.cwd,
          status: parent.live ? statusFromMtime(subagent.mtimeMs) : "stopped",
          createdAt: new Date(subagent.birthtimeMs || subagent.mtimeMs),
          lastActivityAt: new Date(subagent.mtimeMs),
          transcriptPath: subagent.path,
        });
      }
      return [...records.values()];
    },
  };
}
