import { createRoute, z } from "@hono/zod-openapi";
import { NotFoundError, ValidationError } from "@orcai/core/errors";
import { parseFlowDefinition } from "@orcai/core/flow";
import { readFlow } from "@orcai/core/flow-service";
import { GithubTaskSyncSchema, validateGithubTaskEdit } from "@orcai/core/github-sync";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import type { TaskStatus } from "@orcai/core/types";
import { AgentBackendSchema, TaskPrioritySchema, TaskStatusSchema } from "@orcai/core/types";
import { getDb, getSqlite, projectFolder } from "@orcai/db/client";
import { comments, task_links, tasks } from "@orcai/db/schema";
import { withTaskAudit } from "@orcai/db/task-audit";
import { withTx } from "@orcai/db/tx";
import { addTaskComment, updateTaskStatus } from "@orcai/task-service";
import { and, desc, eq, isNull } from "drizzle-orm";
import { auditActor } from "../lib/audit-actor.js";
import { createRouter } from "../lib/router.js";

const logger = createLogger("api:tasks");

const app = createRouter();

const TaskGitFields = {
  git_repo: z.string().min(1).max(4096).nullable(),
  git_branch: z.string().min(1).max(1024).nullable(),
  git_worktree: z.string().min(1).max(4096).nullable(),
  github_issue: z
    .string()
    .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/)
    .nullable(),
  github_pr: z
    .string()
    .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/)
    .nullable(),
};
const OptionalTaskGitFields = {
  git_repo: TaskGitFields.git_repo.optional(),
  git_branch: TaskGitFields.git_branch.optional(),
  git_worktree: TaskGitFields.git_worktree.optional(),
  github_issue: TaskGitFields.github_issue.optional(),
  github_pr: TaskGitFields.github_pr.optional(),
};

