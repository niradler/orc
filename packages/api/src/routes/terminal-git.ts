import { createRoute, z } from "@hono/zod-openapi";
import { parseDraftCheckoutId } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import type { ExecHost } from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { prepareSessionDirectory } from "@orcai/core/session-dir";
import { previewSession } from "../desktop-preview/session.js";
import { checkoutFiles, resolveCheckoutFile, saveCheckoutFile } from "../git/files.js";
import { checkoutGithubFeed, GithubCiSchema } from "../git/github.js";
import { commitStaged, gitDiff, gitStatus, stageFiles, switchBranch } from "../git/panel.js";
import {
  PullCommentInputSchema,
  PullReviewSchema,
  postPullComment,
  readPullReview,
  terminalPullContext,
} from "../git/pull-review.js";
import { worktreeDeps } from "../git/registry.js";
import { trackedWorktrees } from "../git/worktrees.js";
import { createRouter } from "../lib/router.js";
import { observeCheckout } from "../realtime/sources.js";
import { selectedTerminalHost } from "../terminals/host.js";
import {
  launchDeps,
  requireTerminals,
  sessionDirDeps,
  terminalHost,
} from "../terminals/service.js";
import { WorktreeSchema } from "./git.js";

const app = createRouter();
const params = z.object({ id: z.string().min(1) });
// A chat session's folder is a checkout too: Git must work before (or without)
// a terminal, so an id that is not a terminal falls back to its chat session.
// Terminals may be disabled entirely; that only rules out terminal ids.
async function folder(id: string): Promise<{ host: ExecHost; cwd: string }> {
  const draft = parseDraftCheckoutId(id);
  if (draft) {
    const host = selectedTerminalHost(loadConfig(), draft.host);
    observeCheckout(host, draft.cwd);
    return { host, cwd: draft.cwd };
  }
  let host: ExecHost;
  let cwd: string | null;
  try {
    requireTerminals(loadConfig());
    ({ host, cwd } = terminalHost(id));
  } catch (error) {
    if (!(error instanceof NotFoundError || error instanceof ForbiddenError)) throw error;
    ({ host, cwd } = await previewSession(id));
  }
  if (!cwd) throw new ValidationError("This checkout has no working directory");
  observeCheckout(host, cwd);
  return { host, cwd };
}
const FileSchema = z.object({
  path: z.string(),
  index: z.string(),
  working: z.string(),
  original: z.string().nullable(),
});
const pullParams = params.extend({ number: z.coerce.number().int().positive() });
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/git/pulls/{number}",
    tags: ["GitHub"],
    summary: "Read the current branch PR, changed files and review discussion",
    request: { params: pullParams },
    responses: {
      200: {
        description: "Pull request review",
        content: { "application/json": { schema: PullReviewSchema } },
      },
    },
  }),
  async (c) => {
    const { id, number } = c.req.valid("param");
    const { host, cwd } = await folder(id);
    const { repo, branch, deps } = await terminalPullContext(host, cwd);
    return c.json(await readPullReview(repo, branch, number, deps), 200);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/terminals/{id}/git/pulls/{number}/comments",
    tags: ["GitHub"],
    summary: "Send an explicit general, inline or reply comment to the current branch PR",
    request: {
      params: pullParams,
      body: { required: true, content: { "application/json": { schema: PullCommentInputSchema } } },
    },
    responses: {
      204: { description: "Comment posted" },
      409: { description: "PR changed or closed; draft retained" },
    },
  }),
  async (c) => {
    const { id, number } = c.req.valid("param");
    const { host, cwd } = await folder(id);
    const { repo, branch, deps } = await terminalPullContext(host, cwd);
    await postPullComment(repo, branch, number, c.req.valid("json"), deps);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({
    method: "put",
    path: "/terminals/{id}/files",
    tags: ["Terminals"],
    summary: "Save an existing text file inside a terminal or session checkout",
    request: {
      params,
      body: {
        content: {
          "application/json": {
            schema: z
              .object({
                path: z.string().min(1).max(4096),
                content: z.string().max(200_000),
                original: z.string().max(200_000),
              })
              .strict(),
          },
        },
      },
    },
    responses: {
      204: { description: "File saved" },
      409: { description: "File changed on disk" },
    },
  }),
  async (c) => {
    const body = c.req.valid("json");
    const { host, cwd } = await folder(c.req.valid("param").id);
    await saveCheckoutFile(host, cwd, body.path, body.content, body.original);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/files/resolve",
    tags: ["Terminals"],
    summary: "Resolve a mentioned path to an existing file inside a terminal or session checkout",
    description:
      "Accepts absolute, `~/`, `file://`, working-folder-relative and checkout-relative paths. A relative path that is not found directly falls back to the closest tracked or untracked file ending with it.",
    request: {
      params,
      query: z.object({ target: z.string().min(1).max(4096) }),
    },
    responses: {
      200: {
        description: "Checkout-relative path of the existing entry",
        content: {
          "application/json": {
            schema: z.object({ path: z.string(), directory: z.boolean() }),
          },
        },
      },
      404: { description: "No matching file in this checkout" },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    return c.json(await resolveCheckoutFile(host, cwd, c.req.valid("query").target), 200);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/files",
    tags: ["Terminals"],
    summary: "Browse or preview files inside a terminal or session checkout",
    description:
      "Lists one directory at a time. Dependencies, caches, worktrees and entries matched by .gitignore are left out unless `ignored=1`, which returns them flagged as `ignored`.",
    request: {
      params,
      query: z.object({
        path: z.string().max(4096).default(""),
        ignored: z.enum(["0", "1"]).default("0"),
      }),
    },
    responses: {
      200: {
        description: "Checkout files",
        content: {
          "application/json": {
            schema: z.object({
              root: z.string(),
              path: z.string(),
              entries: z
                .array(
                  z.object({
                    name: z.string(),
                    path: z.string(),
                    directory: z.boolean(),
                    ignored: z.boolean().optional(),
                  }),
                )
                .nullable(),
              content: z.string().nullable(),
              binary: z.boolean(),
              truncated: z.boolean(),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    const { path, ignored } = c.req.valid("query");
    return c.json(await checkoutFiles(host, cwd, path, ignored === "1"), 200);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/terminals/{id}/git/switch",
    tags: ["Git"],
    summary: "Switch a clean checkout to a local branch",
    request: {
      params,
      body: {
        content: {
          "application/json": {
            schema: z.object({ branch: z.string().min(1).max(1024) }),
          },
        },
      },
    },
    responses: { 204: { description: "Switched" } },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    await switchBranch(host, cwd, c.req.valid("json").branch);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/git/github",
    tags: ["GitHub"],
    summary: "Open pull requests for this checkout's current branch",
    request: { params },
    responses: {
      200: {
        description: "Checkout GitHub feed",
        content: {
          "application/json": {
            schema: z.object({
              auth: z.enum(["gh", "token", "none"]),
              unavailable_reason: z.enum(["no_remote", "detached_head"]).optional(),
              login: z.string().nullable(),
              truncated: z.boolean(),
              errors: z.array(z.object({ repo: z.string(), error: z.string() })),
              items: z.array(
                z.object({
                  repo: z.string(),
                  number: z.number(),
                  title: z.string(),
                  url: z.string(),
                  kind: z.enum(["issue", "pr"]),
                  state: z.string(),
                  branch: z.string().nullable(),
                  assignees: z.array(z.string()),
                  task_ids: z.array(z.string()),
                  ci: GithubCiSchema.nullable().optional(),
                }),
              ),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    return c.json(await checkoutGithubFeed(host, cwd), 200);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/git/status",
    tags: ["Git"],
    summary: "Git status for a terminal or chat session checkout",
    request: { params },
    responses: {
      200: {
        description: "Status",
        content: {
          "application/json": {
            schema: z.object({
              root: z.string().nullable(),
              branch: z.string().nullable(),
              files: z.array(FileSchema),
              branches: z.array(z.string()),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    return c.json(await gitStatus(host, cwd), 200);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/git/diff",
    tags: ["Git"],
    summary: "Read staged or working diff",
    request: {
      params,
      query: z.object({
        staged: z.enum(["0", "1"]).optional(),
        path: z.string().min(1).optional(),
      }),
    },
    responses: {
      200: {
        description: "Diff",
        content: {
          "application/json": {
            schema: z.object({ diff: z.string(), truncated: z.boolean() }),
          },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    const query = c.req.valid("query");
    if (query.path && !(await gitStatus(host, cwd)).files.some((file) => file.path === query.path))
      throw new ValidationError("Path is not in this checkout's status");
    return c.json(await gitDiff(host, cwd, query.staged === "1", query.path), 200);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/terminals/{id}/git/worktrees",
    tags: ["Git"],
    summary: "Read terminal worktrees",
    request: { params },
    responses: {
      200: {
        description: "Worktrees",
        content: {
          "application/json": {
            schema: z.object({
              root: z.string().nullable(),
              worktrees: z.array(WorktreeSchema),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    return c.json(await trackedWorktrees(cwd, worktreeDeps(host)), 200);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/terminals/{id}/git/stage",
    tags: ["Git"],
    summary: "Stage explicitly selected files",
    request: {
      params,
      body: {
        content: {
          "application/json": {
            schema: z.object({
              paths: z.array(z.string().min(1)).min(1).max(100),
            }),
          },
        },
      },
    },
    responses: { 204: { description: "Staged" } },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    await stageFiles(host, cwd, c.req.valid("json").paths);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/terminals/{id}/git/commit",
    tags: ["Git"],
    summary: "Commit currently staged changes",
    request: {
      params,
      body: {
        content: {
          "application/json": {
            schema: z.object({ message: z.string().trim().min(1).max(10_000) }),
          },
        },
      },
    },
    responses: { 204: { description: "Committed" } },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    await commitStaged(host, cwd, c.req.valid("json").message);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/terminals/{id}/git/worktrees",
    tags: ["Git"],
    summary: "Create a new isolated orc worktree",
    request: { params },
    responses: {
      201: {
        description: "Created",
        content: {
          "application/json": { schema: z.object({ path: z.string() }) },
        },
      },
    },
  }),
  async (c) => {
    const { host, cwd } = await folder(c.req.valid("param").id);
    if (!(await gitStatus(host, cwd)).root) throw new ValidationError("Not a git repository");
    const deps = sessionDirDeps(await launchDeps(loadConfig(), host), host);
    return c.json(
      {
        path: await prepareSessionDirectory({ cwd, worktree: true }, { ...deps, newId: ulid }),
      },
      201,
    );
  },
);

export { app as terminalGitRouter };
