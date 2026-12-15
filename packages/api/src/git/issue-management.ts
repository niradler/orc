import { loadConfig } from "@orcai/core/config";
import { ConflictError, NotFoundError, OrcError, ValidationError } from "@orcai/core/errors";
import { resolveExecHost } from "@orcai/core/exec-host";
import { githubIssueReference, githubIssueWebUrl } from "@orcai/core/github-sync";
import { gitRunner } from "@orcai/core/session-dir";
import { z } from "zod";
import { type GithubDeps, githubAuth, githubScope } from "./github.js";

const login = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\w-]+$/);
const names = z.array(z.string().trim().min(1).max(100)).max(100);
const user = z.object({ login: z.string() });
const label = z.object({ name: z.string(), color: z.string() });
const issueType = z.object({
  name: z.string(),
  color: z.string().optional(),
  is_enabled: z.boolean().optional(),
});
const milestone = z.object({ number: z.number().int().positive(), title: z.string() });
const rawIssue = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(["open", "closed"]),
  state_reason: z.string().nullable().optional(),
  user: user.nullable(),
  assignees: z.array(user),
  labels: z.array(label),
  type: issueType.nullable().optional(),
  milestone: milestone.nullable(),
  pull_request: z.unknown().optional(),
  updated_at: z.string(),
  comments: z.number().int().nonnegative(),
  locked: z.boolean(),
});
const comment = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable(),
  user: user.nullable(),
  created_at: z.string(),
});
export const GithubManageIssueSchema = rawIssue.omit({ pull_request: true }).extend({
  url: z.string(),
  repo: z.string(),
});
export const GithubIssueDiscussionSchema = z.object({
  issue: GithubManageIssueSchema,
  comments: z.array(comment),
  page: z.number().int().positive(),
  truncated: z.boolean(),
});
export const GithubIssueOptionsSchema = z.object({
  labels: z.array(label),
  assignees: z.array(user),
  types: z.array(issueType),
  milestones: z.array(milestone),
});
export const GithubIssueEditSchema = z
  .object({
    title: z.string().trim().min(1).max(256).optional(),
    body: z.string().max(65_536).optional(),
    state: z.enum(["open", "closed"]).optional(),
    state_reason: z.enum(["completed", "not_planned", "reopened"]).optional(),
    labels: names.optional(),
    assignees: z.array(login).max(10).optional(),
    type: z.string().trim().min(1).max(100).nullable().optional(),
    milestone: z.number().int().positive().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0);
const repoName = z
  .string()
  .trim()
  .max(140)
  .refine(
    (repo) => githubIssueReference(`https://github.com/${repo}/issues/1`) !== null,
    "Choose a GitHub repository.",
  );
export const GithubIssueRepositoryQuerySchema = z.object({
  repo: repoName,
  project_id: z.string().max(256).optional(),
});
const issueMetadata = {
  labels: names.optional(),
  assignees: z.array(login).max(10).optional(),
  milestone: z.number().int().positive().optional(),
  type: z.string().trim().min(1).max(100).optional(),
};
export const GithubIssueCreateSchema = GithubIssueRepositoryQuerySchema.extend({
  ...issueMetadata,
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536),
}).strict();
export const GithubIssueCreatedSchema = GithubManageIssueSchema.extend({
  omitted_fields: z.array(z.enum(["assignees", "labels", "type", "milestone"])),
});
export const GithubIssueRepositoriesSchema = z.object({ repositories: z.array(z.string()) });

export async function issueRepositories(projectId?: string) {
  const { repos } = await githubScope(projectId);
  return { repositories: [...new Set([...repos.keys()].map((repo) => repo.toLowerCase()))].sort() };
}

export async function createIssue(
  input: z.infer<typeof GithubIssueCreateSchema>,
  deps = defaults(),
) {
  const { repo: requestedRepo, project_id, ...body } = input;
  const repo = await scopedRepository(requestedRepo, project_id);
  const token = await requireToken(deps);
  const { data } = await request(deps, token, `/repos/${repo}/issues`, {
    method: "POST",
    body,
    uncertainMessage:
      "GitHub did not confirm creation. Check the repository’s issues before trying again.",
  });
  const { number } = rawIssue.pick({ number: true }).parse(data);
  const target = issueTarget(githubIssueWebUrl(`${repo}#${number}`));
  const issue = parsedIssue(target, data);
  return { ...issue, omitted_fields: omittedMetadata(issue, body) };
}

async function scopedRepository(requestedRepo: string, projectId?: string) {
  const repo = requestedRepo.toLowerCase();
  const { repositories } = await issueRepositories(projectId);
  if (!repositories.includes(repo))
    throw new ValidationError("Choose a repository in the current project.");
  return repo;
}