const TaskSchema = z
  .object({
    ...TaskGitFields,
    github_sync: GithubTaskSyncSchema.nullable(),
    id: z.string(),
    project_id: z.string().nullable(),
    title: z.string(),
    body: z.string().nullable(),
    status: TaskStatusSchema,
    priority: TaskPrioritySchema,
    progress: z.number().int(),
    due_at: z.string().datetime().nullable(),
    tags: z.array(z.string()).nullable(),
    author: z.string(),
    claimed_by: z.string().nullable(),
    claim_expires_at: z.string().datetime().nullable(),
    skill_name: z.string().nullable(),
    required_review: z.boolean(),
    agent_backend: z.string().nullable(),
    agent_model: z.string().nullable(),
    max_review_rounds: z.number().int(),
    flow_name: z.string().nullable(),
    flow_override: z.unknown().nullable(),
    comments_count: z.number().int().optional(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi("Task");

const CommentSchema = z
  .object({
    id: z.string(),
    resource_type: z.string(),
    resource_id: z.string(),
    content: z.string(),
    author: z.string(),
    created_at: z.string().datetime(),
  })
  .openapi("Comment");

const CreateTaskSchema = z
  .object({
    ...OptionalTaskGitFields,
    title: z.string().min(1).max(500),
    body: z.string().optional(),
    project_id: z.string().optional(),
    status: z.enum(["todo", "doing", "blocked"]).optional().default("todo"),
    priority: TaskPrioritySchema.optional().default("normal"),
    due_at: z.string().datetime().optional(),
    tags: z.array(z.string()).optional(),
    author: z.string().optional().default("human"),
    skill_name: z.string().optional(),
    required_review: z.boolean().optional().default(true),
    agent_backend: AgentBackendSchema.optional(),
    agent_model: z.string().optional(),
    max_review_rounds: z.number().int().min(1).optional().default(3),
    flow_name: z.string().optional().openapi({
      description: "Flow graph this task runs (defaults to agent_loop.default_flow)",
    }),
    flow_override: z.record(z.string(), z.unknown()).optional().openapi({
      description: "Inline flow definition for this task alone. Takes precedence over flow_name.",
    }),
  })
  .openapi("CreateTask");

const UpdateTaskSchema = z
  .object({
    ...OptionalTaskGitFields,
    title: z.string().min(1).max(500).optional(),
    body: z.string().nullable().optional(),
    status: TaskStatusSchema.optional(),
    priority: TaskPrioritySchema.optional(),
    progress: z.number().int().min(0).max(100).optional(),
    project_id: z.string().nullable().optional(),
    due_at: z.string().datetime().nullable().optional(),
    tags: z.array(z.string()).nullable().optional(),
    comment: z.string().optional(),
    agent_backend: AgentBackendSchema.nullable().optional(),
    agent_model: z.string().optional(),
    skill_name: z.string().nullable().optional(),
    required_review: z.boolean().optional(),
    max_review_rounds: z.number().int().min(1).optional(),
    flow_name: z.string().nullable().optional(),
    flow_override: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .openapi("UpdateTask");

const listRoute = createRoute({
  method: "get",
  path: "/tasks",
  tags: ["Tasks"],
  summary: "List tasks",
  request: {
    query: z.object({
      project_id: z.string().optional(),
      status: TaskStatusSchema.optional(),
      tag: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    }),
  },
  responses: {
    200: {
      description: "Task list",
      content: {
        "application/json": {
          schema: z.object({ tasks: z.array(TaskSchema), total: z.number() }),
        },
      },
    },
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/tasks/{id}",
  tags: ["Tasks"],
  summary: "Get task by ID",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Task",
      content: { "application/json": { schema: TaskSchema } },
    },
  },
});

const createRoute_ = createRoute({
  method: "post",
  path: "/tasks",
  tags: ["Tasks"],
  summary: "Create task",
  request: {
    body: { content: { "application/json": { schema: CreateTaskSchema } } },
  },
  responses: {
    201: {
      description: "Created",
      content: { "application/json": { schema: TaskSchema } },
    },
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: "/tasks/{id}",
  tags: ["Tasks"],
  summary: "Update task",
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: UpdateTaskSchema } } },
  },
  responses: {
    200: {
      description: "Updated",
      content: { "application/json": { schema: TaskSchema } },
    },
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/tasks/{id}",
  tags: ["Tasks"],
  summary: "Delete task",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    204: { description: "Deleted" },
  },
});

const BatchTaskItem = z.object({
  ref: z.string().describe("Temporary reference ID for dependency linking, e.g. 'T1'"),
  title: z.string().min(1).max(500),
  body: z.string().optional(),
  priority: TaskPrioritySchema.optional().default("normal"),
  tags: z.array(z.string()).optional(),
  skill_name: z.string().optional(),
  required_review: z.boolean().optional().default(true),
  agent_backend: AgentBackendSchema.optional(),
  agent_model: z.string().optional(),
  max_review_rounds: z.number().int().min(1).optional().default(3),
  depends_on: z.array(z.string()).optional().describe("Refs of tasks that block this one"),
  subtask_of: z.string().optional().describe("Ref of parent task"),
});

const batchCreateRoute = createRoute({
  method: "post",
  path: "/tasks/batch",
  tags: ["Tasks"],
  summary: "Create multiple tasks with dependency links atomically",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              tasks: z.array(BatchTaskItem).min(1).max(100),
              project_id: z.string().optional(),
              author: z.string().optional().default("agent"),
            })
            .openapi("BatchCreateTasks"),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Created tasks with ref→id mapping",
      content: {
        "application/json": {
          schema: z.object({
            created: z.number(),
            mapping: z.record(z.string(), z.string()),
          }),
        },
      },
    },
  },
});

