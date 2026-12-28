import { changes } from "@orcai/core/changes";
import { type ExecHost, hostAlias, resolveProjectHost } from "@orcai/core/exec-host";
import { createJobOutputRedactor } from "@orcai/core/job-environment";
import { createLogger } from "@orcai/core/logger";
import { getRegisteredSecrets, redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import {
  ensureWorkspaceEnvironment,
  parseWorkspaceEnvironment,
  resolveWorkspaceEnvironment,
  type WorkspaceEnvironment,
  type WorkspaceRecord,
  workspaceConfigured,
  workspacePortEnv,
  worktreeDir,
  worktreeRoot,
} from "@orcai/core/workspace-environment";
import { getSqlite } from "@orcai/db/client";
import { resolveProjectSecretEnv } from "@orcai/db/project-secrets";
import type { projects } from "@orcai/db/schema";
import {
  clearWorkspacePreview,
  setWorkspacePreview,
  workspaceEnvironmentByPath,
  workspaceEnvironmentStore,
} from "@orcai/db/workspaces";
import type { TerminalInfo } from "../terminals/manager.js";

const logger = createLogger("api:workspaces");

let portProber: ((port: number) => boolean | Promise<boolean>) | undefined;

/**
 * Test seam, like setTerminalManager: allocation tests must not depend on which
 * ephemeral ports the host happens to hold, so they replace the live bind probe.
 * Production keeps probing real availability.
 */
export function setWorkspacePortProber(
  prober: ((port: number) => boolean | Promise<boolean>) | null,
): void {
  portProber = prober ?? undefined;
}

export type WorkspaceProject = typeof projects.$inferSelect;

function pathKey(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Longest project scope that contains `cwd`; worktrees live below their scope. */
export function resolveProjectForPath(path: string): WorkspaceProject | null {
  const target = pathKey(path);
  const rows = getSqlite()
    .query<Record<string, unknown>, []>("SELECT * FROM projects WHERE scope IS NOT NULL")
    .all();
  let match: Record<string, unknown> | null = null;
  let length = -1;
  for (const row of rows) {
    const scope = String(row.scope ?? "").trim();
    if (!scope) continue;
    const key = pathKey(scope);
    if ((target === key || target.startsWith(`${key}/`)) && key.length > length) {
      match = row;
      length = key.length;
    }
  }
  return match ? (match as unknown as WorkspaceProject) : null;
}

export function projectById(projectId: string): WorkspaceProject | null {
  const row = getSqlite()
    .query<Record<string, unknown>, [string]>("SELECT * FROM projects WHERE id = ?")
    .get(projectId);
  return row ? (row as unknown as WorkspaceProject) : null;
}

export function projectFolderOn(
  projectId: string | null | undefined,
  host: ExecHost,
): string | undefined {
  const project = projectId ? projectById(projectId) : null;
  if (!project?.scope || project.status !== "active") return undefined;
  return resolveProjectHost(project.host) === hostAlias(host) ? project.scope : undefined;
}

export function projectWorkspaceConfig(project: WorkspaceProject): WorkspaceEnvironment {
  return parseWorkspaceEnvironment(project.workspace);
}

export interface WorkspaceLaunch {
  projectId: string | null;
  worktreePath: string | null;
  env: Record<string, string>;
  previewUrl: string | null;
  setup: WorkspaceRecord | null;
  warning: string | null;
}

const EMPTY_LAUNCH: WorkspaceLaunch = {
  projectId: null,
  worktreePath: null,
  env: {},
  previewUrl: null,
  setup: null,
  warning: null,
};

/**
 * Ports, environment and one-time setup for a folder a terminal or agent will
 * use, once the project configures a workspace environment. Setup runs only
 * for managed worktrees; a plain project checkout just gets a stable port block.
 */
export async function workspaceLaunch(
  host: ExecHost,
  cwd: string | null,
  projectId?: string | null,
): Promise<WorkspaceLaunch> {
  if (!cwd) return EMPTY_LAUNCH;
  const project = projectId ? projectById(projectId) : resolveProjectForPath(cwd);
  if (!project) return EMPTY_LAUNCH;

  const config = projectWorkspaceConfig(project);
  const resolved = resolveWorkspaceEnvironment(config);
  const withProjectSecrets = resolveProjectSecretEnv(getSqlite(), project.id, resolved.env);
  const secrets = [...new Set([...resolved.secrets, ...withProjectSecrets.secrets])];
  const redact = (text: string): string => {
    const redactor = createJobOutputRedactor([...secrets, ...getRegisteredSecrets()]);
    return redactRegisteredSecrets(redactor.write(text) + redactor.finish(), secrets);
  };
  const worktree = worktreeDir(cwd);
  const launch: WorkspaceLaunch = {
    projectId: project.id,
    worktreePath: worktree,
    env: withProjectSecrets.env,
    previewUrl: null,
    setup: null,
    warning: null,
  };
  if (!workspaceConfigured(config)) return launch;
  const path = worktree ?? cwd;
  let record: WorkspaceRecord;
  try {
    record = await ensureWorkspace({
      host,
      project,
      path,
      // Ports stay stable for the main checkout, but its setup is the developer's own.
      workspace: worktree ? config : { ...config, setup_script: null },
      redact,
      env: withProjectSecrets.env,
    });
  } catch (error) {
    logger.error(`Workspace environment failed for ${path}: ${String(error)}`);
    return {
      ...launch,
      warning: `Workspace ports are unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const base = record.port_base ?? config.port_base ?? 3100;
  const count = record.port_count ?? config.port_count;
  return {
    ...launch,
    env: {
      ...workspacePortEnv(base, count),
      ORC_PROJECT_ID: project.id,
      ORC_WORKSPACE: path,
      ...(worktree ? { ORC_WORKTREE: worktree } : {}),
      ...withProjectSecrets.env,
    },
    previewUrl: record.preview_url,
    setup: record,
  };
}

export async function ensureWorkspace(input: {
  host: ExecHost;
  project: WorkspaceProject;
  path: string;
  workspace?: WorkspaceEnvironment;
  env?: Record<string, string>;
  redact?: ((text: string) => string) | undefined;
}): Promise<WorkspaceRecord> {
  const workspace = input.workspace ?? projectWorkspaceConfig(input.project);
  return ensureWorkspaceEnvironment({
    store: workspaceEnvironmentStore(getSqlite()),
    host: input.host,
    projectId: input.project.id,
    path: input.path,
    repoRoot: worktreeRoot(input.path) ?? input.project.scope ?? null,
    platform: input.host.kind === "ssh" ? "linux" : process.platform,
    workspace,
    ...(input.env ? { env: input.env } : {}),
    ...(input.redact ? { redact: input.redact } : {}),
    ...(portProber ? { isPortFree: portProber } : {}),
    log: (message) => logger.info(message),
  });
}

export function workspaceByPath(path: string): WorkspaceRecord | null {
  return workspaceEnvironmentByPath(getSqlite(), path);
}

export function recordPreview(info: TerminalInfo, url: string): void {
  const path = info.worktree_path ?? info.cwd;
  if (!path) return;
  setWorkspacePreview(getSqlite(), { path, url, terminalId: info.id });
  changes.publish("workspaces");
}

export function forgetPreview(info: TerminalInfo): void {
  const path = info.worktree_path ?? info.cwd;
  if (!path) return;
  clearWorkspacePreview(getSqlite(), { path, terminalId: info.id });
  changes.publish("workspaces");
}
