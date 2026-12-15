import type { Database } from "bun:sqlite";
import { createRoute, z } from "@hono/zod-openapi";
import { clearSetupDismissal } from "@orcai/core/config";
import { ConflictError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ALIAS_PATTERN } from "@orcai/core/exec-host";
import { GitRemoteUrlSchema } from "@orcai/core/git-remote";
import {
  GithubSyncConfigSchema,
  GithubSyncStateSchema,
  githubRepository,
} from "@orcai/core/github-sync";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import { UploadDirectorySchema } from "@orcai/core/session-file-types";
import { TtlDaysSchema } from "@orcai/core/ttl";
import {
  defaultWorkspaceEnvironment,
  parseWorkspaceEnvironment,
  publicWorkspaceEnvironment,
  storeWorkspaceEnvironment,
  type WorkspaceEnvironment,
  WorkspaceEnvironmentSchema,
} from "@orcai/core/workspace-environment";
import { getDb, getSqlite } from "@orcai/db/client";
import { projectKbCount, projectLearnings } from "@orcai/db/kb";
import { NotificationStore } from "@orcai/db/notifications";
import { comments, projects } from "@orcai/db/schema";
import { restoreTtl, scheduleTtl } from "@orcai/db/ttl";
import { getKnowledgeService } from "@orcai/knowledge";
import { and, desc, eq } from "drizzle-orm";
import { withKbJobHooks } from "../kb-jobs.js";
import { createRouter } from "../lib/router.js";
import { projectSkillCount, purgeProject } from "../project-purge.js";
import { reconcileSessionProjects } from "../session-watcher.js";
import { invalidateProjectFolderCache } from "../sessions/common.js";
import { kbContext } from "./knowledge.js";

const app = createRouter();
const logger = createLogger("api:projects");

/**
 * A project's folder is its session identity; re-map known sessions after it
 * changes. This shells out to git per unmapped folder, so it runs in the
 * background: the response must not wait for the whole workspace, and the
 * published change events refresh open clients.
 */
export function reassignSessions(): void {
  invalidateProjectFolderCache();
  void reconcileSessionProjects().catch((error) =>
    logger.error("Session project reassignment failed", error),
  );
}

const WorkspaceSchema = WorkspaceEnvironmentSchema;

const ProjectHostSchema = z.string().trim().regex(ALIAS_PATTERN).openapi({
  description:
    'Execution host for this project: an SSH alias, "local" for this ORC server, or null to inherit Settings default.',
});

const ProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    status: z.enum(["active", "archived", "paused"]),
    scope: z.string().nullable(),
    host: ProjectHostSchema.nullable(),
    git_remote_url: z.string().nullable(),
    learnings_enabled: z.boolean(),
    github_sync: GithubSyncConfigSchema.nullable(),
    github_sync_state: GithubSyncStateSchema.nullable(),
    tags: z.array(z.string()).nullable(),
    obsidian_path: z.string().nullable(),
    max_workers: z.number().int().nullable(),
    upload_directory: z.string().nullable(),
    workspace: WorkspaceSchema,
    archived_at: z.string().datetime().nullable(),
    delete_after: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi("Project");

const CreateProjectSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .min(1)
      .max(100),
    description: z.string().optional(),
    status: z.enum(["active", "archived", "paused"]).optional().default("active"),
    scope: z.string().optional(),
    host: ProjectHostSchema.nullable().optional(),
    git_remote_url: GitRemoteUrlSchema.optional(),
    learnings_enabled: z.boolean().optional(),
    github_sync: GithubSyncConfigSchema.nullable().optional(),
    tags: z.array(z.string()).optional(),
    obsidian_path: z.string().optional(),
    max_workers: z.number().int().min(1).optional(),
    upload_directory: UploadDirectorySchema.nullable().optional(),
    workspace: WorkspaceSchema.optional(),
  })
  .openapi("CreateProject");

const UpdateProjectSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .min(1)
      .max(100)
      .optional(),
    description: z.string().nullable().optional(),
    status: z.enum(["active", "archived", "paused"]).optional(),
    scope: z.string().nullable().optional(),
    host: ProjectHostSchema.nullable().optional(),
    git_remote_url: GitRemoteUrlSchema.optional(),
    learnings_enabled: z.boolean().optional(),
    github_sync: GithubSyncConfigSchema.nullable().optional(),
    tags: z.array(z.string()).nullable().optional(),
    obsidian_path: z.string().optional(),
    max_workers: z.number().int().min(1).nullable().optional(),
    upload_directory: UploadDirectorySchema.nullable().optional(),
    workspace: WorkspaceSchema.optional(),
  })
  .openapi("UpdateProject");

const listRoute = createRoute({
  method: "get",
  path: "/projects",
  tags: ["Projects"],
  summary: "List projects",
  request: {
    query: z.object({
      status: z.enum(["active", "archived", "paused"]).optional(),
      tag: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
      offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    }),
  },
  responses: {
    200: {
      description: "Projects",
      content: {
        "application/json": {
          schema: z
            .object({
              projects: z.array(ProjectSchema),
              offset: z.number().int(),
              limit: z.number().int(),
              next_offset: z.number().int().nullable(),
            })
            .openapi("ProjectPage"),
        },
      },
    },
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/projects/{id}",
  tags: ["Projects"],
  summary: "Get project by ID",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Project",
      content: { "application/json": { schema: ProjectSchema } },
    },
  },
});

const createRoute_ = createRoute({
  method: "post",
  path: "/projects",
  tags: ["Projects"],
  summary: "Create project",
  request: {
    body: { content: { "application/json": { schema: CreateProjectSchema } } },
  },
  responses: {
    201: {
      description: "Created",
      content: { "application/json": { schema: ProjectSchema } },
    },
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: "/projects/{id}",
  tags: ["Projects"],
  summary: "Update project",
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: UpdateProjectSchema } } },
  },
  responses: {
    200: {
      description: "Updated",
      content: { "application/json": { schema: ProjectSchema } },
    },
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/projects/{id}",
  tags: ["Projects"],
  summary: "Delete project (archive now, purge after ttl_days)",
  description:
    "Deleting archives the project and schedules permanent removal after ttl_days (default 30). " +
    "PATCH status active before then restores it. ttl_days=0 purges immediately, which cannot be undone.",
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({ ttl_days: TtlDaysSchema }),
  },
  responses: {
    202: {
      description: "Archived; permanent deletion is scheduled",
      content: { "application/json": { schema: ProjectSchema } },
    },
    204: { description: "Deleted immediately (ttl_days=0)" },
    409: { description: "Project still owns knowledge bases or assigned skills" },
  },
});

const restoreRoute = createRoute({
  method: "post",
  path: "/projects/{id}/restore",
  tags: ["Projects"],
  summary: "Restore an archived project and cancel its scheduled deletion",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Restored",
      content: { "application/json": { schema: ProjectSchema } },
    },
    404: { description: "Project not found" },
  },
});

const getByNameRoute = createRoute({
  method: "get",
  path: "/projects/by-name/{name}",
  tags: ["Projects"],
  summary: "Get project by name (case-insensitive)",
  request: { params: z.object({ name: z.string() }) },
  responses: {
    200: {
      description: "Project",
      content: { "application/json": { schema: ProjectSchema } },
    },
  },
});

const summaryRoute = createRoute({
  method: "get",
  path: "/projects/{id}/summary",
  tags: ["Projects"],
  summary: "Get project summary with task/memory/job counts",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Project summary",
      content: {
        "application/json": {
          schema: z.object({
            project: ProjectSchema,
            tasks: z.object({
              total: z.number(),
              by_status: z.record(z.string(), z.number()),
            }),
            memories: z.number(),
            jobs: z.number(),
          }),
        },
      },
    },
  },
});

/** Keeps the job-environment secret contract: a null value keeps the stored secret or fails as 400. */
function prepareWorkspace(
  input: WorkspaceEnvironment,
  previous: WorkspaceEnvironment,
): WorkspaceEnvironment {
  try {
    return storeWorkspaceEnvironment(input, previous);
  } catch {
    throw new ValidationError(
      "Cannot keep a secret that was not previously saved. Enter its value.",
    );
  }
}

