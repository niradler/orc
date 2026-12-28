import { createHash } from "node:crypto";
import { createRoute, z } from "@hono/zod-openapi";
import { AgentInstanceIdSchema } from "@orcai/core/chat";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { getSqlite } from "@orcai/db/client";
import { MEMORY_DESCRIPTION_MAX, MEMORY_PRIORITY_MAX, MemoryStore } from "@orcai/db/memories";
import {
  exportNativeMemories,
  exportNativeMemoryContents,
  importNativeMemories,
  importNativeMemoryContents,
  listNativeMemorySources,
  planMemoryExport,
  planMemoryExportContents,
  previewMemoryImport,
  previewMemoryImportContents,
} from "@orcai/db/memory-transfer";
import { readSourceFromHeader } from "@orcai/db/read-usage";
import type { Context } from "hono";
import { secretMatches } from "../lib/access-tokens.js";
import { createRouter } from "../lib/router.js";

const app = createRouter();
const ORC_SOURCE_HEADER = "X-Orc-Source";
const API_AUTHOR = "api";

const PrioritySchema = z
  .number()
  .int()
  .min(0)
  .max(MEMORY_PRIORITY_MAX)
  .nullable()
  .openapi({ description: "0-100, higher loads first in context; null = not scored" });
const ReadsBySourceSchema = z.object({
  mcp: z.number().int(),
  cli: z.number().int(),
  api: z.number().int(),
  ui: z.number().int(),
});
const MemorySchema = z
  .object({
    project_id: z.string(),
    name: z.string(),
    description: z.string(),
    content: z.string(),
    priority: z.number().int().nullable(),
    author: z.string(),
    session_id: z.string().nullable(),
    created_at: z.number().int(),
    updated_at: z.number().int(),
  })
  .openapi("Memory");
const MemoryListItemSchema = MemorySchema.omit({ content: true })
  .extend({
    key: z.string(),
    read_count: z.number().int(),
    reads_by_source: ReadsBySourceSchema,
    last_read_at: z.number().int().nullable(),
    activity_at: z.number().int(),
  })
  .openapi("MemoryListItem");
const SnapshotSchema = z.object({
  description: z.string(),
  content: z.string(),
  priority: z.number().int().nullable(),
});
const MemoryChangeSchema = z
  .object({
    id: z.string(),
    project_id: z.string(),
    memory_name: z.string(),
    action: z.enum(["memory.created", "memory.updated", "memory.deleted", "memory.reverted"]),
    previous: SnapshotSchema.nullable(),
    current: SnapshotSchema.nullable(),
    reason: z.string().nullable(),
    author: z.string(),
    session_id: z.string().nullable(),
    created_at: z.number().int(),
  })
  .openapi("MemoryChange");

const NameParam = z.object({ name: z.string().min(1).max(64) });
const ProjectQuery = z.object({ project_id: z.string().min(1) });
const Writer = {
  author: z.string().min(1).max(200).optional(),
  session_id: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .openapi({ description: "Native session id of the agent making the change, when known" }),
};
const CreateMemorySchema = z
  .object({
    project_id: z.string().min(1),
    name: z.string().min(1).max(64),
    description: z.string().min(1).max(MEMORY_DESCRIPTION_MAX),
    content: z.string().min(1),
    priority: PrioritySchema.optional(),
    ...Writer,
  })
  .strict()
  .openapi("CreateMemory");
const UpdateMemorySchema = z
  .object({
    project_id: z.string().min(1),
    description: z.string().min(1).max(MEMORY_DESCRIPTION_MAX).optional(),
    content: z.string().min(1).optional(),
    priority: PrioritySchema.optional(),
    reason: z.string().max(2000).optional(),
    ...Writer,
  })
  .strict()
  .openapi("UpdateMemory");