export const GithubIssueCommentSchema = comment;
export const GithubIssueSearchSchema = z.object({
  items: z.array(
    z.object({
      repo: z.string(),
      number: z.number().int().positive(),
      title: z.string(),
      url: z.string(),
      kind: z.literal("issue"),
      state: z.enum(["open", "closed"]),
      branch: z.null(),
      assignees: z.array(z.string()),
      task_ids: z.array(z.string()),
    }),
  ),
  truncated: z.boolean(),
  errors: z.array(z.object({ repo: z.string(), error: z.string() })),
});

function defaults(): GithubDeps {
  return { run: gitRunner(resolveExecHost()), fetch, token: loadConfig().github.token };
}

function issueTarget(url: string) {
  const reference = githubIssueReference(url);
  if (!reference) throw new ValidationError("Enter a valid GitHub issue URL.");
  const [repo, number] = reference.split("#") as [string, string];
  return { repo, path: `/repos/${repo}/issues/${number}`, url: githubIssueWebUrl(reference) };
}

type IssueTarget = ReturnType<typeof issueTarget>;

async function request(
  deps: GithubDeps,
  token: string | undefined,
  path: string,
  init?: { method: "PATCH" | "POST"; body: unknown; readOnly?: boolean; uncertainMessage?: string },
  signal?: AbortSignal,
) {
  let response: Response;
  try {
    response = await deps.fetch(`https://api.github.com${path}`, {
      ...(init ? { method: init.method, body: JSON.stringify(init.body) } : {}),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init ? { "Content-Type": "application/json" } : {}),
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
  } catch {
    throw new OrcError(
      init && !init.readOnly
        ? (init.uncertainMessage ??
            "GitHub did not confirm the update. Refresh the issue before retrying.")
        : "GitHub did not respond. Try again.",
      "GITHUB_UNAVAILABLE",
      503,
    );
  }
  if (response.status === 404)
    throw new OrcError(
      "GitHub could not find this item or the account cannot access it.",
      "GITHUB_NOT_FOUND",
      404,
    );
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    const limited =
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after");
    throw new OrcError(
      limited
        ? "GitHub rate limited this request. Try again later."
        : "Check the GitHub account’s permissions for this repository.",
      limited ? "GITHUB_RATE_LIMITED" : "GITHUB_FORBIDDEN",
      limited ? 429 : 403,
    );
  }
  if (response.status === 422)
    throw new ValidationError(
      "GitHub rejected these values. Refresh the issue and check the selected fields.",
    );
  if (!response.ok)
    throw new OrcError("GitHub could not complete the request.", "GITHUB_UNAVAILABLE", 503);
  return {
    data: await response.json(),
    more: /rel="next"/.test(response.headers.get("link") ?? ""),
  };
}

function parsedIssue(target: IssueTarget, value: unknown) {
  const { pull_request, ...issue } = rawIssue.parse(value);
  if (pull_request !== undefined) throw new NotFoundError("GitHub issue", target.url);
  return { ...issue, url: target.url, repo: target.repo };
}

async function requireToken(deps: GithubDeps) {
  const { token } = await githubAuth(deps);
  if (!token)
    throw new OrcError(
      "Sign in to GitHub on the API host to edit issues.",
      "GITHUB_FORBIDDEN",
      403,
    );
  return token;
}

export async function readIssueDiscussion(
  url: string,
  page: number,
  signal?: AbortSignal,
  deps = defaults(),
): Promise<z.infer<typeof GithubIssueDiscussionSchema>> {
  const target = issueTarget(url);
  const { token } = await githubAuth(deps);
  const summary = await request(deps, token, target.path, undefined, signal);
  const issue = parsedIssue(target, summary.data);
  if (!issue.comments) return { issue, comments: [], page, truncated: false };
  const discussion = await request(
    deps,
    token,
    `${target.path}/comments?per_page=30&page=${page}`,
    undefined,
    signal,
  );
  return {
    issue,
    comments: z.array(comment).parse(discussion.data),
    page,
    truncated: discussion.more,
  };
}

export async function readIssueOptions(url: string, signal?: AbortSignal, deps = defaults()) {
  return repositoryOptions(issueTarget(url).repo, signal, deps);
}

export async function readNewIssueOptions(
  repo: string,
  projectId?: string,
  signal?: AbortSignal,
  deps = defaults(),
) {
  return repositoryOptions(await scopedRepository(repo, projectId), signal, deps);
}

