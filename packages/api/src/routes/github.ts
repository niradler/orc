import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { loadConfig } from "@orc/core/config";
import { NotFoundError } from "@orc/core/errors";
import { GithubIssueUrlSchema, GithubSyncStateSchema } from "@orc/core/github-sync";
import { getDb } from "@orc/db/client";
import { projects } from "@orc/db/schema";
import { eq } from "drizzle-orm";
import { githubFeed, readGithubIssue } from "../git/github.js";
import { syncGithubProject } from "../git/issue-sync.js";
import { createRouter } from "../lib/router.js";
import { requireTerminals } from "../terminals/service.js";

export function createGithubRouter(
  readFeed: typeof githubFeed = githubFeed,
  syncProject: typeof syncGithubProject = syncGithubProject,
  readIssue: typeof readGithubIssue = readGithubIssue,
): OpenAPIHono {
  const app = createRouter();
  app.openapi(
    createRoute({
      method: "post",
      path: "/projects/{id}/github-sync",
      tags: ["GitHub"],
      summary: "Synchronize a project's GitHub issues and task statuses",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: {
          description: "Sync result; error is non-null for incomplete sync",
          content: { "application/json": { schema: GithubSyncStateSchema } },
        },
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const project = await getDb().query.projects.findFirst({ where: eq(projects.id, id) });
      if (!project) throw new NotFoundError("Project", id);
      return c.json(await syncProject(id), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue",
      tags: ["GitHub"],
      summary: "Read a GitHub issue by its canonical URL",
      request: { query: z.object({ url: GithubIssueUrlSchema }) },
      responses: {
        200: {
          description: "Current issue title and state",
          content: {
            "application/json": {
              schema: z.object({
                title: z.string(),
                state: z.enum(["open", "closed"]),
                state_reason: z.string().nullable(),
              }),
            },
          },
        },
        404: { description: "Reference resolves to a pull request" },
      },
    }),
    async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await readIssue(c.req.valid("query").url), 200);
    },
  );

  const GithubItemSchema = z.object({
    repo: z.string(),
    number: z.number().int(),
    title: z.string(),
    url: z.string(),
    kind: z.enum(["issue", "pr"]),
    state: z.string(),
    branch: z.string().nullable(),
    assignees: z.array(z.string()),
    task_ids: z.array(z.string()),
  });
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/items",
      tags: ["GitHub"],
      summary: "Read GitHub items relevant to known checkouts and task links",
      request: {
        query: z.object({
          project_id: z.string().optional(),
          filter: z
            .enum(["relevant", "assigned", "branches", "all"])
            .optional()
            .default("relevant"),
        }),
      },
      responses: {
        200: {
          description: "GitHub feed and auth status",
          content: {
            "application/json": {
              schema: z.object({
                auth: z.enum(["gh", "token", "none"]),
                login: z.string().nullable(),
                items: z.array(GithubItemSchema),
                errors: z.array(z.object({ repo: z.string(), error: z.string() })),
                truncated: z.boolean(),
              }),
            },
          },
        },
      },
    }),
    async (c) => {
      requireTerminals(loadConfig());
      const query = c.req.valid("query");
      return c.json(await readFeed(query.project_id, query.filter), 200);
    },
  );

  return app;
}
export const githubRouter = createGithubRouter();