// Agent transports share the API bearer. Only a separately verified operator
// may administer grants or make direct global writes through REST.
function store(c: Context): MemoryStore {
  const expected = process.env.ORC_MEMORY_OPERATOR_SHA256;
  const proof = c.req.header("X-ORC-Memory-Operator");
  const secret = configuredApiSecret(loadConfig().api.secret);
  const operator =
    secret &&
    expected &&
    proof &&
    proof.length >= 32 &&
    proof.length <= 256 &&
    !secretMatches(proof, secret) &&
    secretMatches(createHash("sha256").update(proof).digest("hex"), expected);
  return new MemoryStore(getSqlite(), { principal: operator ? { kind: "operator" } : undefined });
}

app.openapi(
  createRoute({
    method: "put",
    path: "/memory-writers/{instance}",
    tags: ["Memory"],
    summary: "Grant or revoke global memory writes for a named agent",
    request: {
      params: z.object({ instance: AgentInstanceIdSchema }),
      body: {
        required: true,
        content: { "application/json": { schema: z.object({ enabled: z.boolean() }).strict() } },
      },
    },
    responses: {
      200: {
        description: "Current grant",
        content: {
          "application/json": { schema: z.object({ instance: z.string(), enabled: z.boolean() }) },
        },
      },
      403: { description: "Operator required" },
    },
  }),
  (c) => {
    const { instance } = c.req.valid("param");
    const { enabled } = c.req.valid("json");
    store(c).setGlobalWriter(instance, enabled);
    return c.json({ instance, enabled });
  },
);

// Not under /memories/: a memory may be named "limits".
app.openapi(
  createRoute({
    method: "get",
    path: "/memory-limits",
    tags: ["Memory"],
    summary: "Memory size limits (content follows config memory.max_content_chars)",
    responses: {
      200: {
        description: "Limits in characters (code points), priority range 0..priority_max",
        content: {
          "application/json": {
            schema: z
              .object({
                description_max: z.number().int(),
                content_max: z.number().int(),
                priority_max: z.number().int(),
              })
              .openapi("MemoryLimits"),
          },
        },
      },
    },
  }),
  (c) =>
    c.json({
      description_max: MEMORY_DESCRIPTION_MAX,
      content_max: loadConfig().memory.max_content_chars,
      priority_max: MEMORY_PRIORITY_MAX,
    }),
);