function toDto(p: typeof projects.$inferSelect) {
  return {
    ...p,
    learnings_enabled: !!projectLearnings(getSqlite(), p.id)?.enabled,
    host: p.host ?? null,
    max_workers: p.max_workers ?? null,
    upload_directory: p.upload_directory ?? null,
    git_remote_url: p.git_remote_url ?? null,
    workspace: publicWorkspaceEnvironment(p.workspace),
    archived_at: p.archived_at?.toISOString() ?? null,
    delete_after: p.delete_after?.toISOString() ?? null,
    created_at: p.created_at.toISOString(),
    updated_at: p.updated_at.toISOString(),
  };
}

function rawToDto(row: Record<string, unknown>) {
  return {
    ...row,
    learnings_enabled: !!projectLearnings(getSqlite(), String(row.id))?.enabled,
    tags: typeof row.tags === "string" ? JSON.parse(row.tags) : row.tags,
    github_sync:
      typeof row.github_sync === "string" ? JSON.parse(row.github_sync) : row.github_sync,
    github_sync_state:
      typeof row.github_sync_state === "string"
        ? JSON.parse(row.github_sync_state)
        : row.github_sync_state,
    workspace: publicWorkspaceEnvironment(row.workspace),
    archived_at:
      row.archived_at == null ? null : new Date((row.archived_at as number) * 1000).toISOString(),
    delete_after:
      row.delete_after == null ? null : new Date((row.delete_after as number) * 1000).toISOString(),
    created_at: new Date((row.created_at as number) * 1000).toISOString(),
    updated_at: new Date((row.updated_at as number) * 1000).toISOString(),
  };
}

app.openapi(listRoute, async (c) => {
  const db = getDb();
  const { status, tag, limit, offset } = c.req.valid("query");

  if (tag) {
    const sqlite = (db as unknown as { $client: Database }).$client;
    let sql = `SELECT DISTINCT p.* FROM projects p, json_each(p.tags) AS j WHERE j.value = ?`;
    const params: (string | number)[] = [tag];
    if (status) {
      sql += " AND p.status = ?";
      params.push(status);
    }
    sql += " ORDER BY p.name ASC, p.id ASC LIMIT ? OFFSET ?";
    params.push(limit + 1, offset);
    const rows = sqlite.query(sql).all(...params) as Record<string, unknown>[];
    const mapped = rows.map(rawToDto) as ReturnType<typeof toDto>[];
    return c.json({
      projects: mapped.slice(0, limit),
      offset,
      limit,
      next_offset: mapped.length > limit ? offset + limit : null,
    });
  }

  const conditions = status ? [eq(projects.status, status)] : [];
  const rows = await db.query.projects.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
    limit: limit + 1,
    offset,
    orderBy: (p, { asc }) => [asc(p.name), asc(p.id)],
  });
  return c.json({
    projects: rows.slice(0, limit).map(toDto),
    offset,
    limit,
    next_offset: rows.length > limit ? offset + limit : null,
  });
});

app.openapi(getByNameRoute, async (c) => {
  const db = getDb();
  const { name } = c.req.valid("param");
  const sqlite = (db as unknown as { $client: Database }).$client;
  const row = sqlite
    .query<typeof projects.$inferSelect, string>(
      "SELECT * FROM projects WHERE name = ? COLLATE NOCASE LIMIT 1",
    )
    .get(name);
  if (!row) throw new NotFoundError("Project", name);
  return c.json(rawToDto(row as unknown as Record<string, unknown>) as ReturnType<typeof toDto>);
});

app.openapi(summaryRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!project) throw new NotFoundError("Project", id);

  const sqlite = (db as unknown as { $client: Database }).$client;

  const taskRows = sqlite
    .query<{ status: string; count: number }, string>(
      "SELECT status, COUNT(*) as count FROM tasks WHERE project_id = ? GROUP BY status",
    )
    .all(id);
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of taskRows) {
    byStatus[row.status] = row.count;
    total += row.count;
  }

  const memCount =
    sqlite
      .query<{ count: number }, string>(
        "SELECT COUNT(*) as count FROM memories WHERE project_id = ?",
      )
      .get(id)?.count ?? 0;

  const jobCount =
    sqlite
      .query<{ count: number }, string>("SELECT COUNT(*) as count FROM jobs WHERE project_id = ?")
      .get(id)?.count ?? 0;

  return c.json({
    project: toDto(project),
    tasks: { total, by_status: byStatus },
    memories: memCount,
    jobs: jobCount,
  });
});

