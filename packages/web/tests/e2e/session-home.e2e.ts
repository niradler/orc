import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { openChatSurface, showSessionSection } from "./_chat-ui";
import { API_SECRET, repoRoot } from "./_helpers";
import { mockPreviewBridge } from "./_preview-demo";
import { HOME, mockSessionHome } from "./_session-home-demo";

const rowIds = [
  `chat:${HOME.chatA}`,
  `chat:${HOME.chatB}`,
  `native:${HOME.claudeLive}`,
  `native:${HOME.codexLive}`,
];

async function sessionList(page: Page, narrow: boolean) {
  if (narrow) await page.getByTestId("chat-sessions-button").filter({ visible: true }).click();
  await showSessionSection(page, "recents");
  if (narrow) return page.getByTestId("chat-sessions-dialog").getByTestId("chat-session-list");
  return page.getByTestId("chat-session-sidebar").getByTestId("chat-session-list");
}

const row = (list: ReturnType<Page["getByTestId"]>, id: string) =>
  list.locator(`[data-history-id="${id}"]`);

/** Escape closes the drawer and returns focus to its trigger, whose help tooltip
 *  would then cover the chat header's own controls. */
async function closeMobileNav(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mobile-nav-drawer")).toBeHidden();
  await expect(page.getByTestId("mobile-nav-open")).toBeFocused();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.getByTestId("action-help-content")).toHaveCount(0);
}

