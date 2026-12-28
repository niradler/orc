import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig, resetConfig } from "@orcai/core/config";
import type { GithubDeps } from "../git/github.js";
import {
  createIssue,
  editIssue,
  postIssueComment,
  readIssueDiscussion,
  readIssueOptions,
  readIssueRelated,
  readNewIssueOptions,
  searchGithubIssues,
} from "../git/issue-management.js";
import { createGithubRouter } from "../routes/github.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const url = "https://github.com/demo/shop/issues/48";
const timestamp = "2026-12-01T18:00:00Z";
const issue = {
  number: 48,
  title: "Validate delivery addresses",
  body: "Check the delivery flow.",
  state: "open",
  state_reason: null,
  user: { login: "demo" },
  assignees: [],
  labels: [],
  type: null,
  milestone: null,
  updated_at: timestamp,
  comments: 1,
  locked: false,
  html_url: url,
};
const comment = {
  id: 1,
  body: "Try an incomplete address.",
  user: { login: "reviewer" },
  created_at: timestamp,
};
let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(teardownTestApp);

function github(respond: (path: URL, init: RequestInit | undefined) => Response): GithubDeps {
  return {
    run: async () => ({ code: 1, stdout: "", stderr: "" }),
    token: "fixture",
    fetch: (async (input: string | Request | URL, init?: RequestInit) => {
      const path = new URL(String(input));
      expect(path.origin).toBe("https://api.github.com");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture");
      return respond(path, init);
    }) as typeof fetch,
  };
}

test("reads a live issue, its discussion and repository choices after ORC authorization", async () => {
  expect(
    (await app.request(`/api/github/issue-detail?url=${encodeURIComponent(url)}`)).status,
  ).toBe(401);
  const deps = github((path) => {
    if (path.pathname.endsWith("/comments"))
      return Response.json([comment], {
        headers: { Link: '<https://api.github.com/example?page=2>; rel="next"' },
      });
    if (path.pathname.endsWith("/labels")) return Response.json([{ name: "bug", color: "aaaaaa" }]);
    if (path.pathname.endsWith("/assignees")) return Response.json([{ login: "demo" }]);
    if (path.pathname.endsWith("/issue-types")) return Response.json([{ name: "Bug" }]);
    if (path.pathname.endsWith("/milestones"))
      return Response.json([{ title: "Next release", number: 4 }]);
    return Response.json(issue);
  });
  expect(await readIssueDiscussion(url, 1, undefined, deps)).toMatchObject({
    issue: { url, title: issue.title, body: issue.body, state: "open" },
    comments: [comment],
    truncated: true,
  });
  expect(await readIssueOptions(url, undefined, deps)).toMatchObject({
    labels: [{ name: "bug" }],
    assignees: [{ login: "demo" }],
    types: [{ name: "Bug" }],
    milestones: [{ number: 4 }],
  });
});

test("keeps issue searches inside configured repositories and ignores unexpected results", async () => {
  const projectResponse = await req(app, "POST", "/projects", {
    name: "github-management",
    git_remote_url: "https://github.com/demo/shop",
  });
  expect(projectResponse.status).toBe(201);
  const { id } = await projectResponse.json();
  const result = await searchGithubIssues(
    id,
    'delivery" repo:outside/private',
    undefined,
    github((path) => {
      expect(path.pathname).toBe("/search/issues");
      expect(path.searchParams.get("q")).toBe(
        'repo:demo/shop is:issue in:title,body "delivery  repo:outside/private"',
      );
      return Response.json({
        total_count: 2,
        incomplete_results: false,
        items: [issue, { ...issue, html_url: "https://github.com/outside/private/issues/48" }],
      });
    }),
  );
  expect(result.items.map((entry) => entry.url)).toEqual([url]);
});

test("validates writes, rejects stale edits and reports fields GitHub silently ignored", async () => {
  const endpoint = `/github/issue-detail?url=${encodeURIComponent(url)}&expected=${encodeURIComponent(timestamp)}`;
  expect((await req(app, "PATCH", endpoint, { labels: ["bug"], unexpected: "value" })).status).toBe(
    400,
  );
  let writes = 0;
  const deps = github((_path, init) => {
    if (init?.method === "PATCH") {
      writes++;
      const change = JSON.parse(String(init.body));
      if (change.assignees) return Response.json({ ...issue, assignees: [{ login: "demo" }] });
    }
    return Response.json(issue);
  });
  await expect(editIssue(url, { labels: ["bug"] }, "2026-11-29T08:00:00Z", deps)).rejects.toThrow(
    "changed on GitHub",
  );
  expect(writes).toBe(0);
  await expect(editIssue(url, { labels: ["bug"] }, timestamp, deps)).rejects.toThrow(
    "did not apply",
  );
  expect(writes).toBe(1);
  expect(await editIssue(url, { assignees: ["demo"] }, timestamp, deps)).toMatchObject({
    assignees: [{ login: "demo" }],
  });
});

