import { createRoute, z } from "@hono/zod-openapi";
import { loadConfig } from "@orcai/core/config";
import { ValidationError } from "@orcai/core/errors";
import { type ExecHost, hostIsDirectory, resolveExecHost } from "@orcai/core/exec-host";
import { getSqlite } from "@orcai/db/client";
import { deleteWorkspaceEnvironment, listWorkspaceEnvironments } from "@orcai/db/workspaces";
import { mergedByPull, worktreePulls } from "../git/github.js";
import { gitBranches } from "../git/panel.js";
import { knownWorktrees, worktreeDeps } from "../git/registry.js";
import { listWorktrees, removeWorktree, samePath, trackedWorktrees } from "../git/worktrees.js";
import { createRouter } from "../lib/router.js";
import { observeCheckout } from "../realtime/sources.js";
import {
  selectedTerminalHost,
  TerminalHostQuerySchema,
  TerminalHostSchema,
} from "../terminals/host.js";
import { requireTerminals } from "../terminals/service.js";

const app = createRouter();

export const WorktreeSchema = z
  .object({
    path: z.string(),
    branch: z.string().nullable(),
    head: z.string().nullable(),
    main: z.boolean(),
    dirty: z.boolean(),
    detached: z.boolean(),
    locked: z.boolean(),
    prunable: z.boolean(),
    merged: z.boolean().optional(),
    upstream_gone: z.boolean().optional(),
    stale: z.boolean().optional(),
    active_terminal: z.string().nullable().optional(),
  })
  .openapi("Worktree");

const listRoute = createRoute({
  method: "get",
  path: "/git/worktrees",
  tags: ["Git"],
  summary: "List the checkouts of the git repo that contains a folder",
  request: { query: z.object({ cwd: z.string().min(1), host: TerminalHostQuerySchema }) },
  responses: {
    200: {
      description: "Worktrees; root is null when the folder is not in a git repo",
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
});

const BranchListSchema = z
  .object({
    root: z.string().nullable(),
    current: z.string().nullable(),
    default_branch: z.string().nullable(),
    local: z.array(z.string()),
    remote: z.array(z.string()),
  })
  .openapi("GitBranches");

const branchesRoute = createRoute({
  method: "get",
  path: "/git/branches",
  tags: ["Git"],
  summary: "List local, remote and default branches for a repo",
  request: { query: z.object({ cwd: z.string().min(1), host: TerminalHostQuerySchema }) },
  responses: {
    200: {
      description: "Branches; root is null when the folder is not in a git repo",
      content: { "application/json": { schema: BranchListSchema } },
    },
  },
});

const removeRoute = createRoute({
  method: "post",
  path: "/git/worktrees/remove",
  tags: ["Git"],
  summary: "Remove a linked worktree of the repo that contains cwd",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            cwd: z.string().min(1),
            host: TerminalHostSchema.optional(),
            path: z.string().min(1),
            force: z.boolean().optional(),
            delete_branch: z.boolean().optional(),
          }),
        },
      },
    },
  },
  responses: {
    204: { description: "Removed" },
  },
});

// These run git in folders on the API machine, so they sit behind the same gate as terminals.
async function checkedFolder(cwd: string, host: ExecHost = resolveExecHost()): Promise<string> {
  if (!(await hostIsDirectory(host, cwd))) throw new ValidationError(`Not a directory: ${cwd}`);
  return cwd;
}

app.openapi(listRoute, async (c) => {
  const config = loadConfig();
  requireTerminals(config);
  const query = c.req.valid("query");
  const host = selectedTerminalHost(config, query.host === "" ? null : query.host);
  const cwd = await checkedFolder(query.cwd, host);
  observeCheckout(host, cwd);
  return c.json(await listWorktrees(cwd, worktreeDeps(host)), 200);
});

app.openapi(branchesRoute, async (c) => {
  const config = loadConfig();
  requireTerminals(config);
  const query = c.req.valid("query");
  const host = selectedTerminalHost(config, query.host === "" ? null : query.host);
  const cwd = await checkedFolder(query.cwd, host);
  return c.json(await gitBranches(host, cwd), 200);
});

function forgetWorkspace(path: string, platform: NodeJS.Platform): void {
  const sqlite = getSqlite();
  for (const row of listWorkspaceEnvironments(sqlite))
    if (samePath(row.worktree_path, path, platform))
      deleteWorkspaceEnvironment(sqlite, row.worktree_path);
}

