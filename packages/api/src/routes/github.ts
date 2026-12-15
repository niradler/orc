import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { NotFoundError } from "@orcai/core/errors";
import { GithubIssueUrlSchema, GithubSyncStateSchema } from "@orcai/core/github-sync";
import { getDb } from "@orcai/db/client";
import { projects } from "@orcai/db/schema";
import { eq } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { githubFeed, readGithubIssue } from "../git/github.js";
import {
  createIssue,
  editIssue,
  GithubIssueCommentSchema,
  GithubIssueCreatedSchema,
  GithubIssueCreateSchema,
  GithubIssueDiscussionSchema,
  GithubIssueEditSchema,
  GithubIssueOptionsSchema,
  GithubIssueRelatedSchema,
  GithubIssueRepositoriesSchema,
  GithubIssueRepositoryQuerySchema,
  GithubIssueSearchSchema,
  GithubManageIssueSchema,
  issueRepositories,
  postIssueComment,
  readIssueDiscussion,
  readIssueOptions,
  readIssueRelated,
  readNewIssueOptions,
  searchGithubIssues,
} from "../git/issue-management.js";
import { syncGithubProject } from "../git/issue-sync.js";
import { createRouter } from "../lib/router.js";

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

  const issueQuery = z.object({ url: GithubIssueUrlSchema });
  const result = <T extends z.ZodType>(schema: T) => ({
    description: "GitHub response",
    content: { "application/json": { schema } },
  });
  app.use("/github/new-issue", bodyLimit({ maxSize: 400_000 }));
  app.use("/github/issue-detail", bodyLimit({ maxSize: 400_000 }));
  app.use("/github/issue-detail/comment", bodyLimit({ maxSize: 400_000 }));
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue-search",
      tags: ["GitHub"],
      request: {
        query: z.object({
          project_id: z.string().max(256).optional(),
          q: z.string().trim().min(1).max(150),
        }),
      },
      responses: { 200: result(GithubIssueSearchSchema) },
    }),
    async (c) => {
      const { project_id, q } = c.req.valid("query");
      c.header("Cache-Control", "no-store");
      return c.json(await searchGithubIssues(project_id, q, c.req.raw.signal), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue-detail",
      tags: ["GitHub"],
      request: {
        query: issueQuery.extend({ page: z.coerce.number().int().min(1).max(100).default(1) }),
      },
      responses: { 200: result(GithubIssueDiscussionSchema) },
    }),
    async (c) => {
      const { url, page } = c.req.valid("query");
      c.header("Cache-Control", "no-store");
      return c.json(await readIssueDiscussion(url, page, c.req.raw.signal), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue-detail/options",
      tags: ["GitHub"],
      request: { query: issueQuery },
      responses: { 200: result(GithubIssueOptionsSchema) },
    }),
    async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await readIssueOptions(c.req.valid("query").url, c.req.raw.signal), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue-detail/related",
      tags: ["GitHub"],
      request: { query: issueQuery },
      responses: { 200: result(GithubIssueRelatedSchema) },
    }),
    async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await readIssueRelated(c.req.valid("query").url, c.req.raw.signal), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "patch",
      path: "/github/issue-detail",
      tags: ["GitHub"],
      request: {
        query: issueQuery.extend({ expected: z.string().datetime() }),
        body: { content: { "application/json": { schema: GithubIssueEditSchema } } },
      },
      responses: { 200: result(GithubManageIssueSchema) },
    }),
    async (c) =>
      c.json(
        await editIssue(
          c.req.valid("query").url,
          c.req.valid("json"),
          c.req.valid("query").expected,
        ),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/github/issue-detail/comment",
      tags: ["GitHub"],
      request: {
        query: issueQuery,
        body: {
          content: {
            "application/json": {
              schema: z.object({ body: z.string().trim().min(1).max(65_536) }).strict(),
            },
          },
        },
      },
      responses: { 201: result(GithubIssueCommentSchema) },
    }),
    async (c) =>
      c.json(await postIssueComment(c.req.valid("query").url, c.req.valid("json").body), 201),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issue-repositories",
      tags: ["GitHub"],
      request: { query: z.object({ project_id: z.string().max(256).optional() }) },
      responses: { 200: result(GithubIssueRepositoriesSchema) },
    }),
    async (c) => c.json(await issueRepositories(c.req.valid("query").project_id), 200),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/new-issue/options",
      tags: ["GitHub"],
      request: { query: GithubIssueRepositoryQuerySchema },
      responses: { 200: result(GithubIssueOptionsSchema) },
    }),
    async (c) => {
      const { repo, project_id } = c.req.valid("query");
      c.header("Cache-Control", "no-store");
      return c.json(await readNewIssueOptions(repo, project_id, c.req.raw.signal), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/github/new-issue",
      tags: ["GitHub"],
      request: { body: { content: { "application/json": { schema: GithubIssueCreateSchema } } } },
      responses: { 201: result(GithubIssueCreatedSchema) },
    }),
    async (c) => c.json(await createIssue(c.req.valid("json")), 201),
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
      const query = c.req.valid("query");
      return c.json(await readFeed(query.project_id, query.filter), 200);
    },
  );

  return app;
}
export const githubRouter = createGithubRouter();