for (const width of [1440, 390])
  test.describe(`session home at ${width}px`, () => {
    const narrow = width < 1280;
    test.use({ viewport: { width, height: 900 } });

    test("lists chats, a terminal agent and an outside session with states and opens each", async ({
      page,
    }) => {
      await mockSessionHome(page);
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
      await expect(page.getByText("Here is the checkout plan.").first()).toBeVisible();
      // Chat is a regular workspace page: one notification bell in the header and
      // the Chat destination highlighted in the sidebar.
      await expect(page.locator('[data-testid="notification-bell"]:visible')).toHaveCount(1);
      if (width === 390) {
        await page.getByTestId("mobile-nav-open").click();
        await expect(page.getByTestId("mobile-nav-drawer").getByTestId("nav-chat")).toHaveAttribute(
          "aria-current",
          "page",
        );
        await closeMobileNav(page);
      } else
        await expect(page.getByTestId("workspace-sidebar").getByTestId("nav-chat")).toHaveAttribute(
          "aria-current",
          "page",
        );
      if (!narrow) await expect(page.getByTestId("session-home")).toBeVisible();

      let list = await sessionList(page, narrow);
      for (const id of rowIds) await expect(row(list, id)).toHaveCount(1);
      await expect(list.locator("[data-history-id]")).toHaveCount(4);
      await expect(row(list, `native:${HOME.claudeLive}`)).toHaveAttribute("data-state", "working");
      await expect(row(list, `native:${HOME.codexLive}`)).toHaveAttribute(
        "data-state",
        "needs-you",
      );
      await expect(
        row(list, `native:${HOME.claudeLive}`).getByTestId("chat-open-terminal"),
      ).toBeVisible();

      await row(list, `native:${HOME.claudeLive}`).getByTestId("chat-open-terminal").click();
      await expect(page).toHaveURL(new RegExp(`sessionTerminal=${HOME.terminal}`));
      await expect(page.getByTestId("session-terminal")).toBeVisible();
      await expect(page.getByTestId("chat-header-actions")).toBeHidden();

      list = await sessionList(page, narrow);
      await row(list, `chat:${HOME.chatB}`)
        .getByTestId(/^chat-(session-select|resume-thread)$/)
        .click();
      await expect(page.getByText("Three billing bugs are open.").first()).toBeVisible();
      await expect(page).not.toHaveURL(/sessionTerminal=/);
      await expect(page.getByTestId("session-terminal")).toBeHidden();

      list = await sessionList(page, narrow);
      await row(list, `native:${HOME.codexLive}`).getByTestId("chat-resume-live").click();
      await expect(page.getByText("Resumed.").first()).toBeVisible();
    });

    test("toggles the inspector and terminal drawer from the header and restores them on reload and Back", async ({
      page,
    }) => {
      await mockSessionHome(page);
      await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}`);
      await expect(page.getByTestId("session-terminal")).toBeVisible();
      await expect(page.getByTestId("session-inspector")).toHaveCount(0);

      const inspectorToggle = page
        .getByTestId("session-inspector-toggle")
        .filter({ visible: true });
      await expect(inspectorToggle).toHaveAttribute("aria-pressed", "false");
      await inspectorToggle.click();
      await expect(page).toHaveURL(/inspector=overview/);
      const inspector = page.getByTestId("session-inspector");
      await expect(inspector).toBeVisible();
      await expect(inspector.getByTestId("session-inspector-host")).toHaveCount(0);
      await expect(inspector.getByTestId("session-inspector-folder")).toContainText(
        "/home/demo/acme-shop",
      );
      await expect(inspector.getByTestId("session-inspector-branch")).toContainText(
        "fix/cart-rounding",
      );
      await expect(inspector.getByTestId("session-inspector-changes")).toContainText("1 file");
      await expect(inspector.getByTestId("session-inspector-pull-request")).toContainText(
        "#418 Round cart totals to cents",
      );
      await inspector.getByTestId("session-inspector-tab-diff").click();
      await expect(page).toHaveURL(/inspector=diff/);
      await expect(
        inspector.getByRole("button", { name: /src\/cart\/total\.ts Modified/ }),
      ).toBeVisible();

      if (narrow) await page.keyboard.press("Escape");
      else {
        const drawerToggle = page.getByTestId("session-drawer-toggle");
        await expect(drawerToggle).toHaveAttribute("aria-pressed", "false");
        await drawerToggle.click();
        await expect(page).toHaveURL(/drawer=terminal/);
        await expect(page.getByTestId("session-drawer")).toBeVisible();
        await expect(page.getByTestId("session-drawer-open")).toBeVisible();
        await expect(page.getByTestId("session-terminal-header")).toBeVisible();
        await expect(page.getByTestId("session-terminal-title")).toContainText(
          "Claude: cart rounding",
        );
        await expect(page.getByTestId("session-terminal-location")).toContainText(
          "/home/demo/acme-shop",
        );
        await expect(drawerToggle).toHaveAttribute("aria-pressed", "true");

        // Closing from the drawer header hides it and returns focus to the toggle.
        const drawer = page.getByTestId("session-drawer");
        await page.getByTestId("session-drawer-close").click();
        await expect(drawer).toHaveCount(0);
        await expect(page).not.toHaveURL(/drawer=terminal/);
        await expect(drawerToggle).toHaveAttribute("aria-pressed", "false");
        await expect(drawerToggle).toBeFocused();
        await drawerToggle.click();
        await expect(drawer).toBeVisible();

        await page.reload();
        await expect(page.getByTestId("session-terminal")).toBeVisible();
        await expect(page.getByTestId("session-inspector")).toBeVisible();
        await expect(page.getByTestId("session-inspector-tab-diff")).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(page.getByTestId("session-drawer")).toBeVisible();

        await page.goBack();
        await expect(page.getByTestId("session-drawer")).toHaveCount(0);
        await expect(page.getByTestId("session-inspector")).toBeVisible();
        return;
      }

      await expect(page).not.toHaveURL(/inspector=/);
      await page.getByTestId("session-drawer-toggle").filter({ visible: true }).click();
      await expect(page).toHaveURL(/drawer=terminal/);
      await expect(page.getByTestId("session-drawer")).toBeVisible();
      await expect(page.getByTestId("session-terminal-header")).toBeVisible();
      await page.reload();
      await expect(page.getByTestId("session-drawer")).toBeVisible();
      await page.goBack();
      await expect(page.getByTestId("session-drawer")).toHaveCount(0);
    });

    test("expands the terminal drawer over the conversation and restores it", async ({ page }) => {
      test.skip(width < 1280, "below md the terminal is a full page, not a drawer");
      await mockSessionHome(page);
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
      const messages = page.getByTestId("chat-messages");
      await expect(messages).toBeVisible();
      await page.getByTestId("session-drawer-toggle").click();
      const drawer = page.getByTestId("session-drawer");
      await expect(drawer).toBeVisible();
      const collapsed = (await drawer.boundingBox())?.height ?? 0;
      await page.getByTestId("session-drawer-expand").click();
      await expect(drawer).toHaveAttribute("data-expanded", "true");
      await expect(messages).toBeHidden();
      await expect
        .poll(async () => (await drawer.boundingBox())?.height ?? 0)
        .toBeGreaterThan(collapsed);
      await page.getByTestId("session-drawer-expand").click();
      await expect(drawer).toHaveAttribute("data-expanded", "false");
      await expect(messages).toBeVisible();
    });

    test("opens from Activity Sessions and leaving returns to that page", async ({ page }) => {
      await mockSessionHome(page, Date.now(), true);
      await page.goto("/activity?project=all");
      const billing = page.getByTestId("activity-session-group").filter({ hasText: "billing-api" });
      await expect(billing).toContainText("6 live");
      await billing.screenshot({ path: test.info().outputPath(`activity-live-${width}.png`) });
      await page
        .locator(`[data-testid="activity-session-link"][data-session-id="${HOME.codexLive}"]`)
        .click();
      await expect(page.getByText("Resumed.").first()).toBeVisible();
      await expect(page.getByTestId("session-view")).toHaveCount(0);

      const list = await sessionList(page, narrow);
      await row(list, `chat:${HOME.chatA}`)
        .getByTestId(/^chat-(session-select|resume-thread)$/)
        .click();
      await expect(page.getByText("Here is the checkout plan.").first()).toBeVisible();

      // The chat page has no close button: Back walks out through its
      // history (thread switches push entries) to the page that opened it.
      await expect(page.getByTestId("chat-close-button")).toHaveCount(0);
      for (let i = 0; i < 6 && new URL(page.url()).pathname === "/chat"; i++) await page.goBack();
      await expect(page).toHaveURL(/\/activity\?project=all$/);
      await expect(page.getByTestId("view-title")).toHaveText(/activity/i);
    });
  });

test.describe("session home on desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("collapses the list to a rail that keeps every session reachable", async ({ page }) => {
    await mockSessionHome(page);
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    await expect(page.getByTestId("chat-session-sidebar")).toBeVisible();
    await page.getByTestId("session-list-collapse").click();
    await expect(page).toHaveURL(/sessionList=hide/);
    const rail = page.getByTestId("session-rail");
    await expect(rail).toBeVisible();
    await expect(page.getByTestId("chat-session-sidebar")).toHaveCount(0);
    await expect(rail.getByTestId("session-rail-item")).toHaveCount(4);
    await expect(rail.locator(`[data-history-id="native:${HOME.codexLive}"]`)).toHaveAttribute(
      "data-state",
      "needs-you",
    );
    await rail.locator(`[data-history-id="native:${HOME.claudeLive}"]`).click();
    await expect(page.getByTestId("session-terminal")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("session-rail")).toBeVisible();
    await page.getByTestId("session-list-expand").click();
    await expect(page.getByTestId("chat-session-sidebar")).toBeVisible();
  });
});

for (const width of [1440, 390])
  for (const theme of ["dark", "light"]) {
    test(`populated session rows and home remain usable in ${theme} at ${width}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await request.patch("/api/settings", {
        headers: { Authorization: `Bearer ${API_SECRET}` },
        data: { theme },
      });
      const data = await mockSessionHome(page);
      data.chats[0].projectId = "home-project";
      await page.route(/\/api\/projects(\?.*)?$/, (route) =>
        route.fulfill({ json: { projects: [{ id: "home-project", name: "Shop" }], total: 1 } }),
      );
      await page.goto("/chat?project=all&sessionList=show");
      await showSessionSection(page, "recents");
      await expect(page.getByTestId("chat-session-list")).toBeVisible();
      await expect(
        page.locator('[data-testid="chat-history-row"][data-history-id="native:home-codex"]'),
      ).toHaveCount(1);
      await page.screenshot({
        path: test.info().outputPath(`activity-sessions-${theme}-${width}.png`),
      });
      await page
        .locator('[data-testid="chat-history-row"][data-history-id="native:home-codex"]')
        .getByTestId("chat-resume-live")
        .click();
      await expect(page.getByText("Resumed.").first()).toBeVisible();
      const list = await sessionList(page, width < 1280);
      await row(list, `chat:${HOME.chatA}`)
        .getByTestId(/^chat-(session-select|resume-thread)$/)
        .click();
      await expect(
        page.getByTestId("session-project-breadcrumb").filter({ visible: true }),
      ).toHaveText("Shop");
      if (width === 1440) {
        await page.getByTestId("session-inspector-toggle").click();
        await expect(page.getByTestId("session-inspector")).toBeVisible();
        await expect(page.getByTestId("session-inspector-folder")).toContainText(
          "/home/demo/acme-shop",
        );
      }
      await page.screenshot({ path: test.info().outputPath(`session-home-${theme}-${width}.png`) });
      if (width === 390) {
        await sessionList(page, true);
        await expect(page.getByTestId("chat-sessions-dialog")).toBeVisible();
        await expect(
          page
            .getByTestId("chat-sessions-dialog")
            .getByTestId("chat-session-list")
            .locator("[data-history-id]"),
        ).toHaveCount(4);
        await page.screenshot({
          path: test.info().outputPath(`session-list-${theme}-${width}.png`),
        });
        await page.keyboard.press("Escape");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    });
  }

test("phone session list is full screen and URL, reload, Back and Escape preserve its visibility", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSessionHome(page);
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
  await sessionList(page, true);
  await expect(page).toHaveURL(/sessionList=show/);
  // The page slides in; measure its geometry once it rests.
  await page.waitForTimeout(250);
  const dialog = page.getByTestId("chat-sessions-dialog");
  const box = await dialog.boundingBox();
  expect(box?.x).toBe(0);
  expect(box?.width).toBe(390);
  for (const control of [
    dialog.getByRole("button", { name: "Close", exact: true }),
    dialog.getByTestId("chat-history-new"),
  ]) {
    const target = await control.boundingBox();
    expect(target?.width).toBeGreaterThanOrEqual(44);
    expect(target?.height).toBeGreaterThanOrEqual(44);
  }
  await page.reload();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page).not.toHaveURL(/sessionList=show/);
  await page.goBack();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
});