app.openapi(removeRoute, async (c) => {
  const config = loadConfig();
  requireTerminals(config);
  const body = c.req.valid("json");
  const host = selectedTerminalHost(config, body.host);
  const deps = worktreeDeps(host);
  await removeWorktree(
    {
      cwd: await checkedFolder(body.cwd, host),
      path: body.path,
      force: body.force,
      delete_branch: body.delete_branch,
    },
    deps,
  );
  forgetWorkspace(body.path, deps.platform);
  return c.body(null, 204);
});

const ListingSchema = z.object({
  root: z.string().nullable(),
  worktrees: z.array(WorktreeSchema),
});
app.openapi(
  createRoute({
    method: "get",
    path: "/git/registry",
    tags: ["Git"],
    summary: "Track worktrees across project scopes and recent terminals",
    request: { query: z.object({ project_id: z.string().optional() }) },
    responses: {
      200: {
        description: "Known repositories",
        content: {
          "application/json": {
            schema: z.object({
              repos: z.array(ListingSchema),
              errors: z.array(z.object({ cwd: z.string(), error: z.string() })),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    requireTerminals(loadConfig());
    return c.json(await knownWorktrees(c.req.valid("query").project_id), 200);
  },
);

app.openapi(
  createRoute({
    method: "post",
    path: "/git/worktrees/cleanup",
    tags: ["Git"],
    summary: "Safely clean selected merged or missing worktrees",
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({
              items: z
                .array(
                  z.object({
                    cwd: z.string().min(1),
                    path: z.string().min(1),
                    delete_branch: z.boolean().optional(),
                  }),
                )
                .min(1)
                .max(100),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Per-worktree results",
        content: {
          "application/json": {
            schema: z.object({
              results: z.array(
                z.object({
                  path: z.string(),
                  removed: z.boolean(),
                  error: z.string().nullable(),
                }),
              ),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    requireTerminals(loadConfig());
    const host = resolveExecHost();
    const deps = worktreeDeps(host);
    const results: { path: string; removed: boolean; error: string | null }[] = [];
    for (const item of c.req.valid("json").items) {
      try {
        const listing = await trackedWorktrees(await checkedFolder(item.cwd), deps);
        const tree = listing.worktrees.find((tree) =>
          samePath(tree.path, item.path, deps.platform),
        );
        if (!tree || tree.main || tree.dirty || tree.locked || tree.active_terminal)
          throw new ValidationError(
            "Only clean, inactive, unlocked merged or missing worktrees can be bulk cleaned",
          );
        const prMerged =
          !tree.merged &&
          !tree.prunable &&
          Boolean(tree.branch) &&
          (await mergedByPull(host, listing.root ?? item.cwd, tree.branch ?? "", tree.head));
        if (!tree.merged && !tree.prunable && !prMerged)
          throw new ValidationError(
            "Only clean, inactive, unlocked merged or missing worktrees can be bulk cleaned",
          );
        await removeWorktree(
          { ...item, merged_head: prMerged ? (tree.head ?? undefined) : undefined },
          deps,
        );
        forgetWorkspace(item.path, deps.platform);
        results.push({ path: item.path, removed: true, error: null });
      } catch (error) {
        results.push({
          path: item.path,
          removed: false,
          error: error instanceof Error ? error.message : "Cleanup failed",
        });
      }
    }
    return c.json({ results }, 200);
  },
);

const BranchPullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  head_sha: z.string().nullable(),
});
app.openapi(
  createRoute({
    method: "get",
    path: "/git/registry/pulls",
    tags: ["Git"],
    summary: "Match the branches of known worktrees to their GitHub pull requests",
    request: { query: z.object({ project_id: z.string().optional() }) },
    responses: {
      200: {
        description: "Pull requests keyed by branch, per repository",
        content: {
          "application/json": {
            schema: z.object({
              auth: z.enum(["gh", "token", "none"]),
              repos: z.array(
                z.object({
                  root: z.string(),
                  repo: z.string(),
                  pulls: z.record(z.string(), BranchPullSchema),
                }),
              ),
              errors: z.array(z.object({ repo: z.string(), error: z.string() })),
            }),
          },
        },
      },
    },
  }),
  async (c) => {
    requireTerminals(loadConfig());
    return c.json(await worktreePulls(c.req.valid("query").project_id), 200);
  },
);

export { app as gitRouter };