async function repositoryOptions(repo: string, signal: AbortSignal | undefined, deps: GithubDeps) {
  const { token } = await githubAuth(deps);
  const base = `/repos/${repo}`;
  const [owner] = repo.split("/");
  async function options<T>(path: string, schema: z.ZodType<T>, optional = false): Promise<T[]> {
    const result: T[] = [];
    try {
      for (let page = 1; page <= 3; page++) {
        const response = await request(
          deps,
          token,
          `${path + (path.includes("?") ? "&" : "?")}per_page=100&page=${page}`,
          undefined,
          signal,
        );
        result.push(...z.array(schema).parse(response.data));
        if (!response.more) return result;
      }
    } catch (error) {
      if (optional && error instanceof OrcError && [403, 404].includes(error.statusCode)) return [];
      throw error;
    }
    return result;
  }
  const [labels, assignees, types, milestones] = await Promise.all([
    options(`${base}/labels`, label),
    options(`${base}/assignees`, user),
    options(`/orgs/${owner}/issue-types`, issueType, true),
    options(`${base}/milestones?state=open`, milestone),
  ]);
  return {
    labels,
    assignees,
    types: types.filter((type) => type.is_enabled !== false),
    milestones,
  };
}

function omittedMetadata(
  issue: z.infer<typeof GithubManageIssueSchema>,
  edit: Pick<z.infer<typeof GithubIssueEditSchema>, "labels" | "assignees" | "milestone" | "type">,
) {
  const fields: z.infer<typeof GithubIssueCreatedSchema>["omitted_fields"] = [];
  const same = (a: string[], b: string[]) =>
    JSON.stringify([...new Set(a.map((x) => x.toLowerCase()))].sort()) ===
    JSON.stringify([...new Set(b.map((x) => x.toLowerCase()))].sort());
  if (
    edit.labels !== undefined &&
    !same(
      edit.labels,
      issue.labels.map((entry) => entry.name),
    )
  )
    fields.push("labels");
  if (
    edit.assignees !== undefined &&
    !same(
      edit.assignees,
      issue.assignees.map((entry) => entry.login),
    )
  )
    fields.push("assignees");
  if (edit.type !== undefined && edit.type !== (issue.type?.name ?? null)) fields.push("type");
  if (edit.milestone !== undefined && edit.milestone !== (issue.milestone?.number ?? null))
    fields.push("milestone");
  return fields;
}

export async function editIssue(
  url: string,
  edit: z.infer<typeof GithubIssueEditSchema>,
  expected: string,
  deps = defaults(),
) {
  const target = issueTarget(url);
  const token = await requireToken(deps);
  // GitHub's issue endpoint also accepts PR numbers. Resolve the issue before changing it.
  const current = parsedIssue(target, (await request(deps, token, target.path)).data);
  if (current.updated_at !== expected)
    throw new ConflictError("This issue changed on GitHub. Refresh it before saving.");
  const issue = parsedIssue(
    target,
    (await request(deps, token, target.path, { method: "PATCH", body: edit })).data,
  );
  if (
    (edit.title !== undefined && edit.title !== issue.title) ||
    (edit.body !== undefined && edit.body.trimEnd() !== (issue.body ?? "").trimEnd()) ||
    (edit.state !== undefined && edit.state !== issue.state) ||
    (edit.state_reason !== undefined && edit.state_reason !== issue.state_reason) ||
    omittedMetadata(issue, edit).length
  )
    throw new ConflictError(
      "GitHub did not apply every change. Refresh to see what was saved and check repository permissions.",
    );
  return issue;
}

export async function postIssueComment(url: string, body: string, deps = defaults()) {
  const target = issueTarget(url);
  const token = await requireToken(deps);
  parsedIssue(target, (await request(deps, token, target.path)).data);
  return comment.parse(
    (
      await request(deps, token, `${target.path}/comments`, {
        method: "POST",
        body: { body },
      })
    ).data,
  );
}