app.openapi(getRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!project) throw new NotFoundError("Project", id);
  return c.json(toDto(project));
});

app.openapi(createRoute_, async (c) => {
  const db = getDb();
  const body = c.req.valid("json");
  if (body.github_sync?.enabled && !githubRepository(body.git_remote_url))
    throw new ValidationError("Issue sync requires a github.com repository URL");
  const now = new Date();
  const id = ulid();

  const insert = db.insert(projects).values({
    id,
    name: body.name,
    description: body.description,
    status: body.status,
    scope: body.scope,
    host: body.host,
    git_remote_url: body.git_remote_url,
    github_sync: body.github_sync,
    tags: body.tags,
    obsidian_path: body.obsidian_path,
    max_workers: body.max_workers,
    upload_directory: body.upload_directory,
    archived_at: body.status === "archived" ? now : null,
    workspace: prepareWorkspace(
      body.workspace ?? defaultWorkspaceEnvironment(),
      defaultWorkspaceEnvironment(),
    ),
    created_at: now,
    updated_at: now,
  });

  const knowledge = body.learnings_enabled
    ? withKbJobHooks(await getKnowledgeService())
    : undefined;
  getSqlite()
    .transaction(() => {
      insert.run();
      knowledge?.enableLearnings(kbContext(c), id);
    })
    .immediate();
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!project) throw new Error("Expected project to exist after write");
  clearSetupDismissal();
  reassignSessions();
  return c.json(toDto(project), 201);
});

app.openapi(updateRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const existing = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!existing) throw new NotFoundError("Project", id);

  const nextSync = body.github_sync === undefined ? existing.github_sync : body.github_sync;
  const nextRemote =
    body.git_remote_url === undefined ? existing.git_remote_url : body.git_remote_url;
  if (nextSync?.enabled && !githubRepository(nextRemote))
    throw new ValidationError("Issue sync requires a github.com repository URL");
  const syncChanged =
    JSON.stringify(nextSync) !== JSON.stringify(existing.github_sync) ||
    nextRemote !== existing.git_remote_url;
  const mappingChanged =
    (body.scope !== undefined && body.scope !== existing.scope) ||
    (body.host !== undefined && body.host !== existing.host) ||
    (body.name !== undefined && body.name !== existing.name) ||
    (body.status !== undefined && body.status !== existing.status) ||
    (body.git_remote_url !== undefined && body.git_remote_url !== existing.git_remote_url);
  const update = db
    .update(projects)
    .set({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      // Moving out of archived restores the project and cancels a scheduled deletion;
      // archiving records when it happened (an existing schedule and date are left alone).
      ...(body.status === "archived"
        ? existing.status !== "archived"
          ? { archived_at: new Date() }
          : {}
        : body.status !== undefined
          ? { archived_at: null, delete_after: null }
          : {}),
      ...(body.scope !== undefined ? { scope: body.scope } : {}),
      ...(body.host !== undefined ? { host: body.host } : {}),
      ...(body.git_remote_url !== undefined ? { git_remote_url: body.git_remote_url } : {}),
      ...(body.github_sync !== undefined ? { github_sync: body.github_sync } : {}),
      ...(syncChanged ? { github_sync_state: null } : {}),
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.obsidian_path !== undefined ? { obsidian_path: body.obsidian_path } : {}),
      ...(body.max_workers !== undefined ? { max_workers: body.max_workers } : {}),
      ...(body.upload_directory !== undefined ? { upload_directory: body.upload_directory } : {}),
      ...(body.workspace !== undefined
        ? {
            workspace: prepareWorkspace(
              body.workspace,
              parseWorkspaceEnvironment(existing.workspace),
            ),
          }
        : {}),
      updated_at: new Date(),
    })
    .where(eq(projects.id, id));

  const enabled = body.learnings_enabled;
  if (enabled === undefined) update.run();
  else {
    const knowledge = withKbJobHooks(await getKnowledgeService());
    getSqlite()
      .transaction(() => {
        update.run();
        knowledge.setProjectLearnings(kbContext(c), id, enabled);
      })
      .immediate();
  }

  const updated = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!updated) throw new Error("Expected updated to exist after write");
  if (body.name !== undefined && body.name !== existing.name)
    new NotificationStore(getSqlite()).relabelProject(id, body.name);
  if (mappingChanged) reassignSessions();
  return c.json(toDto(updated));
});