const listCommentsRoute = createRoute({
  method: "get",
  path: "/tasks/{id}/comments",
  tags: ["Tasks"],
  summary: "List task comments",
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
  path: "/tasks/{id}/comments",
  tags: ["Tasks"],
  summary: "Add a comment to a task",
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
            .openapi("AddComment"),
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

/**
 * Validate the flow fields before they are stored. Left unchecked, a bad
 * `flow_name` or a malformed `flow_override` only surfaces when the task loop
 * tries to run it — by which point the task just blocks itself.
 */
function validateFlowFields(
  body: {
    flow_name?: string | null | undefined;
    flow_override?: Record<string, unknown> | null | undefined;
  },
  projectId: string | null | undefined,
): void {
  if (body.flow_name) {
    if (!readFlow(body.flow_name, projectFolder(projectId)))
      throw new NotFoundError("Flow", body.flow_name);
  }
  if (body.flow_override) {
    const parsed = parseFlowDefinition(body.flow_override);
    if (!parsed.ok) {
      throw new ValidationError(`Invalid flow_override:\n  ${parsed.errors.join("\n  ")}`);
    }
  }
}

function toDto(t: typeof tasks.$inferSelect, commentsCount?: number) {
  return {
    ...t,
    due_at: t.due_at?.toISOString() ?? null,
    claim_expires_at: t.claim_expires_at?.toISOString() ?? null,
    required_review: t.required_review,
    agent_backend: t.agent_backend ?? null,
    agent_model: t.agent_model ?? null,
    max_review_rounds: t.max_review_rounds,
    flow_name: t.flow_name ?? null,
    flow_override: t.flow_override ?? null,
    comments_count: commentsCount ?? 0,
    created_at: t.created_at.toISOString(),
    updated_at: t.updated_at.toISOString(),
  };
}

/**
 * List rows omit the inline graph: `flow_override` is a whole flow definition,
 * and including it turned `GET /tasks` into megabytes. `GET /tasks/{id}` still
 * returns it.
 */
function toListDto(t: typeof tasks.$inferSelect, commentsCount?: number) {
  const { flow_override: _flow_override, ...rest } = toDto(t, commentsCount);
  return { ...rest, flow_override: null };
}

function getCommentsCountMap(taskIds: string[]): Map<string, number> {
  const map = new Map<string, number>();
  if (taskIds.length === 0) return map;
  const sqlite = getSqlite();
  const placeholders = taskIds.map(() => "?").join(",");
  const rows = sqlite
    .query(
      `SELECT resource_id AS id, COUNT(*) AS count FROM comments
       WHERE resource_type = 'task' AND resource_id IN (${placeholders})
       GROUP BY resource_id`,
    )
    .all(...taskIds) as { id: string; count: number }[];
  for (const row of rows) map.set(row.id, row.count);
  return map;
}

function getCommentsCountForTask(id: string): number {
  const sqlite = getSqlite();
  const row = sqlite
    .query(
      "SELECT COUNT(*) AS count FROM comments WHERE resource_type = 'task' AND resource_id = ?",
    )
    .get(id) as { count: number } | null;
  return row?.count ?? 0;
}

function rawToDto(row: Record<string, unknown>, commentsCount?: number) {
  return {
    ...row,
    tags: typeof row.tags === "string" ? JSON.parse(row.tags) : row.tags,
    github_sync:
      typeof row.github_sync === "string" ? JSON.parse(row.github_sync) : row.github_sync,
    // Lists never carry the inline graph — see toListDto.
    flow_override: null,
    comments_count: commentsCount ?? 0,
    due_at: row.due_at ? new Date((row.due_at as number) * 1000).toISOString() : null,
    claim_expires_at: row.claim_expires_at
      ? new Date((row.claim_expires_at as number) * 1000).toISOString()
      : null,
    created_at: new Date((row.created_at as number) * 1000).toISOString(),
    updated_at: new Date((row.updated_at as number) * 1000).toISOString(),
  };
}

function commentToDto(n: typeof comments.$inferSelect) {
  return {
    ...n,
    created_at: n.created_at.toISOString(),
  };
}

app.openapi(listRoute, async (c) => {
  const db = getDb();
  const { project_id, status, tag, limit } = c.req.valid("query");

  if (tag) {
    const sqlite = getSqlite();
    let sql = `SELECT DISTINCT t.* FROM tasks t, json_each(t.tags) AS j WHERE j.value = ?`;
    const params: (string | number)[] = [tag];
    if (project_id === "unassigned") sql += " AND t.project_id IS NULL";
    else if (project_id) {
      sql += " AND t.project_id = ?";
      params.push(project_id);
    }
    if (status) {
      sql += " AND t.status = ?";
      params.push(status);
    }
    sql += " ORDER BY t.updated_at DESC LIMIT ?";
    params.push(limit);
    const rows = sqlite.query(sql).all(...params) as Record<string, unknown>[];
    const ids = rows.map((r) => String(r.id));
    const counts = getCommentsCountMap(ids);
    const mapped = rows.map((r) => rawToDto(r, counts.get(String(r.id)) ?? 0)) as ReturnType<
      typeof toDto
    >[];
    return c.json({ tasks: mapped, total: rows.length });
  }

  const conditions = [];
  if (project_id === "unassigned") conditions.push(isNull(tasks.project_id));
  else if (project_id) conditions.push(eq(tasks.project_id, project_id));
  if (status) conditions.push(eq(tasks.status, status));

  const rows = await db.query.tasks.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
    limit,
    orderBy: [desc(tasks.updated_at)],
  });

  const counts = getCommentsCountMap(rows.map((r) => r.id));
  return c.json({
    tasks: rows.map((r) => toListDto(r, counts.get(r.id) ?? 0)),
    total: rows.length,
  });
});