app.openapi(
  createRoute({
    method: "get",
    path: "/memories",
    tags: ["Memory"],
    summary: "List memories of a project (or all projects), most read first",
    request: {
      query: z.object({
        project_id: z.string().optional(),
        q: z.string().optional().openapi({ description: "Search name and description" }),
        sort: z.enum(["reads", "recent", "priority"]).optional().openapi({
          description:
            "reads (default): most read first; recent: last read or updated first; priority: highest priority first",
        }),
        limit: z.coerce.number().int().min(1).max(500).optional().default(30),
      }),
    },
    responses: {
      200: {
        description: "Memory list",
        content: {
          "application/json": {
            schema: z.object({ memories: z.array(MemoryListItemSchema), total: z.number().int() }),
          },
        },
      },
    },
  }),
  (c) => {
    const { project_id, q, sort, limit } = c.req.valid("query");
    const memories = store(c).list(project_id ?? null, { q, sort });
    return c.json({ memories: memories.slice(0, limit), total: memories.length });
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/memories/{name}",
    tags: ["Memory"],
    summary: "Read a memory; counts a read for the calling client",
    request: { params: NameParam, query: ProjectQuery },
    responses: {
      200: { description: "Memory", content: { "application/json": { schema: MemorySchema } } },
      404: { description: "Memory not found" },
    },
  }),
  (c) => {
    const source = readSourceFromHeader(c.req.header(ORC_SOURCE_HEADER));
    return c.json(
      store(c).read(c.req.valid("query").project_id, c.req.valid("param").name, source),
    );
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memories",
    tags: ["Memory"],
    summary: "Create a memory (content over the limit belongs in a skill)",
    request: { body: { content: { "application/json": { schema: CreateMemorySchema } } } },
    responses: {
      201: { description: "Created", content: { "application/json": { schema: MemorySchema } } },
      400: { description: "Validation error" },
      409: { description: "A memory with this name already exists in the project" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    return c.json(store(c).create({ ...input, author: input.author ?? API_AUTHOR }), 201);
  },
);

app.openapi(
  createRoute({
    method: "patch",
    path: "/memories/{name}",
    tags: ["Memory"],
    summary: "Update a memory's description, content or priority",
    request: {
      params: NameParam,
      body: { content: { "application/json": { schema: UpdateMemorySchema } } },
    },
    responses: {
      200: { description: "Updated", content: { "application/json": { schema: MemorySchema } } },
      404: { description: "Memory not found" },
    },
  }),
  (c) => {
    const { project_id, author, session_id, reason, ...fields } = c.req.valid("json");
    return c.json(
      store(c).update(project_id, c.req.valid("param").name, fields, {
        author: author ?? API_AUTHOR,
        session_id,
        reason,
      }),
    );
  },
);

app.openapi(
  createRoute({
    method: "delete",
    path: "/memories/{name}",
    tags: ["Memory"],
    summary: "Delete a memory (revertible from its history)",
    request: {
      params: NameParam,
      query: ProjectQuery.extend(Writer),
    },
    responses: {
      204: { description: "Deleted" },
      404: { description: "Memory not found" },
    },
  }),
  (c) => {
    const { project_id, author, session_id } = c.req.valid("query");
    store(c).remove(project_id, c.req.valid("param").name, {
      author: author ?? API_AUTHOR,
      session_id,
    });
    return c.body(null, 204);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/memories/{name}/history",
    tags: ["Memory"],
    summary: "Changes to a memory, newest first",
    request: { params: NameParam, query: ProjectQuery },
    responses: {
      200: {
        description: "Changes",
        content: {
          "application/json": { schema: z.object({ changes: z.array(MemoryChangeSchema) }) },
        },
      },
    },
  }),
  (c) =>
    c.json({
      changes: store(c).history(c.req.valid("query").project_id, c.req.valid("param").name),
    }),
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memories/{name}/revert",
    tags: ["Memory"],
    summary: "Restore the state from before a change, guarded by the latest change id",
    request: {
      params: NameParam,
      body: {
        content: {
          "application/json": {
            schema: z
              .object({
                project_id: z.string().min(1),
                change_id: z.string().min(1),
                expected_change_id: z.string().min(1),
                reason: z.string().trim().min(1).max(2000),
                ...Writer,
              })
              .strict(),
          },
        },
      },
    },
    responses: {
      200: {
        description: "The memory after the revert; null when the revert deleted it",
        content: { "application/json": { schema: z.object({ memory: MemorySchema.nullable() }) } },
      },
      409: { description: "Memory changed since review" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    const memory = store(c).revert(
      input.project_id,
      c.req.valid("param").name,
      input.change_id,
      input.expected_change_id,
      { reason: input.reason, author: input.author ?? "human", session_id: input.session_id },
    );
    return c.json({ memory });
  },
);

const FolderSchema = z
  .string()
  .min(1)
  .max(4096)
  .openapi({ description: "Absolute native memory folder, e.g. ~/.claude/projects/<p>/memory" });
const MemoryFileSchema = z
  .object({
    file: z.string().min(1).max(256).openapi({ description: "File name, not a directory path" }),
    content: z.string().max(65536),
  })
  .strict();
const memoryFiles = z.array(MemoryFileSchema).max(256).optional().openapi({
  description:
    "File contents read by the client. When present, dir is a label and is not opened on the server.",
});
const MemoryNamesSchema = z.array(z.string().min(1).max(64)).max(500);
const MemoryMatchSchema = z
  .object({
    name: z.string(),
    level: z.enum(["identical", "near", "similar"]),
    score: z.number(),
    where: z.enum(["orc", "folder"]),
  })
  .openapi("MemoryMatch");
const NativeMemorySchema = z
  .object({
    file: z.string(),
    name: z.string(),
    description: z.string(),
    status: z.enum(["new", "installed", "duplicate", "conflict", "invalid"]),
    can_replace: z.boolean(),
    match: MemoryMatchSchema.optional(),
    error: z.string().optional(),
  })
  .openapi("NativeMemory");
const MemoryExportItemSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    file: z.string(),
    status: z.enum(["new", "identical", "near", "conflict", "duplicate"]),
    can_overwrite: z.boolean(),
    match: MemoryMatchSchema.optional(),
    reason: z.string().optional(),
  })
  .openapi("MemoryExportItem");