app.openapi(deleteRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const { ttl_days: ttlDays } = c.req.valid("query");
  const existing = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!existing) throw new NotFoundError("Project", id);
  // Knowledge bases and assigned skills are scoped deliberately; deleting the project
  // must not silently re-scope them. The same guard runs again before the purge.
  const sqlite = getSqlite();
  const assignedSkills = projectSkillCount(sqlite, id);
  if (assignedSkills > 0)
    throw new ConflictError(`Project has ${assignedSkills} assigned skills; reassign them first`);
  const kbs = projectKbCount(sqlite, id);
  if (kbs > 0)
    throw new ConflictError(
      `Project has ${kbs} knowledge base${kbs === 1 ? "" : "s"}; delete them first`,
    );
  if (ttlDays === 0) {
    purgeProject(id);
    reassignSessions();
    return new Response(null, { status: 204 });
  }
  const now = new Date();
  scheduleTtl(sqlite, {
    table: "projects",
    id,
    ttlDays,
    now,
    extra: { status: "archived", updated_at: Math.floor(now.getTime() / 1000) },
  });
  const scheduled = await db.query.projects.findFirst({ where: eq(projects.id, id) });
  if (!scheduled) throw new Error("Expected project to exist after scheduling its deletion");
  reassignSessions();
  return c.json(toDto(scheduled), 202);
});

app.openapi(restoreRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const existing = await db.query.projects.findFirst({ where: eq(projects.id, id) });
  if (!existing) throw new NotFoundError("Project", id);
  restoreTtl(getSqlite(), {
    table: "projects",
    id,
    extra: { status: "active", updated_at: Math.floor(Date.now() / 1000) },
  });
  const restored = await db.query.projects.findFirst({ where: eq(projects.id, id) });
  if (!restored) throw new Error("Expected project to exist after restore");
  reassignSessions();
  return c.json(toDto(restored));
});

// --- Project Comments ---

const CommentSchema = z
  .object({
    id: z.string(),
    resource_type: z.string(),
    resource_id: z.string(),
    content: z.string(),
    author: z.string(),
    created_at: z.string().datetime(),
  })
  .openapi("ProjectComment");

const listCommentsRoute = createRoute({
  method: "get",
  path: "/projects/{id}/comments",
  tags: ["Projects"],
  summary: "List project comments",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Comments",
      content: {
        "application/json": {
          schema: z.object({ comments: z.array(CommentSchema) }),
        },
      },
    },
  },
});

const addCommentRoute = createRoute({
  method: "post",
  path: "/projects/{id}/comments",
  tags: ["Projects"],
  summary: "Add a comment to a project",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              content: z.string().min(1),
              author: z.string().optional().default("human"),
            })
            .openapi("AddProjectComment"),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Comment added",
      content: { "application/json": { schema: CommentSchema } },
    },
  },
});

function commentToDto(c: typeof comments.$inferSelect) {
  return { ...c, created_at: c.created_at.toISOString() };
}

app.openapi(listCommentsRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!project) throw new NotFoundError("Project", id);
  const rows = await db.query.comments.findMany({
    where: and(eq(comments.resource_type, "project"), eq(comments.resource_id, id)),
    orderBy: [desc(comments.created_at)],
  });
  return c.json({ comments: rows.map(commentToDto) });
});

app.openapi(addCommentRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const { content, author } = c.req.valid("json");
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, id),
  });
  if (!project) throw new NotFoundError("Project", id);
  const commentId = ulid();
  const now = new Date();
  await db.insert(comments).values({
    id: commentId,
    resource_type: "project",
    resource_id: id,
    content,
    author,
    created_at: now,
  });
  const row = await db.query.comments.findFirst({
    where: eq(comments.id, commentId),
  });
  if (!row) throw new Error("Expected comment to exist after write");
  return c.json(commentToDto(row), 201);
});

export { app as projectsRouter };