test("Exit full screen returns to its source after Back and Forward", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockSessionHome(page);
  await page.goto("/activity?project=all");
  await page
    .locator(`[data-testid="activity-session-link"][data-session-id="${HOME.codexLive}"]`)
    .click();
  await expect(page.getByText("Resumed.").first()).toBeVisible();
  await expect(page.getByTestId("session-view")).toHaveCount(0);
  await page.getByTestId("session-inspector-toggle").click();
  const actions = page.getByTestId("session-inspector-session");
  await expect(actions.getByTestId("rename-session")).toBeVisible();
  await expect(actions.getByTestId("hide-session")).toBeVisible();
  await expect(actions.getByTestId("link-task")).toBeVisible();
  // Resume can replace its own history entry, so walk back to the source instead
  // of assuming a fixed number of entries.
  for (let i = 0; i < 6 && !/\/activity\?project=all$/.test(page.url()); i++) await page.goBack();
  await expect(page).toHaveURL(/\/activity\?project=all$/);
  await page.goForward();
  await expect(page.getByTestId("session-home")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/activity\?project=all$/);
});

test("leaving the phone chat page with Back keeps history as it was before opening it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSessionHome(page);
  await page.goto("/activity?project=all");
  await page.goto("/tasks?project=all");
  await openChatSurface(page);
  await expect(page.getByTestId("session-home")).toBeVisible();
  // Chat is a regular page on the phone: no close button, Back leaves it.
  await expect(page.getByTestId("chat-close-button")).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/tasks\?project=all$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/activity\?project=all$/);
});

test("breadcrumb uses recorded project ownership and unlinked terminal state stays unknown", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const data = await mockSessionHome(page);
  data.chats[0].projectId = "home-project";
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({ json: { projects: [{ id: "home-project", name: "Shop" }], total: 1 } }),
  );
  await page.route(/\/api\/terminals(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        enabled: true,
        ready: true,
        host: null,
        launchers: ["shell", "claude"],
        terminals: [
          data.terminal,
          {
            ...data.terminal,
            id: "unlinked-terminal",
            name: "Unobserved agent",
            live_session_id: null,
          },
        ],
      },
    }),
  );
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
  await showSessionSection(page, "recents");
  await expect(page.getByTestId("session-project-breadcrumb").filter({ visible: true })).toHaveText(
    "Shop",
  );
  const unknown = page.locator('[data-history-id="terminal:unlinked-terminal"]');
  await expect(unknown).toHaveAttribute("data-state", "unknown");
  await expect(unknown.getByTestId("chat-session-status")).toHaveAttribute("aria-label", /Unknown/);
  await showSessionSection(page, "recents");
  await row(page.getByTestId("chat-session-list"), `chat:${HOME.chatB}`)
    .getByTestId(/^chat-(session-select|resume-thread)$/)
    .click();
  await expect(page.getByTestId("session-project-breadcrumb").filter({ visible: true })).toHaveText(
    "Unknown project",
  );
});

