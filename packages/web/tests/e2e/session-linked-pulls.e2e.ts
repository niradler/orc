import type { Monitor } from "@orcai/core/monitors";
import { expect, type Page, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

const repo = "demo/platform";
const url = `https://github.com/${repo}/pull/31`;
const secondUrl = "https://github.com/demo/shop/pull/31";
const head = "b".repeat(40);
const title = "Share checkout validation rules";

async function mockSessionWatches(page: Page) {
  const now = Math.floor(Date.now() / 1000);
  const common = {
    session_id: HOME.chatA,
    project_id: null,
    label: null,
    checks: 2,
    delivery: "notify",
    state: "active",
    last_check_at: now,
    last_event: null,
    next_check_at: now + 60,
    interval_secs: 60,
    timeout_secs: 3600,

    last_error: null,
    created_at: now - 60,
    expires_at: now + 3540,
  } as const;
  const pr: Monitor = {
    ...common,
    id: "pr-watch",
    source: { kind: "github_pr", url, events: ["checks_failed", "review"] },
  };
  const monitors: Monitor[] = [
    {
      ...common,
      id: "command-watch",
      source: { kind: "command", job_id: "build-871" },
      label: "Build storefront",
    },
    {
      ...common,
      id: "job-watch",
      source: { kind: "job_run", run_id: "run-25" },
      label: "Checkout regression tests",

      delivery: "queue",
    },
    pr,

    { ...pr, id: "past", state: "expired" },
    { ...pr, id: "fired", state: "fired" },
  ];
  const cleared: string[] = [];
  let failOnce = true;
  await page.route("**/api/monitors**", (route) => {
    const request = route.request();
    const endpoint = new URL(request.url());
    if (request.method() === "GET") {
      const owner = endpoint.searchParams.get("session_id") === HOME.chatA;
      return route.fulfill({ json: { monitors: owner ? monitors : [] } });
    }
    expect(request.method()).toBe("POST");
    const index = monitors.findIndex(({ id }) => endpoint.pathname === `/api/monitors/${id}/stop`);
    expect(index).toBeGreaterThanOrEqual(0);
    if (failOnce) {
      failOnce = false;
      return route.fulfill({ status: 503, json: { error: "Unavailable" } });
    }
    const watch = monitors[index];
    watch.state = "stopped";
    watch.last_error = null;
    cleared.push(watch.id);
    return route.fulfill({ json: { monitor: watch } });
  });
  return { cleared, pr };
}

for (const [width, theme] of [
  [1440, "dark"],
  [1440, "light"],
  [390, "dark"],
] as const) {
  test(`${width === 390 ? "@sanity " : ""}linked pull requests in the session inspector at ${width}px (${theme})`, async ({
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
    const { chats } = await mockSessionHome(page);
    const { cleared, pr } = await mockSessionWatches(page);
    if (width === 390) chats[0].cwd = "";
    let links = [secondUrl];
    let offline = false;
    let openPullRequests = 0;
    let passing = false;
    const session = `**/api/sessions/live/${HOME.chatA}`;
    await page.route("**/api/sessions/live/*/artifacts", (route) =>
      route.fulfill({
        json: {
          github_pulls: links.map((url) => ({ url })),
          github_issues: [],
          tasks: [],
          scratchpads: [],
        },
      }),
    );
    await page.route(session, (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      const { association } = route.request().postDataJSON();
      expect(association.target.kind).toBe("github_pr");
      expect(association.target.url).toBe(url);
      links =
        association.action === "detach" ? links.filter((link) => link !== url) : [...links, url];
      return route.fulfill({ json: { id: HOME.chatA } });
    });
    await page.route("**/api/sessions/live/*/pull-status?*", (route) => {
      const linkedUrl = new URL(route.request().url()).searchParams.get("url");
      if (linkedUrl === url) openPullRequests++;
      expect([url, secondUrl]).toContain(linkedUrl);
      if (offline && linkedUrl === url)
        return route.fulfill({
          status: 503,
          json: { error: "GitHub authentication is unavailable on the execution host." },
        });
      return route.fulfill({
        json: {
          title: linkedUrl === url ? title : "Fix cart totals",
          state: linkedUrl === url ? "open" : "merged",
          branch: linkedUrl === url ? "work/shared-checkout" : "fix/cart-totals",
          head,
          decision: linkedUrl === url ? "CHANGES_REQUESTED" : "APPROVED",
          ci: {
            state: linkedUrl === url && !passing ? "failure" : "success",
            total: 4,
            url: `${linkedUrl}/checks`,
          },
        },
      });
    });
    await page.route(`${session}/pull-review?*`, (route) => {
      expect(new URL(route.request().url()).searchParams.get("url")).toBe(url);
      return route.fulfill({
        json: {
          repo,
          number: 31,
          title,
          body: "Share country and currency validation across checkout surfaces.",
          state: "open",
          url,
          author: "demo-reviewer",
          head,
          branch: "work/shared-checkout",
          base: "main",
          changed_files: 1,
          files: [
            {
              filename: "src/checkout/validate.ts",
              status: "modified",
              additions: 2,
              deletions: 1,
              patch_truncated: false,
              patch:
                "@@ -1,2 +1,3 @@\n export function validate(order) {\n-  return Boolean(order.address);\n+  const { address, currency } = order;\n+  return Boolean(address && currency);",
            },
          ],
          comments: [],
          discussion: [],
          reviews: [],
          truncated: false,
        },
      });
    });
    await page.route(`${session}/pull-review/comments?*`, (route) => {
      expect(new URL(route.request().url()).searchParams.get("url")).toBe(url);
      expect(route.request().postDataJSON()).toEqual({
        kind: "discussion",
        head,
        body: "Please cover missing currency.",
      });
      return route.fulfill({ status: 204 });
    });

    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&inspector=overview`);
    const inspector = page.getByTestId("session-inspector");
    if (width === 390)
      await expect(inspector.getByTestId("session-inspector-tab-files")).toBeDisabled();
    await page.getByTestId("inventory-grouped").click();
    const prs = inspector.getByTestId("session-inspector-linked-prs");
    const prToggle = prs.getByTestId("session-inspector-linked-prs-toggle");
    await expect(prToggle).toHaveText("Pull requests1");
    await expect(prToggle).toHaveAttribute("aria-expanded", "true");
    await expect(prs.getByText("Approved")).toBeVisible();
    await prs.getByRole("button", { name: "Attach pull request" }).click();
    await prs.getByRole("textbox", { name: "GitHub pull request URL" }).fill(url);
    await prs.getByRole("button", { name: "Attach", exact: true }).click();
    const linked = prs.getByTestId("session-linked-pr").filter({ hasText: repo });
    await expect(linked.getByText("Changes requested")).toBeVisible();
    await expect(linked.getByText("Checks failing")).toBeVisible();
    await expect(linked.getByText("work/shared-checkout · bbbbbbb")).toBeVisible();
    await expect(linked.getByRole("link", { name: /Open pull request/ })).toHaveAttribute(
      "href",
      url,
    );
    if (width === 390) {
      const action = await linked
        .getByRole("button", { name: /Review pull request/ })
        .boundingBox();
      expect(action?.height).toBeGreaterThanOrEqual(44);
      expect(await inspector.evaluate((node) => node.scrollWidth)).toBe(width);
    }
    const screenshots = process.env.ORC_SCREENSHOT_DIR;
    const capture = (name: string) =>
      screenshots
        ? inspector.screenshot({ path: `${screenshots}/linked-pr-${width}-${theme}-${name}.png` })
        : Promise.resolve();
    const watches = inspector.getByTestId("session-inspector-watches");
    const expand = watches.getByTestId("session-inspector-watches-toggle");
    const rows = watches.getByTestId("session-watch");
    const command = rows.filter({ hasText: "Build storefront" });
    const job = rows.filter({ hasText: "Checkout regression tests" });
    const pull = rows.filter({ hasText: "demo/platform #31" });
    const clear = command.getByTestId("session-monitor-stop");
    await expect(expand).toHaveText("Monitors3");
    await expect(command).toBeHidden();
    await capture("overview");
    await expand.click();
    await expect(rows).toHaveCount(3);
    await expect(command).toContainText("Command · Build storefront");
    await expect(command.getByTestId("session-watch-state")).toContainText("Running · Inbox");
    await expect(job.getByTestId("session-watch-state")).toContainText("Watching · Queue");
    await expect(pull).toHaveCount(1);
    await expect(watches.getByRole("button")).toHaveCount(3);
    await expect(clear).toHaveAccessibleName("Stop monitor for Command · Build storefront");
    await expect(prs.getByTestId("session-watch")).toHaveCount(0);
    if (width === 390) {
      for (const target of [expand, clear]) {
        const box = await target.boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(44);
        expect(box?.width).toBeGreaterThanOrEqual(44);
      }
    }
    expect(await inspector.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await capture("watches");
    if (width === 1440 && theme === "dark") {
      await page.goto(`/chat?project=all&chatThread=${HOME.chatB}&inspector=overview`);
      await expect(prs.getByTestId("session-linked-pr")).toHaveCount(2);
      await expect(watches).toHaveCount(0);
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&inspector=overview`);
    }
    pr.last_error = "GitHub unavailable. Retrying.";
    await page.reload();
    await expect(expand).toHaveText("Monitors3");
    await expand.click();
    await expect(pull.getByTestId("session-watch-warning")).toContainText("GitHub unavailable");
    await clear.click();
    await expect(command.getByRole("alert")).toContainText("Could not stop monitor");
    await capture("watch-warning");
    await clear.click();
    await expect(command).toContainText("Stopped");
    await expect(expand).toHaveText("Monitors3");
    await job.getByTestId("session-monitor-stop").click();
    await expect(expand).toHaveText("Monitors3");
    await pull.getByTestId("session-monitor-stop").click();
    await expect(expand).toHaveText("Monitors3");
    expect(cleared).toEqual(["command-watch", "job-watch", "pr-watch"]);
    const refresh = page.waitForResponse((response) => response.url().includes("/api/monitors?"));
    await page.reload();
    await refresh;
    await expect(linked.getByText("Checks failing")).toBeVisible();
    await expect(expand).toHaveText("Monitors3");
    await expand.click();
    await expect(rows.filter({ hasText: "Stopped" })).toHaveCount(3);
    await capture("stopped");
    if (width === 390) {
      const count = openPullRequests;
      passing = true;
      await expect.poll(() => openPullRequests, { timeout: 7_000 }).toBeGreaterThan(count);
      await expect(linked.getByText("Checks passing")).toBeVisible();
      await inspector.getByTestId("mobile-close-inspector").click();
      await expect(inspector).toHaveCount(0);
      const closedCount = openPullRequests;
      await page.waitForTimeout(5_200);
      expect(openPullRequests).toBe(closedCount);
      passing = false;
      await page.getByTestId("session-inspector-toggle").click();
      await expect(linked.getByText("Checks failing")).toBeVisible();
    }

    offline = true;
    await linked.getByRole("button", { name: /Refresh pull request/ }).click();
    await expect(linked.getByRole("status")).toContainText("Showing last known status");
    if (width === 390) await capture("unavailable");
    offline = false;
    await linked.getByRole("button", { name: /Refresh pull request/ }).click();
    await expect(linked.getByRole("status")).toHaveCount(0);
    await linked.getByRole("button", { name: /Review pull request/ }).click();
    const review = inspector.getByTestId("pr-review-panel");
    await expect(review.getByText(title, { exact: false })).toBeVisible();
    await expect(review.getByText("Changes requested")).toBeVisible();
    await expect(review.getByTestId("pr-file-diff")).toHaveCount(1);
    await capture("review");
    await review.getByTestId("pr-discussion-tab").click();
    await review.getByRole("button", { name: /Add comment/ }).click();
    await review.getByTestId("pr-comment-input").fill("Please cover missing currency.");
    await review.getByTestId("pr-comment-send").click();
    await expect(review.getByRole("status")).toContainText("Comment sent");
    await inspector.getByRole("button", { name: "Overview", exact: true }).click();
    await linked.getByRole("button", { name: /Detach pull request/ }).click();
    await expect(prs.getByTestId("session-linked-pr")).toHaveCount(1);
  });
}
