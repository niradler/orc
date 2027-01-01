import { createRoute, z } from "@hono/zod-openapi";
import { ImportResultSchema, ProjectBundleSchema } from "@orcai/core/project-bundle";
import { getDb, getSqlite } from "@orcai/db/client";
import { exportProject, exportTask, importBundle } from "@orcai/db/project-transfer";
import { jobs } from "@orcai/db/schema";
import { syncJob } from "@orcai/runner/scheduler";
import { eq } from "drizzle-orm";
import { createRouter } from "../lib/router.js";
import { refuseLasting } from "../peers/access.js";

const app = createRouter();

app.openapi(
  createRoute({
    method: "post",
    path: "/export",
    tags: ["Transfer"],
    summary: "Export a project, or one task, as a portable bundle with secrets removed",
    request: {
      body: {
        content: {
          "application/json": {
            schema: z
              .object({
                project: z.string().min(1).optional(),
                task: z.string().min(1).optional(),
              })
              .strict()
              .refine((input) => Boolean(input.project) !== Boolean(input.task), {
                message: "Provide either a project or a task",
              }),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Bundle. Secrets are listed in needs_reentry and are not included.",
        content: { "application/json": { schema: ProjectBundleSchema } },
      },
      404: { description: "Project or task not found" },
    },
  }),
  (c) => {
    const input = c.req.valid("json");
    const bundle = input.task
      ? exportTask(getSqlite(), input.task)
      : exportProject(getSqlite(), input.project ?? "");
    return c.json(bundle);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/import",
    tags: ["Transfer"],
    summary:
      "Import a project bundle. Webhook secrets are issued again and returned once. Memories are held for review.",
    request: {
      query: z.object({
        overwrite: z.enum(["true", "false"]).optional().openapi({
          description: "Replace a project that already exists here",
        }),
      }),
      body: { content: { "application/json": { schema: ProjectBundleSchema } } },
    },
    responses: {
      200: {
        description: "What was imported, what was skipped, and secrets that must be entered again",
        content: { "application/json": { schema: ImportResultSchema } },
      },
      400: { description: "Bundle is not valid" },
      409: { description: "The import would replace something; send overwrite=true to do so" },
    },
  }),
  (c) => {
    const { overwrite } = c.req.valid("query");
    const bundle = c.req.valid("json");
    if (bundle.webhooks.length) refuseLasting();
    const result = importBundle(getSqlite(), bundle, {
      overwrite: overwrite === "true",
      onJob: (row) => {
        const id = typeof row.id === "string" ? row.id : "";
        const job = id ? getDb().select().from(jobs).where(eq(jobs.id, id)).get() : undefined;
        if (job) syncJob(job);
      },
    });
    return c.json(result);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/import/memories",
    tags: ["Transfer"],
    summary: "Import only a project bundle's memories, after reviewing them",
    request: {
      query: z.object({
        overwrite: z.enum(["true", "false"]).optional().openapi({
          description: "Replace memories that are different here",
        }),
      }),
      body: { content: { "application/json": { schema: ProjectBundleSchema } } },
    },
    responses: {
      200: {
        description: "How many memories were imported",
        content: { "application/json": { schema: ImportResultSchema } },
      },
      400: { description: "Bundle is not valid, or its project is not here yet" },
      409: { description: "Some memories are different here; send overwrite=true to replace them" },
    },
  }),
  (c) =>
    c.json(
      importBundle(getSqlite(), c.req.valid("json"), {
        overwrite: c.req.valid("query").overwrite === "true",
        memoriesOnly: true,
      }),
    ),
);

export const transferRouter = app;