app.openapi(getRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const task = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!task) throw new NotFoundError("Task", id);
  return c.json(toDto(task, getCommentsCountForTask(id)));
});

app.openapi(createRoute_, async (c) => {
  const db = getDb();
  const body = c.req.valid("json");
  validateFlowFields(body, body.project_id);
  const now = new Date();
  const id = ulid();

  withTaskAudit(getSqlite(), [id], () => {
    db.insert(tasks)
      .values({
        id,
        title: body.title,
        git_repo: body.git_repo,
        git_branch: body.git_branch,
        git_worktree: body.git_worktree,
        github_issue: body.github_issue,
        github_pr: body.github_pr,
        body: body.body,
        project_id: body.project_id,
        status: body.status,
        priority: body.priority,
        ...(body.due_at ? { due_at: new Date(body.due_at) } : {}),
        tags: body.tags,
        author: body.author,
        origin_session_id: auditActor(c).session_id,
        skill_name: body.skill_name,
        required_review: body.required_review ?? true,
        agent_backend: body.agent_backend as string | undefined,
        agent_model: body.agent_model,
        max_review_rounds: body.max_review_rounds ?? 3,
        flow_name: body.flow_name,
        flow_override: body.flow_override,
        created_at: now,
        updated_at: now,
      })
      .run();
  });

  const task = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!task) throw new Error("Expected task to exist after write");
  import("@orcai/runner/flow-pickup")
    .then((m) => m.triggerTaskCheck())
    .catch((err) => logger.warn("triggerTaskCheck failed", { err }));
  return c.json(toDto(task, 0), 201);
});

app.openapi(updateRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const existing = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!existing) throw new NotFoundError("Task", id);
  validateFlowFields(body, body.project_id !== undefined ? body.project_id : existing.project_id);

  validateGithubTaskEdit(existing, body);
  if (body.status && body.status !== existing.status) {
    const result = await updateTaskStatus({
      taskId: id,
      status: body.status as TaskStatus,
      comment: body.comment,
      author: "api",
    });
    if (!result.ok) throw new ValidationError(result.error ?? "Transition failed");
  } else if (body.comment) {
    await addTaskComment(id, body.comment, "api");
  }

  const nonStatusFields = {
    ...(body.git_repo !== undefined ? { git_repo: body.git_repo } : {}),
    ...(body.git_branch !== undefined ? { git_branch: body.git_branch } : {}),
    ...(body.git_worktree !== undefined ? { git_worktree: body.git_worktree } : {}),
    ...(body.github_issue !== undefined ? { github_issue: body.github_issue } : {}),
    ...(body.github_pr !== undefined ? { github_pr: body.github_pr } : {}),
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.body !== undefined ? { body: body.body } : {}),
    ...(body.priority !== undefined ? { priority: body.priority } : {}),
    ...(body.progress !== undefined ? { progress: body.progress } : {}),
    ...(body.project_id !== undefined ? { project_id: body.project_id } : {}),
    ...(body.due_at !== undefined ? { due_at: body.due_at ? new Date(body.due_at) : null } : {}),
    ...(body.tags !== undefined ? { tags: body.tags } : {}),
    ...(body.agent_backend !== undefined ? { agent_backend: body.agent_backend } : {}),
    ...(body.agent_model !== undefined ? { agent_model: body.agent_model } : {}),
    ...(body.skill_name !== undefined ? { skill_name: body.skill_name } : {}),
    ...(body.required_review !== undefined ? { required_review: body.required_review } : {}),
    ...(body.max_review_rounds !== undefined ? { max_review_rounds: body.max_review_rounds } : {}),
    // Setting one clears the other: the override always wins in resolution, so
    // leaving a stale one behind makes `--flow x` look applied while changing
    // nothing.
    ...(body.flow_name !== undefined ? { flow_name: body.flow_name, flow_override: null } : {}),
    ...(body.flow_override !== undefined
      ? { flow_override: body.flow_override, flow_name: null }
      : {}),
  };
  if (Object.keys(nonStatusFields).length > 0) {
    await db
      .update(tasks)
      .set({ ...nonStatusFields, updated_at: new Date() })
      .where(eq(tasks.id, id));
  }

  const updated = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!updated) throw new Error("Expected updated to exist after write");

  import("@orcai/runner")
    .then((m) => m.triggerTaskCheck())
    .catch((err) => logger.warn("triggerTaskCheck failed", { err }));

  return c.json(toDto(updated, getCommentsCountForTask(id)));
});