test("inspector names a detached HEAD instead of claiming GitHub auth is missing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockSessionHome(page);
  // A worktree checked out at a commit answers with auth "none" and a detached
  // reason; only the reason explains the missing PR.
  await page.route(`**/api/terminals/${HOME.terminal}/git/github`, (route) =>
    route.fulfill({
      json: {
        auth: "none",
        login: null,
        items: [],
        errors: [],
        truncated: false,
        unavailable_reason: "detached_head",
      },
    }),
  );
  await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}&inspector=overview`);
  const status = page.getByTestId("session-inspector-pull-request-status");
  await expect(status).toContainText("Detached HEAD: select a branch");
  await expect(status).not.toContainText("authentication is unavailable");
});

test("the inspector Refresh pulls a pull request opened after the card loaded", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockSessionHome(page);
  let opened = false;
  await page.route(`**/api/terminals/${HOME.terminal}/git/github`, (route) =>
    route.fulfill({
      json: {
        auth: "gh",
        login: "demo",
        items: opened
          ? [
              {
                repo: "acme/shop",
                number: 419,
                title: "Opened after the push",
                url: "https://github.com/acme/shop/pull/419",
                kind: "pr",
                state: "open",
                branch: "fix/cart-rounding",
                assignees: [],
                task_ids: [],
              },
            ]
          : [],
        errors: [],
        truncated: false,
      },
    }),
  );
  await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}&inspector=overview`);
  await expect(page.getByTestId("session-inspector-pull-request-status")).toContainText(
    "No open pull request",
  );
  opened = true;
  await page.getByTestId("session-inspector-pr-refresh").click();
  await expect(page.getByTestId("session-inspector-pull-request")).toContainText(
    "Opened after the push",
  );
  await page
    .getByTestId("session-inspector")
    .screenshot({ path: test.info().outputPath("inspector-pr-refresh.png") });
});