const json = <T extends z.ZodTypeAny>(schema: T) => ({
  body: { content: { "application/json": { schema } } },
});

// Not under /memories/: a memory may be named "import" or "export".
app.openapi(
  createRoute({
    method: "get",
    path: "/memory-transfer/sources",
    tags: ["Memory"],
    summary:
      "List native memory folders: Claude Code project memory (the project's own first) and Codex notes",
    request: { query: z.object({ project_id: z.string().min(1).optional() }) },
    responses: {
      200: {
        description: "Native memory folders",
        content: {
          "application/json": {
            schema: z.object({
              sources: z.array(
                z
                  .object({
                    agent: z.enum(["claude", "codex"]),
                    label: z.string(),
                    dir: z.string(),
                    count: z.number().int(),
                    project_match: z.boolean(),
                  })
                  .openapi("NativeMemorySource"),
              ),
            }),
          },
        },
      },
    },
  }),
  (c) => {
    const projectId = c.req.valid("query").project_id;
    const project = projectId
      ? getSqlite()
          .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
          .get(projectId)
      : null;
    return c.json({ sources: listNativeMemorySources(project?.name) });
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memory-transfer/import/preview",
    tags: ["Memory"],
    summary: "Preview importing a native memory folder, flagging duplicates and near copies",
    request: json(
      z
        .object({ project_id: z.string().min(1), dir: FolderSchema.optional(), files: memoryFiles })
        .strict()
        .refine((input) => input.files !== undefined || input.dir !== undefined, {
          message: "Provide memory file contents or a folder on this server",
        }),
    ),
    responses: {
      200: {
        description: "Each memory file with its status against the project",
        content: {
          "application/json": {
            schema: z
              .object({ dir: z.string(), memories: z.array(NativeMemorySchema) })
              .openapi("MemoryImportPreview"),
          },
        },
      },
      400: { description: "Folder is not absolute or does not exist" },
      404: { description: "Project not found" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    if (input.files)
      return c.json(
        previewMemoryImportContents(
          getSqlite(),
          input.project_id,
          input.files,
          input.dir ?? "",
          store(c),
        ),
      );
    return c.json(previewMemoryImport(getSqlite(), input.project_id, input.dir ?? "", store(c)));
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memory-transfer/import",
    tags: ["Memory"],
    summary: "Import native memory files into a project, skipping duplicates and near copies",
    request: json(
      z
        .object({
          project_id: z.string().min(1),
          dir: FolderSchema.optional(),
          files: memoryFiles,
          memories: z
            .array(
              z
                .object({
                  name: z.string().min(1).max(64),
                  replace: z.boolean().optional().openapi({
                    description: "Update the project memory of the same name (kept in its history)",
                  }),
                })
                .strict(),
            )
            .min(1)
            .max(256),
          ...Writer,
        })
        .strict()
        .refine((input) => input.files !== undefined || input.dir !== undefined, {
          message: "Provide memory file contents or a folder on this server",
        }),
    ),
    responses: {
      200: {
        description: "Imported, replaced and skipped memories",
        content: {
          "application/json": {
            schema: z
              .object({
                imported: z.array(z.string()),
                replaced: z.array(z.string()),
                skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
              })
              .openapi("MemoryImportResult"),
          },
        },
      },
      400: { description: "Invalid folder or selection" },
      404: { description: "Project not found" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    const writer = { author: input.author, session_id: input.session_id };
    if (input.files)
      return c.json(
        importNativeMemoryContents(
          getSqlite(),
          input.project_id,
          input.files,
          input.memories,
          writer,
          store(c),
        ),
      );
    return c.json(
      importNativeMemories(
        getSqlite(),
        input.project_id,
        input.dir ?? "",
        input.memories,
        writer,
        store(c),
      ),
    );
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memory-transfer/export/preview",
    tags: ["Memory"],
    summary: "Preview exporting project memories as native memory files",
    request: json(
      z
        .object({
          project_id: z.string().min(1),
          dir: FolderSchema.optional(),
          files: memoryFiles,
          index: z.boolean().optional().openapi({
            description: "Client will maintain MEMORY.md; ignored when the server reads dir",
          }),
          names: MemoryNamesSchema.optional().openapi({
            description: "Memories to export; all when omitted",
          }),
        })
        .strict()
        .refine((input) => input.files !== undefined || input.dir !== undefined, {
          message: "Provide memory file contents or a folder on this server",
        }),
    ),
    responses: {
      200: {
        description: "What would happen to each memory",
        content: {
          "application/json": {
            schema: z
              .object({
                dir: z.string(),
                index: z.boolean(),
                memories: z.array(MemoryExportItemSchema),
              })
              .openapi("MemoryExportPlan"),
          },
        },
      },
      400: { description: "Folder is not absolute" },
      404: { description: "Project or memory not found" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    if (input.files)
      return c.json(
        planMemoryExportContents(
          getSqlite(),
          input.project_id,
          input.files,
          input.names,
          input.dir ?? "",
          input.index ?? false,
        ),
      );
    return c.json(planMemoryExport(getSqlite(), input.project_id, input.dir ?? "", input.names));
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/memory-transfer/export",
    tags: ["Memory"],
    summary: "Write project memories as native memory files (and MEMORY.md index lines)",
    request: json(
      z
        .object({
          project_id: z.string().min(1),
          dir: FolderSchema.optional(),
          files: memoryFiles,
          index: z.string().nullable().optional().openapi({
            description: "Current MEMORY.md contents, when the client maintains the index",
          }),
          maintain_index: z.boolean().optional(),
          names: MemoryNamesSchema.optional(),
          overwrite: MemoryNamesSchema.optional().openapi({
            description:
              "Memories to write even though the folder has a near copy, conflict or duplicate; replaced files are backed up",
          }),
        })
        .strict()
        .refine((input) => input.files !== undefined || input.dir !== undefined, {
          message: "Provide memory file contents or a folder on this server",
        }),
    ),
    responses: {
      200: {
        description: "Exported and skipped memories",
        content: {
          "application/json": {
            schema: z
              .object({
                dir: z.string(),
                exported: z.array(
                  z.object({
                    name: z.string(),
                    file: z.string(),
                    replaced: z.boolean(),
                    backup: z.string().optional(),
                  }),
                ),
                skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
                index_updated: z.boolean(),
                files: z
                  .array(
                    z.object({
                      name: z.string(),
                      file: z.string(),
                      content: z.string(),
                      replaced: z.boolean(),
                    }),
                  )
                  .optional(),
                index_content: z.string().nullable().optional(),
              })
              .openapi("MemoryExportResult"),
          },
        },
      },
      400: { description: "Folder is not absolute" },
      404: { description: "Project or memory not found" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    if (input.files)
      return c.json(
        exportNativeMemoryContents(getSqlite(), input.project_id, input.files, {
          names: input.names,
          overwrite: input.overwrite,
          dir: input.dir,
          index: input.index,
          maintain_index: input.maintain_index,
        }),
      );
    return c.json(
      exportNativeMemories(getSqlite(), input.project_id, input.dir ?? "", {
        names: input.names,
        overwrite: input.overwrite,
      }),
    );
  },
);

export const memoriesRouter = app;