app.openapi(deleteRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const existing = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!existing) throw new NotFoundError("Task", id);

  // Stop the flow first. The rows cascade, but a live agent session does not: it
  // would keep working (auto-approved) on a task that no longer exists, and keep
  // counting against max_workers until the idle sweep noticed 20 minutes later.
  const { haltFlowRunForTask } = await import("@orcai/runner/flow-runner");
  await haltFlowRunForTask(id, "task was deleted").catch((err) =>
    logger.warn("halting the task's flow before delete failed", { err }),
  );

  withTx((tx) => {
    // Comments are polymorphic (no FK), so they do not cascade with the task.
    tx.delete(comments)
      .where(and(eq(comments.resource_type, "task"), eq(comments.resource_id, id)))
      .run();
    tx.delete(tasks).where(eq(tasks.id, id)).run();
  }, db);
  return new Response(null, { status: 204 });
});

app.openapi(listCommentsRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");

  const task = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!task) throw new NotFoundError("Task", id);

  const rows = await db.query.comments.findMany({
    where: and(eq(comments.resource_type, "task"), eq(comments.resource_id, id)),
    orderBy: [desc(comments.created_at)],
  });

  return c.json({ comments: rows.map(commentToDto) });
});

app.openapi(addCommentRoute, async (c) => {
  const db = getDb();
  const { id } = c.req.valid("param");
  const { content, author } = c.req.valid("json");

  const task = await db.query.tasks.findFirst({ where: eq(tasks.id, id) });
  if (!task) throw new NotFoundError("Task", id);

  const commentId = ulid();
  const now = new Date();
  await db.insert(comments).values({
    id: commentId,
    resource_type: "task",
    resource_id: id,
    content,
    author,
    created_at: now,
  });

  const comment = await db.query.comments.findFirst({
    where: eq(comments.id, commentId),
  });
  if (!comment) throw new Error("Expected comment to exist after write");
  return c.json(commentToDto(comment), 201);
});

app.openapi(batchCreateRoute, async (c) => {
  const db = getDb();
  const { tasks: items, project_id, author } = c.req.valid("json");
  const now = new Date();
  const mapping: Record<string, string> = {};
  const { session_id } = auditActor(c);

  const taskRows = items.map((item) => {
    const id = ulid();
    mapping[item.ref] = id;
    return {
      id,
      title: item.title,
      body: item.body,
      project_id,
      priority: item.priority,
      author,
      origin_session_id: session_id,
      status: "todo" as const,
      tags: item.tags,
      skill_name: item.skill_name,
      required_review: item.required_review ?? true,
      agent_backend: item.agent_backend as string | undefined,
      agent_model: item.agent_model,
      max_review_rounds: item.max_review_rounds ?? 3,
      created_at: now,
      updated_at: now,
    };
  });
  const link = (
    from: string,
    to: string,
    link_type: (typeof task_links.$inferInsert)["link_type"],
  ) => ({
    id: ulid(),
    from_task_id: from,
    to_task_id: to,
    link_type,
    created_at: now,
  });
  const linkRows = items.flatMap((item) => {
    const taskId = mapping[item.ref] as string;
    const blockers = (item.depends_on ?? []).flatMap((dep) => {
      const blockerId = mapping[dep];
      return blockerId ? [link(blockerId, taskId, "blocks")] : [];
    });
    const parentId = item.subtask_of ? mapping[item.subtask_of] : undefined;
    const parent = parentId
      ? [link(taskId, parentId, "subtask_of"), link(parentId, taskId, "parent_of")]
      : [];
    return [...blockers, ...parent];
  });

  withTx((tx) => {
    if (taskRows.length)
      withTaskAudit(
        getSqlite(),
        taskRows.map((task) => task.id),
        () => {
          tx.insert(tasks).values(taskRows).run();
        },
      );
    if (linkRows.length) tx.insert(task_links).values(linkRows).run();
  }, db);

  import("@orcai/runner/flow-pickup")
    .then((m) => m.triggerTaskCheck())
    .catch((err) => logger.warn("triggerTaskCheck failed", { err }));
  return c.json({ created: items.length, mapping }, 201);
});

export { app as tasksRouter };