export async function searchGithubIssues(
  projectId: string | undefined,
  query: string,
  signal?: AbortSignal,
  deps = defaults(),
): Promise<z.infer<typeof GithubIssueSearchSchema>> {
  const { repos, tasks, errors } = await githubScope(projectId);
  const term = query.replace(/[\\"]/g, " ").trim();
  if (!term) throw new ValidationError("Enter an issue title or keywords.");
  if (!repos.size) return { items: [], errors, truncated: false };
  const { token } = await githubAuth(deps);
  const search = z.object({
    total_count: z.number(),
    incomplete_results: z.boolean(),
    items: z.array(rawIssue.extend({ html_url: z.string() })),
  });
  let truncated = repos.size > 5;
  type Item = z.infer<typeof GithubIssueSearchSchema>["items"][number];
  const results = await Promise.all(
    [...repos.keys()].slice(0, 5).map(async (repo): Promise<Item[]> => {
      try {
        const params = new URLSearchParams({
          q: `repo:${repo} is:issue in:title,body "${term}"`,
          per_page: "30",
        });
        const response = await request(deps, token, `/search/issues?${params}`, undefined, signal);
        const result = search.parse(response.data);
        truncated ||= result.incomplete_results || result.total_count > result.items.length;
        return result.items.flatMap((entry) => {
          const key = `${repo.toLowerCase()}#${entry.number}`;
          if (entry.pull_request !== undefined || githubIssueReference(entry.html_url) !== key)
            return [];
          return [
            {
              repo,
              number: entry.number,
              title: entry.title,
              url: githubIssueWebUrl(key),
              kind: "issue",
              state: entry.state,
              branch: null,
              assignees: entry.assignees.map((user) => user.login),
              task_ids: tasks
                .filter(
                  (task) => task.github_issue && githubIssueReference(task.github_issue) === key,
                )
                .map((task) => task.id),
            },
          ];
        });
      } catch (error) {
        errors.push({
          repo,
          error: error instanceof OrcError ? error.message : "Could not search this repository.",
        });
        return [];
      }
    }),
  );
  return { items: results.flat(), truncated, errors };
}

const relatedLink = z.object({
  title: z.string(),
  url: z.url().refine((url) => new URL(url).origin === "https://github.com"),
});
export const GithubIssueRelatedSchema = z.object({
  pullRequests: z.array(relatedLink).nullable(),
  subIssues: z.array(relatedLink).nullable(),
  blockedBy: z.array(relatedLink).nullable(),
  blocking: z.array(relatedLink).nullable(),
  projects: z.array(relatedLink).nullable(),
  truncated: z.boolean(),
});
const linksPage = z
  .object({
    nodes: z.array(relatedLink.nullable()),
    pageInfo: z.object({ hasNextPage: z.boolean() }),
  })
  .nullish();
const projectPage = z
  .object({
    nodes: z.array(z.object({ project: relatedLink.nullable() }).nullable()),
    pageInfo: z.object({ hasNextPage: z.boolean() }),
  })
  .nullish();
const relatedResponse = z.object({
  data: z
    .object({
      repository: z
        .object({
          issue: z
            .object({
              pullRequests: linksPage,
              subIssues: linksPage,
              blockedBy: linksPage,
              blocking: linksPage,
              projects: projectPage,
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullish(),
});

export async function readIssueRelated(url: string, signal?: AbortSignal, deps = defaults()) {
  const target = issueTarget(url);
  const { token } = await githubAuth(deps);
  if (!token)
    throw new OrcError("Sign in to GitHub to view related work.", "GITHUB_FORBIDDEN", 403);
  const [owner, name] = target.repo.split("/");
  const number = Number(target.path.split("/").at(-1));
  async function readFields(fields: string) {
    const result = await request(
      deps,
      token,
      "/graphql",
      {
        method: "POST",
        readOnly: true,
        body: {
          query: `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) {${fields}} } }`,
          variables: { owner, name, number },
        },
      },
      signal,
    );
    return relatedResponse.parse(result.data).data?.repository?.issue;
  }
  const [related, projectResult] = await Promise.all([
    readFields(
      " pullRequests: closedByPullRequestsReferences(first: 15, includeClosedPrs: true) { nodes { title url } pageInfo { hasNextPage } }" +
        " subIssues(first: 15) { nodes { title url } pageInfo { hasNextPage } }" +
        " blockedBy(first: 15) { nodes { title url } pageInfo { hasNextPage } }" +
        " blocking(first: 15) { nodes { title url } pageInfo { hasNextPage } }",
    ),
    readFields(
      " projects: projectItems(first: 15, includeArchived: false) { nodes { project { title url } } pageInfo { hasNextPage } }",
    ).catch(() => undefined),
  ]);
  const projects = projectResult?.projects;
  if (!related)
    throw new OrcError(
      "GitHub could not load related work for this issue.",
      "GITHUB_UNAVAILABLE",
      503,
    );
  const links = (group: z.infer<typeof linksPage>) =>
    group?.nodes.filter((item): item is NonNullable<typeof item> => item !== null) ?? null;
  return {
    pullRequests: links(related.pullRequests),
    subIssues: links(related.subIssues),
    blockedBy: links(related.blockedBy),
    blocking: links(related.blocking),
    projects: projects?.nodes.flatMap((row) => row?.project ?? []) ?? null,
    truncated: [...Object.values(related), projects].some((group) => group?.pageInfo.hasNextPage),
  };
}