test("posts one comment and refuses to use issue writes on a pull request", async () => {
  const methods: string[] = [];
  const deps = github((path, init) => {
    methods.push(init?.method ?? "GET");
    if (path.pathname.endsWith("/comments")) {
      expect(JSON.parse(String(init?.body))).toEqual({ body: comment.body });
      return Response.json(comment, { status: 201 });
    }
    return Response.json(issue);
  });
  expect(await postIssueComment(url, comment.body, deps)).toEqual(comment);
  expect(methods).toEqual(["GET", "POST"]);
  const pull = github((_path, init) => {
    expect(init?.method).toBeUndefined();
    return Response.json({ ...issue, pull_request: {} });
  });
  await expect(editIssue(url, { labels: [] }, timestamp, pull)).rejects.toThrow("GitHub issue");
});

test("keeps linked pull requests visible when GitHub denies Projects access", async () => {
  const link = { title: "Validate orders", url: "https://github.com/demo/shop/pull/52" };
  const deps = github((_path, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.variables).toEqual({ owner: "demo", name: "shop", number: 48 });
    if (body.query.includes("projectItems")) {
      return Response.json({ errors: [{ type: "INSUFFICIENT_SCOPES" }] });
    }
    return Response.json({
      data: {
        repository: {
          issue: { pullRequests: { nodes: [link], pageInfo: { hasNextPage: false } } },
        },
      },
    });
  });
  expect(await readIssueRelated(url, undefined, deps)).toMatchObject({
    pullRequests: [link],
    projects: null,
  });
});

test("creates an issue only in a configured repository for the selected project", async () => {
  const createdProject = await req(app, "POST", "/projects", {
    name: "github-create",
    git_remote_url: "https://github.com/demo/shop",
  });
  expect(createdProject.status).toBe(201);
  const { id } = await createdProject.json();
  const base = {
    project_id: id,
    title: "Improve order notes",
    body: "Support short delivery notes.",
  };
  let posts = 0;
  const deps = github((path, init) => {
    posts++;
    expect(path.pathname).toBe("/repos/demo/shop/issues");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ title: base.title, body: base.body });
    return Response.json(
      { ...issue, number: 59, title: base.title, body: base.body },
      { status: 201 },
    );
  });
  await expect(createIssue({ ...base, repo: "outside/repo" }, deps)).rejects.toThrow(
    "current project",
  );
  expect(posts).toBe(0);
  expect(await createIssue({ ...base, repo: "Demo/Shop" }, deps)).toMatchObject({
    number: 59,
    repo: "demo/shop",
    url: "https://github.com/demo/shop/issues/59",
  });
  expect(posts).toBe(1);
});

test("applies create metadata and reports fields GitHub omitted without repeating the write", async () => {
  const project = await req(app, "POST", "/projects", {
    name: "github-create-details",
    git_remote_url: "https://github.com/demo/shop",
  });
  expect(project.status).toBe(201);
  const { id } = await project.json();
  const metadata = { labels: ["bug"], assignees: ["demo"], type: "Bug", milestone: 2 };
  let requests = 0;
  const deps = github((path, init) => {
    requests++;
    expect(path.pathname).toBe("/repos/demo/shop/issues");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      title: "Place an order",
      body: "Steps to reproduce",
      ...metadata,
    });
    return Response.json({ ...issue, labels: [{ name: "bug", color: "ff0000" }] }, { status: 201 });
  });

  await expect(readNewIssueOptions("outside/repo", id, undefined, deps)).rejects.toThrow(
    "current project",
  );
  expect(requests).toBe(0);
  expect(
    await createIssue(
      {
        repo: "demo/shop",
        project_id: id,
        title: "Place an order",
        body: "Steps to reproduce",
        ...metadata,
      },
      deps,
    ),
  ).toMatchObject({
    url,
    omitted_fields: ["assignees", "type", "milestone"],
  });
  expect(requests).toBe(1);
});

test("keeps the GitHub feed usable with terminals disabled", async () => {
  const previous = process.env.ORC_TERMINALS_ENABLED;
  process.env.ORC_TERMINALS_ENABLED = "0";
  resetConfig();
  try {
    expect(loadConfig().terminals.enabled).toBe(false);
    const router = createGithubRouter(async () => ({
      auth: "none",
      login: null,
      errors: [],
      truncated: false,
      items: [],
    }));
    expect((await router.request("/github/items")).status).toBe(200);
  } finally {
    if (previous === undefined) delete process.env.ORC_TERMINALS_ENABLED;
    else process.env.ORC_TERMINALS_ENABLED = previous;
    resetConfig();
  }
});
