import type { Monitor } from "@orc/core/monitors";
import { expect, type Page, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

const repo = "demo/platform";
const url = `https://github.com/${repo}/pull/31`;
const secondUrl = "https://github.com/demo/shop/pull/31";
const head = "b".repeat(40);
const title = "Share checkout validation rules";

async function mockPullWatch(page: Page) {
  let monitor: Monitor | undefined;
  const calls: string[] = [];
  const now = Math.floor(Date.now() / 1000);
  await page.route("**/api/monitors?*", (route) => {
    const session = new URL(route.request().url()).searchParams.get("session_id");
    return route.fulfill({ json: { monitors: monitor?.session_id === session ? [monitor] : [] } });
  });
  await page.route("**/api/monitors", (route) => {
    expect(route.request().method()).toBe("POST");
    const data = route.request().postDataJSON();
    expect(data).toEqual({
      session_id: HOME.chatA,
      source: { kind: "github_pr", url, events: ["checks_failed", "review", "conflict"] },
      delivery: "notify",
    });
    calls.push("create");
    monitor = {
      ...data,
      id: "shop-checks",
      state: "active",
      last_check_at: now,
      last_event: `${url} @ ${head} — failed checks: typecheck`,
      next_check_at: now + 60,
      interval_secs: 60,
    };
    return route.fulfill({ status: 201, json: { monitor } });
  });
  await page.route("**/api/monitors/shop-checks/*", (route) => {
    expect(route.request().method()).toBe("POST");
    const action = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    calls.push(action);
    if (!monitor) return route.fulfill({ status: 404 });
    monitor.state = action === "pause" ? "paused" : action === "resume" ? "active" : "stopped";
    monitor.last_error = action === "resume" ? "GitHub unavailable. Retrying." : null;
    return route.fulfill({ json: { monitor } });
  });
  return calls;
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
    const calls = await mockPullWatch(page);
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
    await capture("overview");
    const toggle = linked.getByTestId("pull-watch-toggle");
    await toggle.click();
    const settingsPanel = linked.getByTestId("pull-watch-settings");
    const help = settingsPanel.getByTestId("pull-watch-help");
    const helpText = page.getByTestId("pull-watch-help-content");
    if (width === 390) {
      await help.click();
      await expect(helpText).toBeVisible();
      await help.click();
      expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    } else {
      await help.hover();
      await expect(helpText).toBeVisible();
      // Radix tracks the pointer's path from the trigger toward the tooltip after pointerleave.
      await page.mouse.move(0, 0, { steps: 8 });
      await expect(helpText).toBeHidden();
      await help.focus();
      await expect(helpText).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await expect(helpText).toBeHidden();
    const wake = settingsPanel.getByTestId("pull-watch-wake");
    await expect(wake).not.toBeChecked();
    await wake.check();
    await capture("watch-options");
    await wake.uncheck();
    await settingsPanel.getByTestId("pull-watch-closed").uncheck();
    await settingsPanel.getByTestId("pull-watch-start").click();
    await expect(toggle).toHaveText("Watching");
    await expect(prs.getByTestId("pull-watch-toggle")).toHaveCount(1);
    if (width === 1440 && theme === "dark") {
      await page.goto(`/chat?project=all&chatThread=${HOME.chatB}&inspector=overview`);
      await expect(toggle).toBeEnabled();
      await expect(toggle).toHaveText("Watch");
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&inspector=overview`);
    }
    await page.reload();
    await expect(toggle).toHaveText("Watching");
    await toggle.click();
    const event = settingsPanel.getByTestId("pull-watch-event");
    await expect(event).toHaveText("bbbbbbb · failed checks: typecheck");
    await expect(event).toHaveAttribute("title", `${url} @ ${head} — failed checks: typecheck`);
    await capture("watch-running");
    await settingsPanel.getByTestId("pull-watch-pause").click();
    await expect(toggle).toHaveText("Paused");
    await toggle.click();
    await settingsPanel.getByTestId("pull-watch-resume").click();
    await expect(linked.getByTestId("pull-watch-warning")).toContainText("GitHub unavailable");
    await toggle.click();
    if (width === 390) await capture("watch-warning");
    expect(await inspector.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await settingsPanel.getByTestId("pull-watch-stop").click();
    await expect(toggle).toHaveText("Watch");
    expect(calls).toEqual(["create", "pause", "resume", "stop"]);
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