for (const width of [1440, 390])
  for (const theme of ["dark", "light"]) {
    test(`${theme === "dark" ? "@sanity " : ""}inspector session associations at ${width}px in ${theme} theme`, async ({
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
      chats[0].cwd = String.raw`\\?\C:\Projects\demo-shop`;
      const connectedIssues = [
        {
          reference: "demo/shop#42",
          url: "https://github.com/demo/shop/issues/42",
          task_id: "cart-issue",
          title: "Checkout displays the wrong tax",
        },
        {
          reference: "demo/shop#71",
          url: "https://github.com/demo/shop/issues/71",
          task_id: null,
          title: null,
        },
      ];
      await page.route(`**/api/sessions/live/${HOME.chatA}`, async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        const { association } = route.request().postDataJSON();
        const url = "https://github.com/demo/shop/issues/88";
        expect(association.target).toEqual({ kind: "github_issue", url });
        if (association.action === "attach") {
          connectedIssues.push({ reference: "demo/shop#88", url, task_id: null, title: null });
        } else {
          expect(association.action).toBe("detach");
          connectedIssues.splice(
            connectedIssues.findIndex((item) => item.url === url),
            1,
          );
        }
        return route.fulfill({ json: { id: HOME.chatA } });
      });
      await page.route(`**/api/sessions/live/${HOME.chatA}/artifacts`, (route) =>
        route.fulfill({
          json: {
            github_issues: connectedIssues,
            scratchpads: [
              { id: "rounding-notes", title: "Cart rounding notes" },
              { id: "checkout-diagram", title: "Checkout interaction diagram" },
            ],
            tasks: [
              {
                id: "rounding-test",
                title: "Cover rounding on discounted orders",
                github_issue: null,
                source: "orc",
              },
              {
                id: "cart-issue",
                title: "Cart total differs at checkout",
                github_issue: "https://github.com/demo/shop/issues/12",
                source: "github",
              },
            ],
          },
        }),
      );
      await page.route("**/api/github/issue?*", (route) =>
        route.fulfill({
          json: { title: "Checkout displays the wrong tax", state: "open", state_reason: null },
        }),
      );
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&inspector=overview`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.getByTestId("inventory-grouped").click();
      const links = page.getByTestId("session-inspector-artifacts");
      await expect(links).toBeVisible();
      const issues = links.getByTestId("session-inspector-github-issues");
      await expect(issues.getByTestId("session-inspector-github-issue").first()).toBeHidden();
      await issues.locator("summary").click();
      await expect(issues.getByTestId("session-inspector-github-issue")).toHaveCount(2);
      await issues.getByTestId("session-inspector-github-issue").first().click();
      await expect(issues.getByText("Open", { exact: true })).toBeVisible();
      await expect(
        issues.getByRole("link", { name: "Open ORC task for demo/shop#42" }),
      ).toHaveAttribute("href", "/tasks/cart-issue");
      await issues.getByRole("button", { name: "Attach issue" }).click();
      await issues
        .getByRole("textbox", { name: "GitHub issue URL" })
        .fill("https://github.com/demo/shop/pull/88");
      await expect(issues.getByRole("button", { name: "Attach", exact: true })).toBeDisabled();
      await issues
        .getByRole("textbox", { name: "GitHub issue URL" })
        .fill("https://github.com/demo/shop/issues/88");
      await issues.getByRole("button", { name: "Attach", exact: true }).click();
      await expect(issues.getByTestId("session-inspector-github-issue")).toHaveCount(3);
      const attached = issues
        .getByTestId("session-inspector-github-issue")
        .filter({ hasText: "demo/shop#88" });
      if ((await attached.getAttribute("aria-expanded")) !== "true") await attached.click();
      await issues.getByRole("button", { name: "Detach demo/shop#88" }).click();
      await expect(issues.getByTestId("session-inspector-github-issue")).toHaveCount(2);
      await issues.getByTestId("session-inspector-github-issue").first().click();
      const prActions = await Promise.all(
        ["review-pr", "open-pr", "pr-refresh"].map((action) =>
          page.getByTestId(`session-inspector-${action}`).boundingBox(),
        ),
      );
      const firstAction = prActions[0];
      expect(firstAction).not.toBeNull();
      for (const action of prActions) {
        expect(action?.y).toBe(firstAction?.y);
        expect(action?.height).toBeGreaterThanOrEqual(width === 390 ? 44 : 32);
      }
      await expect(page.getByTestId("session-inspector-folder")).toHaveText(
        "C:/Projects/demo-shop",
      );
      await expect(links.getByTestId("session-inspector-scratchpads-link").first()).toBeHidden();
      await page.screenshot({
        path: test.info().outputPath(`session-links-collapsed-${theme}-${width}.png`),
      });
      for (const kind of ["scratchpads", "tasks"]) {
        await links.getByTestId(`session-inspector-${kind}`).locator("summary").click();
      }
      await expect(links.getByTestId("session-inspector-scratchpads-link").first()).toHaveAttribute(
        "href",
        "/knowledge/scratchpads/rounding-notes",
      );
      await expect(links.getByTestId("session-inspector-tasks-link").first()).toHaveAttribute(
        "href",
        "/tasks/rounding-test",
      );
      await expect(links.locator('[data-task-source="orc"]')).toHaveCount(1);
      await expect(links.locator('[data-task-source="github"]')).toHaveCount(1);
      await expect(links.getByTestId("session-inspector-task-github-link")).toHaveAttribute(
        "href",
        "https://github.com/demo/shop/issues/12",
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({
        path: test.info().outputPath(`session-links-expanded-${theme}-${width}.png`),
      });
    });
  }

for (const width of [1440, 390]) {
  test(`outside chat file opens read-only without desktop at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const { chats } = await mockSessionHome(page);
    const target = "/home/demo/reports/summary.html";
    chats[0].messages[1].content = `Review the report at \`${target}${width === 390 ? "#L42" : ":42"}\`.`;
    await page.route(/\/api\/terminals\/[^/]+\/files\/resolve\?/, (route) =>
      route.fulfill({ status: 400, json: { error: `${target} is outside this checkout` } }),
    );
    await page.route(/\/api\/desktop-preview\/file\?/, (route) => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get("session_id")).toBe(HOME.chatA);
      expect(params.get("target")).toBe(target);
      return route.fulfill({
        json: {
          kind: "text",
          path: target,
          root: "/home/demo/reports",
          host: null,
          editable: false,
          content: `${"<!-- Daily report -->\n".repeat(41)}<h1>Order summary</h1>`,
        },
      });
    });
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    await page.getByTestId("chat-file-link").first().click();
    const viewer = page.getByTestId("outside-file");

    await expect(viewer).toContainText("Read-only");
    await expect(viewer.getByTestId("preview-filename")).toHaveText("summary.html");
    await expect(page).toHaveURL(/line=42/);
    await expect(viewer).toContainText("<h1>Order summary</h1>");
    await expect(viewer.locator(".cm-activeLine")).toContainText("Order summary");
    await expect(viewer.getByTestId("code-editor")).toHaveAttribute("data-read-only", "true");
    await page.screenshot({ path: test.info().outputPath(`outside-${width}.png`) });
    if (width === 1440) {
      await page.evaluate(() =>
        window.dispatchEvent(new StorageEvent("storage", { key: "orc_theme", newValue: "light" })),
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.screenshot({
        animations: "disabled",
        path: test.info().outputPath("outside-light.png"),
      });
    }
    await expect(viewer.locator('[contenteditable="true"],iframe')).toHaveCount(0);
  });

  test(`a comparison file URL opens read-only from the saved chat at ${width}px`, async ({
    page,
  }, info) => {
    const cwd = info.outputPath("workspace");
    await mkdir(cwd, { recursive: true });
    execFileSync("git", ["init", "--quiet", cwd], { windowsHide: true, timeout: 10000 });
    const desktop = info.outputPath("real1440-pair.png");
    const phone = info.outputPath("Phone #1 %20.png");
    await copyFile(join(repoRoot(), "packages/web/public/icon-192.png"), desktop);
    await copyFile(join(repoRoot(), "packages/web/public/icon-512.png"), phone);
    const target = pathToFileURL(width === 390 ? phone : desktop).href;
    const id = crypto.randomUUID();
    const thread = {
      id,
      cwd,
      title: "Visual review",
      config: ChatSettingsSchema.parse({}),
      host: null,
      runtimeId: null,
      backend: "codex-cli",
      sourceId: null,
      updatedAt: Date.now(),
      messages: [
        {
          id: "comparison",
          role: "assistant",
          timestamp: Date.now(),
          content: `[Desktop comparison](${pathToFileURL(desktop)}) · [Phone comparison](${pathToFileURL(phone)})`,
        },
      ],
    };
    execFileSync(
      "bun",
      [
        "-e",
        'import {getSqlite} from "./packages/db/src/client.ts";import {ChatStore} from "./packages/db/src/chat.ts";new ChatStore(getSqlite()).save(JSON.parse(process.argv[1]));',
        JSON.stringify(thread),
      ],
      { cwd: repoRoot(), timeout: 10000, windowsHide: true },
    );
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    }, API_SECRET);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`/chat?project=all&chatThread=${id}`);
    const response = page.waitForResponse((r) =>
      new URL(r.url()).pathname.endsWith("/files/resolve"),
    );
    await page
      .getByTestId("chat-file-link")
      .filter({ hasText: width === 390 ? "Phone comparison" : "Desktop comparison" })
      .click();
    expect(new URL((await response).url()).searchParams.get("target")).toBe(target);
    const viewer = page.getByTestId("outside-file");
    await expect(viewer.getByRole("img")).toHaveJSProperty(
      "naturalWidth",
      width === 390 ? 512 : 192,
    );
    await expect(viewer).toContainText("Read-only");
    await expect(page.getByTestId("file-save")).toHaveCount(0);
    const name = viewer.getByTestId("preview-filename");
    await expect(name).toHaveText(width === 390 ? "Phone #1 %20.png" : "real1440-pair.png");
    await expect(viewer).not.toContainText("file://");
    await page.screenshot({ path: info.outputPath(`comparison-${width}.png`) });
    if (width === 390) await name.click();
    else await name.press("Enter");
    const path = page.getByTestId("preview-full-path");
    await expect(path).toHaveText((width === 390 ? phone : desktop).replaceAll("\\", "/"));
    await page.keyboard.press("Escape");
    await expect(path).toBeHidden();
    await expect(name).toBeFocused();
  });

  test(`outside chat file shows images and access errors at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const { chats } = await mockSessionHome(page);
    const path = "/home/demo/reports/chart.png";
    chats[0].messages[1].content = `See \`${path}\`.`;
    await page.route(/\/api\/terminals\/[^/]+\/files\/resolve\?/, (route) =>
      route.fulfill({ status: 400, json: { error: `${path} is outside this checkout` } }),
    );
    let denied = false;
    await page.route(/\/api\/desktop-preview\/file\?/, (route) =>
      denied
        ? route.fulfill({ status: 400, json: { error: "File exceeds preview size limit" } })
        : route.fulfill({
            json: {
              kind: "image",
              path,
              content:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              editable: false,
            },
          }),
    );
    const open = async () => {
      await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
      await page.getByTestId("chat-file-link").first().click();
    };
    await open();
    const viewer = page.getByTestId("outside-file");
    await expect(viewer.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
    await viewer.getByRole("button", { name: "Close preview" }).click();
    await expect(viewer).toBeHidden();
    denied = true;
    await open();
    await expect(viewer.getByRole("alert")).toHaveText("File exceeds preview size limit");
  });

  test(`@sanity a plain chat file path opens the Inspector Files tab at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    if (width === 1440) await mockPreviewBridge(page);
    const { chats, terminal } = await mockSessionHome(page);
    const root = width === 1440 ? "C:/project" : "/home/demo/acme-shop";
    chats[0].cwd = root;
    terminal.cwd = root;
    const paths = ["readme.md", "./readme.md", `${root}/readme.md`];
    chats[0].messages[1].content = `See ${paths[0]}, ${paths[1]}, or \`${paths[2]}\`.`;
    const opened: string[] = [];
    const resolved: string[] = [];
    await page.route(/\/api\/terminals\/[^/]+\/files\/resolve\?/, (route) => {
      resolved.push(new URL(route.request().url()).searchParams.get("target") ?? "");
      return route.fulfill({ json: { path: "readme.md", directory: false } });
    });
    await page.route(/\/api\/terminals\/[^/]+\/files(?:\?|$)/, (route) => {
      const path = new URL(route.request().url()).searchParams.get("path") ?? "";
      if (path) opened.push(path);
      const entry = { path: "readme.md", name: "readme.md", directory: false };
      return route.fulfill({
        json: path
          ? {
              root,
              path,
              content:
                "# Checkout guide\n\nFollow these steps to validate the checkout flow before a release.\n\n## Before you start\n\n- Run the local tests.\n- Check the cart total, tax and shipping.\n\n## What to record\n\nWrite down the build number and the expected total.",
              entries: null,
              binary: false,
            }
          : { root, path, entries: [entry], content: null, binary: false },
      });
    });
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    const links = page.getByTestId("chat-file-link");
    await expect(links).toHaveText(paths);
    expect(opened).toEqual([]);
    if (width === 390) {
      await page.screenshot({ path: test.info().outputPath("chat-file-links-390.png") });
    }
    for (const index of paths.keys()) {
      if (index) await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
      await links.nth(index).click();
      await expect(page).toHaveURL(/inspector=files/);
      await expect(page.getByTestId("file-preview")).toContainText("Checkout guide");
    }
    expect(resolved).toEqual(paths);
    expect(opened).toEqual(paths.map(() => "readme.md"));
    const preview = page.getByTestId("file-preview");
    const fileHeader = page.getByTestId("file-preview-header");
    await expect(fileHeader.getByTestId("markdown-mode-edit")).toBeVisible();
    await expect(fileHeader.getByTestId("markdown-expand")).toBeVisible();
    await expect(fileHeader.getByTestId("file-copy-path")).toBeVisible();
    await expect(preview.getByTestId("markdown-expand")).toHaveCount(0);
    await expect(preview.getByTestId("markdown-preview")).toBeVisible();
    await expect(page.getByTestId("file-save")).toHaveCount(0);
    await expect(page.getByTestId("files-tree")).toBeHidden();
    const readable = preview.getByTestId("markdown-preview");
    expect(await readable.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect((await readable.boundingBox())?.height).toBeGreaterThan(400);
    await page.evaluate(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "orc_theme", newValue: "dark" }));
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({
      path: test.info().outputPath(`chat-file-inspector-${width}.png`),
      animations: "disabled",
    });
    const copy = page.getByTestId("file-copy-path");
    if (width === 1440) {
      await copy.focus();
      await copy.press("Alt+Shift+C");
    } else {
      await copy.click();
    }
    await fileHeader.getByTestId("markdown-expand").click();
    await expect(preview.getByTestId("markdown-editor")).toHaveAttribute("data-expanded", "true");
    await preview.getByRole("button", { name: "Exit fullscreen" }).click();
    await expect(fileHeader.getByTestId("markdown-expand")).toBeFocused();
    await expect(page.getByRole("status").filter({ hasText: "Path copied" })).toHaveText(
      "Path copied",
    );
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      width === 1440 ? "C:\\project\\readme.md" : `${root}/readme.md`,
    );
    if (width === 1440) {
      await page.getByTestId("file-open-in-editor").click();
      expect(await page.evaluate(() => Reflect.get(window, "__externalFile"))).toEqual({
        path: `${root}/readme.md`,
        host: null,
      });
    } else {
      await expect(page.getByTestId("file-open-in-editor")).toHaveCount(0);
      expect((await copy.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await page.getByTestId("file-preview-browse").click();
    await expect(page.getByTestId("files-tree")).toBeVisible();
    await page.getByTestId("file-entry").filter({ hasText: "readme.md" }).click();
    await expect(page.getByTestId("files-tree")).toBeHidden();
    await expect(preview.getByTestId("markdown-preview")).toBeVisible();
    await fileHeader.getByTestId("markdown-mode-edit").click();
    await expect(page.getByTestId("file-editor-input")).toBeVisible();
    await expect(page.getByTestId("file-save")).toBeVisible();
    const formatting = preview.getByTestId("markdown-formatting-toggle");
    const toolbar = preview.getByTestId("markdown-toolbar");
    await expect(formatting).toHaveAttribute("aria-expanded", "false");
    await expect(toolbar).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath(`chat-file-edit-${width}.png`),
      animations: "disabled",
    });
    await formatting.click();
    await expect(formatting).toHaveAttribute("aria-expanded", "true");
    await expect(toolbar.getByRole("button", { name: "Bold" })).toBeVisible();
    if (width === 390) {
      await page.screenshot({
        path: test.info().outputPath("chat-file-formatting-390.png"),
        animations: "disabled",
      });
    }
    await formatting.click();
    await expect(toolbar).toHaveCount(0);
    await expect(page.getByTestId("file-editor-input")).toContainText("Checkout guide");
    if (width === 1440) {
      await fileHeader.getByTestId("markdown-mode-read").click();
      await page.evaluate(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: "orc_theme", newValue: "light" }));
      });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.screenshot({
        path: test.info().outputPath("chat-file-inspector-1440-light.png"),
        animations: "disabled",
      });
    }
  });

  test(`@sanity chat and inspector share an image viewer at ${width}px`, async ({
    page,
    context,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const theme = width === 1440 ? "dark" : "light";
    const settings = await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { theme },
    });
    expect(settings.ok()).toBe(true);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const screenshots = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 360;
      canvas.height = 200;
      const preview = canvas.getContext("2d");
      if (!preview) throw new Error("Could not create preview fixture");
      preview.fillStyle = "#e9eff6";
      preview.fillRect(0, 0, 360, 200);
      preview.fillStyle = "#ffffff";
      preview.fillRect(16, 16, 328, 168);
      preview.fillStyle = "#1a2c47";
      preview.font = "bold 24px sans-serif";
      preview.fillText("Order summary", 36, 55);
      preview.font = "16px sans-serif";
      preview.fillText("Subtotal                $24.00", 36, 100);
      preview.fillText("Total                       $24.00", 36, 140);
      const first = canvas.toDataURL("image/png");
      preview.fillStyle = "#cae8d5";
      preview.fillRect(240, 110, 80, 35);
      return [first, canvas.toDataURL("image/png")];
    });
    const { chats } = await mockSessionHome(page);
    chats[0].messages[0].attachments = [
      {
        id: "report-file",
        path: "/demo/uploads/report.png",
        name: "report.png",
        mimeType: "image/png",
        size: 9400,
      },
    ];
    await page.route("**/api/sessions/live/*/artifacts", (route) =>
      route.fulfill({ json: { chat_thread_id: null, scratchpads: [], tasks: [] } }),
    );
    await page.route("**/api/desktop-preview/attachment-image?*", (route) =>
      route.fulfill({
        json: { type: "image", mimeType: "image/png", data: screenshots[0].split(",")[1] },
      }),
    );
    const reply = chats[0].messages[1];
    reply.activity = screenshots.map((screenshot, position) => ({
      type: "tool",
      id: `order-summary-screenshot-${position}`,
      name: position === 0 ? "mcp__orc__session_attach_image" : "browser_screenshot",
      input: position === 0 ? JSON.stringify({ path: "/demo/screens/order-summary.png" }) : "",
      result: JSON.stringify([
        { type: "image", mimeType: "image/png", data: screenshot.split(",")[1] },
      ]),
    }));
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    const inline = page.getByTestId("chat-inline-images");
    const first = inline.getByTestId("session-image-thumbnail").first();
    await expect(inline.getByTestId("session-image-thumbnail")).toHaveCount(2);
    await expect(first).toBeVisible();
    await expect(page.getByTestId("chat-activity")).toBeHidden();
    await page.screenshot({ path: test.info().outputPath(`inline-tool-screenshot-${width}.png`) });
    await first.click();
    const viewer = page.getByTestId("session-image-viewer");
    await expect(viewer).toBeVisible();
    await expect
      .poll(() =>
        viewer
          .getByTestId("session-image-full")
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(360);
    await expect(viewer.getByRole("heading")).toHaveText("Image 1 of 2");
    const actions = await Promise.all(
      ["Previous image", "Next image", "Close viewer"].map((name) =>
        viewer.getByRole("button", { name }).boundingBox(),
      ),
    );
    expect(
      actions.every(
        (action) =>
          action?.y === actions[0]?.y && (action?.height ?? 0) >= (width === 390 ? 44 : 32),
      ),
    ).toBe(true);
    expect((await viewer.boundingBox())?.width).toBeLessThan(width);
    await expect(viewer.getByTestId("session-image-path")).toHaveText(
      "/demo/screens/order-summary.png",
    );
    await viewer.getByRole("button", { name: "Copy image path" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "/demo/screens/order-summary.png",
    );
    await viewer.getByRole("button", { name: "Actual size" }).click();
    await expect(viewer.getByRole("button", { name: "Actual size", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
    await expect(viewer.getByLabel("Image zoom", { exact: true })).toHaveText("125%");
    await expect
      .poll(() =>
        viewer
          .getByTestId("session-image-full")
          .evaluate((image) => image.getBoundingClientRect().width),
      )
      .toBe(450);
    for (let step = 0; step < 11; step++)
      await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Zoom in", exact: true })).toBeDisabled();
    await expect
      .poll(() =>
        viewer
          .getByTestId("session-image-canvas")
          .evaluate((canvas) => canvas.scrollWidth > canvas.clientWidth),
      )
      .toBe(true);
    await page.mouse.move(4, 4);
    await page.screenshot({ path: test.info().outputPath(`session-image-zoom-${width}.png`) });
    await viewer.getByRole("button", { name: "Actual size", exact: true }).click();
    await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
    await page.keyboard.press("+");
    await expect(viewer.getByLabel("Image zoom", { exact: true })).toHaveText("150%");
    await page.keyboard.press("-");
    await expect(viewer.getByLabel("Image zoom", { exact: true })).toHaveText("125%");
    await viewer.getByRole("button", { name: "Fit to window", exact: true }).click();
    await expect(viewer.getByLabel("Image zoom", { exact: true })).toHaveText("Fit");
    await viewer.getByRole("button", { name: "Next image" }).click();
    await expect(viewer.getByRole("heading")).toHaveText("Image 2 of 2");
    await expect(viewer.getByTestId("session-image-path")).toHaveText("No file path supplied");
    await expect(viewer.getByRole("button", { name: "Copy image path" })).toHaveCount(0);
    await expect(viewer.getByRole("link", { name: "Download image" })).toHaveAttribute(
      "download",
      "session-image-2.png",
    );
    await page.mouse.move(4, 4);
    await page.screenshot({ path: test.info().outputPath(`session-image-viewer-${width}.png`) });
    if (width === 1440) {
      await page.evaluate(() => document.documentElement.classList.remove("dark"));
      await page.screenshot({
        path: test.info().outputPath("session-image-viewer-1440-light.png"),
      });
    }
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await expect(first).toBeFocused();

    await page.getByTestId("chat-turn-fold-summary").click();
    const tool = page.getByTestId("chat-tool").first();
    await tool.locator("summary").click();
    await tool.getByTestId("session-image-thumbnail").click();
    await expect(viewer.getByTestId("session-image-path")).toHaveText(
      "/demo/screens/order-summary.png",
    );
    await viewer.getByRole("button", { name: "Copy image path" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "/demo/screens/order-summary.png",
    );
    await viewer.getByRole("button", { name: "Close viewer" }).click();
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&inspector=overview`);
    await page.getByTestId("inventory-grouped").click();
    const gallery = page.getByTestId("session-inspector-images");
    await expect(gallery).toBeVisible();
    await expect(gallery.getByTestId("session-image-thumbnail").first()).toBeHidden();
    await gallery.locator("summary").click();
    await expect(gallery.getByTestId("session-image-thumbnail")).toHaveCount(3);
    await expect(gallery.getByRole("button", { name: "Copy image path" })).toHaveCount(0);
    await gallery.getByRole("button", { name: "Open report.png" }).click();
    await expect(viewer.getByTestId("session-image-full")).toBeVisible();
    await viewer.getByRole("button", { name: "Copy image path" }).click();
    await expect(viewer.getByRole("status").filter({ hasText: "Image path copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "/demo/uploads/report.png",
    );
    await page.mouse.move(4, 4);
    await page.screenshot({
      path: test.info().outputPath(`session-attachment-viewer-${width}.png`),
    });
    await viewer.getByRole("button", { name: "Close viewer" }).click();
    await page.screenshot({ path: test.info().outputPath(`session-image-gallery-${width}.png`) });
    await gallery.getByTestId("session-image-thumbnail").nth(1).click();
    await expect(viewer.getByRole("heading")).toHaveText("Image 2 of 3");
    await page.goto(`/chat?project=all&chatThread=${HOME.chatB}&inspector=overview`);
    await expect(page.getByTestId("session-inspector-images")).toHaveCount(0);
  });
}
