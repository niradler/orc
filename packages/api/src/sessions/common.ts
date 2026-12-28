import { statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { ORC_HANDOFF_PREAMBLE } from "@orcai/core/chat-context";
import {
  type HostRuntime,
  hostAlias,
  hostRuntime,
  LOCAL_HOST,
  projectHostKey,
  resolveExecHost,
} from "@orcai/core/exec-host";
import { projectForFolder } from "@orcai/core/project-path";
import { getDb, getSqlite } from "@orcai/db/client";
import { projects } from "@orcai/db/schema";
import type { KnownSession, SessionRecord, SessionStatus } from "./types.js";

export const LIVE_CHAT_ID = "__live-sessions__";
export const RECENT_WRITE_MS = 30_000;

type ProjectRow = {
  id: string;
  name: string;
  scope: string | null;
  host: string | null;
  git_remote_url: string | null;
};
type FolderRow = { id: string; scope: string | null };

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function statusFromMtime(mtimeMs: number): SessionStatus {
  return Date.now() - mtimeMs < RECENT_WRITE_MS ? "running" : "stopped";
}

export function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Session activity is persisted in whole seconds, so comparing the stored value
 * against a millisecond timestamp would report a change on every sync for the
 * same request. Compare at the precision the ledger keeps.
 */
export function activityAdvanced(activity: Date | number, knownMs: number): boolean {
  const activityMs = typeof activity === "number" ? activity : activity.getTime();
  return Math.floor(activityMs / 1000) > Math.floor(knownMs / 1000);
}

export function oneLine(text: string, max: number): string {
  const flat = stripVTControlCharacters(text)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function promptText(text: string | null | undefined): string {
  const plain = stripVTControlCharacters(text ?? "")
    .replace(ORC_HANDOFF_PREAMBLE, "")
    .replace(
      /<(system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr|local-command-caveat|command-message)>[\s\S]*?<\/\1>/g,
      "",
    )
    .replace(
      /<command-name>([\s\S]*?)<\/command-name>\s*<command-args>([\s\S]*?)<\/command-args>/g,
      (_, name: string, args: string) => (args.trim() ? `${name.trim()} ${args.trim()}` : ""),
    )
    .trim();
  return plain.startsWith("<") ? "" : plain;
}

export async function droppedTranscripts(
  known: Map<string, KnownSession>,
  present: Set<string>,
  complete: boolean,
  runtime: HostRuntime,
): Promise<SessionRecord[]> {
  const dropped: SessionRecord[] = [];
  if (!complete) return dropped;
  for (const { session } of known.values())
    if (
      session?.transcriptPath &&
      !present.has(session.transcriptPath) &&
      !(await runtime.stat(session.transcriptPath))
    )
      dropped.push({ ...session, transcriptPath: null });
  return dropped;
}

const projectByCwd = new Map<string, string | null>();
const repoRootByCwd = new Map<string, string | null>();
let cachedProjects: ProjectRow[] | null = null;
let cachedFolders: FolderRow[] | null = null;
let cachedFoldersHost: string | null = null;
let foldersInFlight: Promise<FolderRow[]> | null = null;
let cachedProjectsAt = 0;
const PROJECT_ROWS_TTL_MS = 30_000;
const MAX_FOLDER_LOOKUPS = 4096;

// Sessions can visit new worktrees indefinitely without a project edit.
function rememberFolder(cache: Map<string, string | null>, key: string, value: string | null) {
  cache.set(key, value);
  if (cache.size > MAX_FOLDER_LOOKUPS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Project folders, remotes and worktree roots change together; drop every derived lookup. */
export function invalidateProjectFolderCache(): void {
  projectByCwd.clear();
  repoRootByCwd.clear();
  cachedProjects = null;
  cachedFolders = null;
  cachedFoldersHost = null;
  foldersInFlight = null;
  cachedProjectsAt = 0;
}

async function projectFolders(
  rows: ProjectRow[],
  runtime: HostRuntime,
  defaultHost: string,
): Promise<FolderRow[]> {
  const cacheKey = `${hostKey(runtime)}:${defaultHost}`;
  if (cachedFolders && cachedFoldersHost === cacheKey) return cachedFolders;
  if (!foldersInFlight || cachedFoldersHost !== cacheKey) {
    cachedFoldersHost = cacheKey;
    foldersInFlight = buildProjectFolders(rows, runtime).finally(() => {
      foldersInFlight = null;
    });
  }
  return foldersInFlight;
}

async function buildProjectFolders(rows: ProjectRow[], runtime: HostRuntime): Promise<FolderRow[]> {
  const host = hostKey(runtime);
  const folders = new Map<string, FolderRow>();
  const add = (id: string, scope: string | null) => {
    if (!scope?.trim()) return;
    const path = scope.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    const key = `${id}:${process.platform === "win32" ? path.toLowerCase() : path}`;
    if (!folders.has(key)) folders.set(key, { id, scope });
  };
  const unscoped = new Set<string>();
  for (const project of rows) {
    if (projectHostKey(project.host) !== host) continue;
    add(project.id, project.scope);
    if (!project.scope?.trim()) unscoped.add(project.id);
  }
  if (!unscoped.size) {
    cachedFolders = [...folders.values()];
    return cachedFolders;
  }
  const sessions =
    host === "local"
      ? getSqlite()
          .query<{ project_id: string; cwd: string }, []>(
            `SELECT project_id, cwd FROM gateway_sessions
             WHERE project_id IS NOT NULL AND cwd IS NOT NULL
               AND (execution_host IS NULL OR execution_host = '' OR execution_host = 'local')
             GROUP BY project_id, cwd
             ORDER BY MAX(last_activity_at) DESC
             LIMIT 500`,
          )
          .all()
      : getSqlite()
          .query<{ project_id: string; cwd: string }, [string]>(
            `SELECT project_id, cwd FROM gateway_sessions
             WHERE project_id IS NOT NULL AND cwd IS NOT NULL
               AND execution_host = ?
             GROUP BY project_id, cwd
             ORDER BY MAX(last_activity_at) DESC
             LIMIT 500`,
          )
          .all(host);
  for (const session of sessions) {
    if (!unscoped.has(session.project_id)) continue;
    add(session.project_id, (await repoRootFor(session.cwd, runtime)) ?? session.cwd);
  }
  cachedFolders = [...folders.values()];
  return cachedFolders;
}

async function projectRows(): Promise<ProjectRow[]> {
  if (cachedProjects && Date.now() - cachedProjectsAt < PROJECT_ROWS_TTL_MS) return cachedProjects;
  const rows = await getDb()
    .select({
      id: projects.id,
      name: projects.name,
      scope: projects.scope,
      host: projects.host,
      git_remote_url: projects.git_remote_url,
    })
    .from(projects);
  // Projects can change outside the API's own project routes (CLI, MCP); drop
  // derived session assignments only when the folder set actually moved.
  if (cachedProjects && JSON.stringify(rows) === JSON.stringify(cachedProjects)) {
    cachedProjectsAt = Date.now();
    return cachedProjects;
  }
  cachedProjects = rows;
  cachedFolders = null;
  cachedProjectsAt = Date.now();
  projectByCwd.clear();
  return cachedProjects;
}

function hostKey(runtime: HostRuntime): string {
  return runtime.host.kind === "ssh" ? runtime.host.alias : "local";
}

/** The main checkout can sit anywhere on disk; a worktree's common git dir names it. */
export async function repoRootFor(cwd: string, runtime: HostRuntime): Promise<string | null> {
  const key = `${hostKey(runtime)}:${cwd}`;
  const cached = repoRootByCwd.get(key);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  try {
    const result = await runtime.exec(
      ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeoutMs: 30_000 },
    );
    const common = result.code === 0 ? result.stdout.trim() : "";
    if (common) root = basename(common) === ".git" ? dirname(common) : common;
  } catch {
    root = null;
  }
  rememberFolder(repoRootByCwd, key, root);
  return root;
}

/** Normalizes scheme, credentials and scp-like syntax so two spellings of one remote agree. */
function remotePath(url: string): { full: string; name: string } {
  const full = url
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\/)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  return { full, name: basename(full) };
}

/**
 * Only an unambiguous remote match may assign a project: two repositories with the
 * same basename are different projects, and a wrong guess would stick.
 */
function projectForRemote(rows: ProjectRow[], url: string): string | null {
  const remote = remotePath(url);
  const matches = (candidates: ProjectRow[]): string | null =>
    candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
  const remotes = rows.flatMap((project) =>
    project.git_remote_url ? [{ project, remote: remotePath(project.git_remote_url) }] : [],
  );
  return (
    matches(
      remotes.filter((entry) => entry.remote.full === remote.full).map((entry) => entry.project),
    ) ??
    matches(rows.filter((project) => project.name.trim().toLowerCase() === remote.name)) ??
    matches(
      remotes.filter((entry) => entry.remote.name === remote.name).map((entry) => entry.project),
    )
  );
}

export async function projectIdFor(
  cwd: string | null | undefined,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): Promise<string | null> {
  if (!cwd) return null;
  const defaultHost = hostAlias(resolveExecHost()) ?? "local";
  const key = `${hostKey(runtime)}:${defaultHost}:${cwd}`;
  const cached = projectByCwd.get(key);
  if (cached !== undefined) return cached;
  const rows = await projectRows();
  if (!rows.length) return null;
  const folders = await projectFolders(rows, runtime, defaultHost);
  let id = projectForFolder(cwd, folders)?.id ?? null;
  // Historical sessions outlive their worktrees. Direct scope matches still
  // apply, but neither Git lookup can run in a missing local directory.
  if (!id && runtime.host.kind === "local" && !(await runtime.isDirectory(cwd))) {
    rememberFolder(projectByCwd, key, null);
    return null;
  }
  if (!id && folders.length > 0) {
    const root = await repoRootFor(cwd, runtime);
    if (root) id = projectForFolder(root, folders)?.id ?? null;
  }
  if (!id) {
    try {
      const result = await runtime.exec(["git", "-C", cwd, "remote", "get-url", "origin"], {
        timeoutMs: 30_000,
      });
      const url = result.code === 0 ? result.stdout.trim() : "";
      if (url) id = projectForRemote(rows, url);
    } catch {
      id = null;
    }
  }
  rememberFolder(projectByCwd, key, id);
  return id;
}
