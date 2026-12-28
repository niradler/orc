import { createRoute, z } from "@hono/zod-openapi";
import { ScopeQuerySchema } from "@orcai/core/scope";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite } from "@orcai/db/client";
import { createRouter } from "../lib/router.js";
import { resolveScopeProject } from "../lib/scope.js";

const app = createRouter();
const AuditEntrySchema = z
  .object({
    id: z.string(),
    created_at: z.number(),
    action: z.string(),
    entity_type: z.string(),
    project_id: z.string().nullable(),
    actor: z.string().nullable(),
    session_id: z.string().nullable(),
    subject_ids: z.array(z.string()),
    result_ids: z.array(z.string()),
    note: z.string().nullable(),
    snapshot: z.unknown().nullable(),
  })
  .openapi("AuditEntry");
app.openapi(
  createRoute({
    method: "get",
    path: "/audit",
    tags: ["Audit"],
    summary: "Read the central audit log",
    request: {
      query: ScopeQuerySchema.extend({
        scope: z.enum(["global", "all"]).optional(),
        entity_type: z
          .enum([
            "memory",
            "skill",
            "kb",
            "notification",
            "human_request",
            "project_secret",
            "job_run",
            "settings",
            "task",
            "job",
            "rule",
            "terminal",
            "auth",
          ])
          .optional(),
        session_id: z.string().min(1).max(200).optional(),
        since: z.coerce.number().int().min(0).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        snapshot: z.enum(["preview", "full"]).default("full").openapi({
          description:
            "Preview substitutes a bounded metadata marker for stored snapshots larger than 4096 bytes. Full preserves the original snapshot; stored audit data is never truncated.",
        }),
      }),
    },
    responses: {
      200: {
        description: "Audit entries including preserved prior rows",
        content: {
          "application/json": { schema: z.object({ entries: z.array(AuditEntrySchema) }) },
        },
      },
    },
  }),
  (c) => {
    const input = c.req.valid("query");
    return c.json({
      entries: new AuditLog(getSqlite()).list({
        projectId:
          input.scope === "all"
            ? undefined
            : resolveScopeProject({ project_id: input.project_id, scope: input.scope }),
        entityType: input.entity_type,
        sessionId: input.session_id,
        since: input.since,
        limit: input.limit,
        snapshot: input.snapshot,
      }),
    });
  },
);

export { app as auditRouter };
