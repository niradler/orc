import { expect, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";

const url = "https://github.com/demo/shop/issues/48";
const title = "Validate delivery addresses";
const initialTime = "2026-12-01T18:00:00Z";
const updatedTime = "2026-12-01T18:04:00Z";

for (const [width, theme] of [
  [1440, "dark"],
  [1440, "light"],
  [390, "dark"],
] as const) {
  test(`${width === 390 ? "@sanity " : ""}search, read and manage a live GitHub issue at ${width}px ${theme}`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const settings = await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { theme },
    });
    expect(settings.ok()).toBe(true);
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    }, API_SECRET);
    let issue = {
      url,
      repo: "demo/shop",
      title,
      number: 48,
      state: "open",
      state_reason: null,
      updated_at: initialTime,
      body: "**Checkout** should explain which address fields are required.",
      user: { login: "demo" },
      assignees: [],
      labels: [] as { name: string; color: string }[],
      type: null,
      milestone: { number: 3, title: "Checkout reliability" },
      locked: false,
      comments: 1,
    };
    const comments = [
      {
        id: 3,
        user: { login: "reviewer" },
        body: "Please include apartment numbers.",
        created_at: initialTime,
      },
    ];
    const item = {
      url,
      title,
      number: 48,
      kind: "issue",
      repo: "demo/shop",
      state: "open",
      branch: null,
      assignees: [],
      task_ids: [],
    };
    await page.route("**/api/github/items?*", (route) =>
      route.fulfill({
        json: { auth: "gh", login: "demo", errors: [], items: [item], truncated: false },
      }),
    );
    const createdUrl = "https://github.com/demo/shop/issues/49";
    const createdTitle = "Preserve delivery instructions";
    await page.route(/\/api\/github\/issue-repositories(?:\?|$)/, (route) =>
      route.fulfill({ json: { repositories: ["demo/shop"] } }),
    );
    await page.route("**/api/github/new-issue", (route) => {
      const input = route.request().postDataJSON();
      expect(input).toMatchObject({
        repo: "demo/shop",
        title: createdTitle,
        body: "**Keep notes with the order.**",
        labels: ["documentation"],
      });
      return route.fulfill({
        status: 201,
        json: {
          ...issue,
          title: createdTitle,
          number: 49,
          url: createdUrl,
          omitted_fields: [],
          labels: [{ name: "documentation", color: "0075ca" }],
          comments: 0,
          body: input.body,
        },
      });
    });
    await page.route("**/api/github/issue-search?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get("q")).toBe("delivery addresses");
      return route.fulfill({ json: { items: [item], errors: [], truncated: false } });
    });
    await page.route("**/api/github/issue-detail?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("url") === createdUrl)
        return route.fulfill({
          json: {
            issue: { ...issue, title: createdTitle, number: 49, url: createdUrl, comments: 0 },
            comments: [],
            page: 1,
            truncated: false,
          },
        });
      expect(params.get("url")).toBe(url);
      if (route.request().method() === "PATCH") {
        expect(params.get("expected")).toBe(initialTime);
        expect(route.request().postDataJSON()).toEqual({ labels: ["bug"] });
        issue = { ...issue, updated_at: updatedTime, labels: [{ name: "bug", color: "d73a4a" }] };
        return route.fulfill({ json: issue });
      }
      return route.fulfill({ json: { issue, comments, page: 1, truncated: false } });
    });
    await page.route("**/api/github/issue-detail/options?*", (route) =>
      route.fulfill({
        json: {
          labels: [
            { name: "bug", color: "d73a4a" },
            { name: "documentation", color: "0075ca" },
          ],
          assignees: [{ login: "demo" }, { login: "reviewer" }],
          types: [{ name: "Bug" }, { name: "Task" }],
          milestones: [{ number: 3, title: "Checkout reliability" }],
        },
      }),
    );
    await page.route("**/api/github/new-issue/options?*", (route) => {
      expect(new URL(route.request().url()).searchParams.get("repo")).toBe("demo/shop");
      return route.fulfill({
        json: {
          labels: [
            { name: "bug", color: "d73a4a" },
            { name: "documentation", color: "0075ca" },
          ],
          assignees: [{ login: "demo" }, { login: "reviewer" }],
          types: [{ name: "Bug" }, { name: "Task" }],
          milestones: [{ number: 3, title: "Checkout reliability" }],
        },
      });
    });
    await page.route("**/api/github/issue-detail/related?*", (route) =>
      route.fulfill({
        json: {
          pullRequests: [
            {
              title: "Validate orders before checkout",
              url: "https://github.com/demo/shop/pull/52",
            },
          ],
          subIssues: [],
          blockedBy: [],
          blocking: [],
          projects: null,
          truncated: false,
        },
      }),
    );
    await page.route("**/api/github/issue-detail/comment?*", (route) => {
      const { body } = route.request().postDataJSON();
      expect(body).toBe("Added a checkout reproduction.");
      const entry = { id: 4, user: { login: "demo" }, body, created_at: updatedTime };
      comments.push(entry);
      issue = { ...issue, comments: 2 };
      return route.fulfill({ status: 201, json: entry });
    });
    const screenshots = process.env.ORC_SCREENSHOT_DIR;
    const capture = (state: string) =>
      screenshots &&
      page.screenshot({ path: `${screenshots}/issue-management-${width}-${theme}-${state}.png` });
    await page.goto("/tasks?tab=github");
    await page.getByTestId("github-issue-search").fill("delivery addresses");
    await page.getByTestId("github-search-submit").click();
    await expect(page).toHaveURL(/issueSearch=delivery/);
    await page.getByTestId("github-read-issue").click();
    const panel = page.getByTestId("github-issue-detail");
    await expect(panel.getByTestId("github-detail-title")).toHaveText(title);
    await expect(panel.getByText("Please include apartment numbers.")).toBeVisible();
    if (width === 390) expect((await panel.boundingBox())?.width).toBe(390);
    await capture("discussion");
    await panel.getByTestId("github-issue-related").click();
    await expect(
      panel.getByRole("link", { name: "Validate orders before checkout" }),
    ).toBeVisible();
    await panel.getByTestId("github-issue-related").click();
    const searchLabels = panel.getByTestId("github-edit-labels");
    await expect(searchLabels).toHaveAttribute("placeholder", "Add labels");
    const collapsedSearch = await searchLabels.boundingBox();
    await searchLabels.click();
    await expect(searchLabels).toHaveAttribute("placeholder", "Search labels");
    await expect(searchLabels).toBeFocused();
    expect(await searchLabels.boundingBox()).toEqual(collapsedSearch);
    await expect(panel.getByRole("checkbox", { name: "documentation" })).toBeVisible();
    await capture("labels-open");
    await searchLabels.fill("unmatched");
    await expect(panel.getByText("No matches")).toBeVisible();
    await searchLabels.fill("bu");
    const bug = panel.getByRole("checkbox", { name: "bug", exact: true });
    await expect(panel.getByRole("checkbox", { name: "documentation" })).toHaveCount(0);
    await bug.check();
    await searchLabels.fill("doc");
    await expect(panel.getByRole("checkbox", { name: "documentation" })).toBeVisible();
    await searchLabels.fill("bu");
    await expect(bug).toBeChecked();
    await searchLabels.press("Enter");
    await expect(searchLabels).toBeVisible();
    await capture("labels");
    await panel.getByRole("button", { name: "Save labels" }).click();
    await expect(panel.getByText("bug", { exact: true })).toBeVisible();
    await expect(searchLabels).toHaveAttribute("placeholder", "Manage labels");
    await searchLabels.press("Enter");
    await expect(searchLabels).toHaveAttribute("placeholder", "Search labels");
    await searchLabels.press("Escape");
    await expect(searchLabels).toHaveAttribute("placeholder", "Manage labels");
    await panel.getByTestId("github-edit-assignees").click();
    await panel.getByRole("searchbox", { name: "Search people" }).fill("rev");
    await panel.getByRole("checkbox", { name: "reviewer" }).check();
    await expect(panel.getByRole("checkbox", { name: "demo", exact: true })).toHaveCount(0);
    await capture("assignees");
    await panel.getByRole("button", { name: "Cancel", exact: true }).click();
    await panel.getByTestId("github-edit-type").click();
    await panel.getByRole("searchbox", { name: "Search types" }).fill("tas");
    await panel.getByRole("radio", { name: "Task" }).check();
    await expect(panel.getByRole("radio", { name: "Bug" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Cancel", exact: true }).click();
    await panel.getByTestId("github-edit-milestone").click();
    await panel.getByRole("searchbox", { name: "Search milestones" }).fill("check");
    await expect(panel.getByRole("radio", { name: "Checkout reliability" })).toBeChecked();
    await panel.getByRole("button", { name: "Cancel", exact: true }).click();
    await panel.getByRole("button", { name: "Add comment" }).click();
    await panel.getByTestId("github-issue-comment").fill("Added a checkout reproduction.");
    await panel.getByTestId("github-issue-post").click();
    await expect(panel.getByText("Added a checkout reproduction.")).toBeVisible();
    await panel.getByTestId("sheet-close").click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("github-read-issue")).toBeFocused();
    await page.getByTestId("github-new-issue").click();
    const newIssue = page.getByTestId("github-new-issue-page");
    await expect(page).toHaveURL(/newIssue=1/);
    await expect(newIssue.getByTestId("github-new-issue-repository")).toHaveValue("demo/shop");
    await newIssue.getByTestId("github-new-issue-title").fill(createdTitle);
    const issueBody = newIssue.getByTestId("github-new-issue-body");
    await issueBody.fill("Keep notes with the order.");
    await issueBody.selectText();
    await newIssue.getByTestId("github-new-issue-format-bold").click();
    await expect(issueBody).toHaveValue("**Keep notes with the order.**");
    await newIssue.getByTestId("github-new-issue-preview").click();
    await expect(newIssue.getByTestId("github-new-issue-rendered")).toHaveText(
      "Keep notes with the order.",
    );
    await capture("new-issue-preview");
    await newIssue.getByTestId("github-new-issue-write").click();
    await newIssue.getByTestId("github-new-issue-back").click();
    await page.getByTestId("github-new-issue-keep").click();
    await expect(newIssue.getByTestId("github-new-issue-back")).toBeFocused();
    await expect(issueBody).toHaveValue("**Keep notes with the order.**");
    if (width === 390) await newIssue.getByTestId("github-new-issue-fields").click();
    const fieldSearch = newIssue.getByTestId("github-edit-labels");
    await fieldSearch.click();
    await fieldSearch.fill("doc");
    await newIssue.getByRole("checkbox", { name: "documentation" }).check();
    await capture("new-issue-fields");
    await newIssue.getByTestId("github-field-dismiss").click();
    await expect(newIssue.getByText("documentation", { exact: true })).toBeVisible();
    if (width === 390) await newIssue.getByTestId("github-new-issue-fields").click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await newIssue.getByTestId("github-new-issue-back").scrollIntoViewIfNeeded();
    await page.mouse.move(1, 1);
    await capture("new-issue");
    await newIssue.getByTestId("github-new-issue-submit").click();
    await expect(panel.getByTestId("github-detail-title")).toHaveText(createdTitle);
  });
}
