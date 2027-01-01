import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { captureState } from "./_capture-state";
import { openChatHistory, openChatSettings, openChatSurface, waitHistoryClosed } from "./_chat-ui";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

for (const width of [1440, 390]) {
  test(`session provider identity, resume context and responsive header at ${width}px`, async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const saved: ChatThread = {
      id: "80000000-0000-4000-8000-000000000001",
      title: "Cursor on build host",
      config: ChatSettingsSchema.parse({ agent: "cursor", model: "fixture-model" }),
      cwd: "/fixture/cursor",
      host: "build-host",
      runtimeId: "cursor-runtime",
      sourceId: null,
      backend: "cursor-cli",
      updatedAt: now - 2000,
      messages: [],
    };
    const resumed: ChatThread = {
      ...saved,
      id: "80000000-0000-4000-8000-000000000002",
      title: "Review the release build",
      config: ChatSettingsSchema.parse({ agent: "claude", model: "claude-sonnet-4-6" }),
      cwd: "/workspaces/storefront",
      host: "claude-host",
      runtimeId: "claude-runtime",
      sourceId: "native-claude",
      backend: "claude-cli",
      projectId: "demo",
      messages: [
        { id: "u1", role: "user", content: "Check the release build.", timestamp: now - 60000 },
        {
          id: "a1",
          role: "assistant",
          content:
            "The release build passed on `claude-host`. All **28 tests** passed.\n\nThe production bundle is ready in `dist/`. I left deployment pending.",
          timestamp: now - 10000,
        },
      ],
      updatedAt: now - 1000,
    };
    let resumeCalls = 0;
    let savedReads = 0;
    await page.addInitScript(
      (secret) =>
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
      API_SECRET,
    );
    await page.route("**/api/projects?**", (route) =>
      route.fulfill({
        json: {
          projects: [{ id: "demo", name: "Release", status: "active", path: resumed.cwd }],
          total: 1,
        },
      }),
    );
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({
        json: { models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6" }], warning: null },
      }),
    );
    await page.route("**/api/chat/threads{,?window=tail*}", async (route) => {
      if (route.request().method() === "POST") {
        expect(route.request().postDataJSON()).toEqual({ sourceSessionId: "native-claude" });
        resumeCalls++;
        await route.fulfill({ json: resumed });
      } else
        await route.fulfill({
          json: {
            threads: [
              {
                id: saved.id,
                title: saved.title,
                agent: "cursor",
                running: false,
                updatedAt: saved.updatedAt,
              },
            ],
          },
        });
    });
    await page.route(`**/api/chat/threads/${saved.id}{,?window=tail*}`, (route) => {
      savedReads++;
      return route.fulfill({ json: saved });
    });
    await page.route("**/api/chat/threads/*/live", (route) =>
      route.fulfill({ status: 204, body: "" }),
    );
    await page.route("**/api/sessions/archive?**", (route) =>
      route.fulfill({ json: { sessions: [], has_more: false } }),
    );
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({
        json: {
          sessions: [
            {
              id: "native-claude",
              session_id: "claude-runtime",
              agent: "claude",
              name: resumed.title,
              host: resumed.host,
              cwd: resumed.cwd,
              status: "stopped",
              last_activity_at: new Date(now - 1000).toISOString(),
              created_at: new Date(now - 1000).toISOString(),
            },
            {
              id: "native-codex",
              session_id: "codex-runtime",
              agent: "codex",
              name: "Working Codex",
              host: null,
              cwd: "/fixture/codex",
              status: "running",
              last_activity_at: new Date(now).toISOString(),
              created_at: new Date(now).toISOString(),
            },
          ],
          has_more: false,
        },
      }),
    );
    await page.request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { theme: "dark" },
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/tasks?chat=full");
    await page.getByTestId("chat-input").fill("Keep my unsent local draft");
    await openChatHistory(page);
    const list = page.getByTestId("chat-session-list");
    await expect(list.locator('[data-history-id="native:native-codex"]')).toHaveAttribute(
      "data-state",
      "working",
    );
    for (const provider of ["codex", "claude", "cursor"]) {
      const icon = list
        .locator(`[data-testid="chat-session-provider"][data-provider="${provider}"]`)
        .first();
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute("data-agent-mark", provider);
      await expect(icon).toHaveAttribute("role", "img");
      // Official marks are fill-based paths: monochrome brands inherit currentColor,
      // coloured brands (Claude) keep their brand fill.
      await expect(icon.locator("svg path").first()).toHaveAttribute(
        "fill",
        /^(currentColor|#[0-9a-fA-F]{6})$/,
      );
    }
    await expect(list.locator("details,summary,h2,h3")).toHaveCount(0);
    await captureState(page, {
      path: testInfo.outputPath(`session-history-providers-${width}.png`),
      animations: "disabled",
    });
    await expect(
      page
        .getByRole("button", { name: "New session", exact: true })
        .filter({ visible: true })
        .last(),
    ).toBeVisible();
    await list
      .locator(`[data-history-id="chat:${saved.id}"]`)
      .getByTestId("chat-resume-thread")
      .click();
    await waitHistoryClosed(page);
    await expect(
      page.getByTestId("chat-agent-model-button").filter({ visible: true }),
    ).toHaveAccessibleName(/Cursor/);
    await expect(page.getByTestId("chat-model-current")).toContainText("fixture-model");
    expect(savedReads).toBeGreaterThanOrEqual(1);
    expect(savedReads).toBeLessThanOrEqual(3);
    await openChatSettings(page, "customize");
    await expect(page.getByTestId("chat-config-dialog")).toContainText("build-host");
    await expect(page.getByTestId("chat-config-dialog")).toContainText(saved.cwd);
    await page.getByTestId("chat-agent-options").locator("summary").click();
    await page.getByTestId("chat-agent-options-input").fill('["--keep-unsaved-on-resize"]');
    await page.setViewportSize({ width: width === 1440 ? 390 : 1440, height: 844 });
    await expect(page.getByTestId("chat-config-dialog")).toBeVisible();
    await expect(page.getByTestId("chat-config-dialog")).toHaveCount(1);
    await expect(page.getByTestId("chat-agent-options-input")).toHaveValue(
      '["--keep-unsaved-on-resize"]',
    );
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByTestId("chat-agent-options-input")).toHaveValue(
      '["--keep-unsaved-on-resize"]',
    );

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-options-button")).toBeVisible();
    await expect(page.getByTestId("chat-options-button")).toContainText(saved.title);
    await expect(page.getByTestId("chat-refresh-button")).toHaveCount(0);
    await expect(page.getByTestId("chat-analytics-button")).toHaveCount(0);
    await openChatHistory(page);
    await list
      .locator('[data-history-id="native:native-claude"]')
      .getByTestId("chat-resume-live")
      .click();
    await waitHistoryClosed(page);
    expect(resumeCalls).toBe(1);
    await expect(page.getByTestId("chat-model-current")).toContainText("Sonnet 4.6");
    await expect(
      page.getByTestId("chat-agent-model-button").filter({ visible: true }),
    ).toHaveAccessibleName(/Claude Code/);
    await openChatSettings(page);
    await expect(page.getByTestId("chat-config-dialog")).toContainText("claude-host");
    await expect(page.getByTestId("chat-config-dialog")).toContainText(resumed.cwd);
    await page.keyboard.press("Escape");
    if (await page.getByRole("dialog", { name: "Session actions", exact: true }).isVisible())
      await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-messages")).toContainText("The release build passed");
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toHaveCount(1);
    await expect(page.getByTestId("session-view")).toHaveCount(0);
    await expect(page.getByTestId("session-messages")).toHaveCount(0);
    await captureState(page, {
      path: testInfo.outputPath(`session-header-${width}.png`),
      animations: "disabled",
    });
    if (width === 390) {
      const reply = page.locator('[data-testid="chat-message"][data-role="assistant"]').last();
      await reply.getByTestId("chat-message-selection-menu").click();
      await expect(page.getByTestId("chat-message-selection-actions")).toBeVisible();
      await captureState(page, {
        path: testInfo.outputPath("message-menu-390.png"),
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
    }
    if (width === 1440) {
      await toggleThemeInPlace(page);
      await captureState(page, {
        path: testInfo.outputPath("session-header-light-1440.png"),
        animations: "disabled",
      });
      await toggleThemeInPlace(page);
    }
    const title = page.getByTestId("chat-options-button");
    await expect(title).toContainText(resumed.title);
    const project = page.getByTestId("session-project-breadcrumb");
    await expect(project).toHaveText("Release");
    await project.click();
    if (width === 390) await page.getByTestId("chat-header-workspace").click();
    await expect(page.getByTestId("chat-workspace-full-path")).toContainText(resumed.cwd);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-header-workspace")).toBeFocused();
    await page.keyboard.press(width === 390 ? "Escape" : "Tab");
    await expect(title).toBeFocused();
    await page.keyboard.press("Enter");
    const menu = page.getByTestId("chat-actions-menu");
    await expect(menu.getByTestId("chat-analytics-button")).toBeVisible();
    await expect(menu.getByTestId("chat-compact-button")).toBeVisible();
    for (const action of ["chat-continue-terminal", "chat-refresh-button"]) {
      await expect(page.getByTestId(action)).toHaveCount(1);
      await expect(menu.getByTestId(action)).toBeVisible();
    }
    await captureState(page, {
      path: testInfo.outputPath(`session-actions-more-${width}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-options-button")).toBeFocused();
    await openChatHistory(page);
    const draft = list.locator('[data-history-id^="draft:"]');
    await draft.getByTestId("chat-session-select").click();
    await waitHistoryClosed(page);
    await expect(page.getByTestId("chat-input")).toHaveValue("Keep my unsent local draft");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await captureState(page, {
      path: testInfo.outputPath(`session-controls-${width}.png`),
      animations: "disabled",
    });
    if (width === 1440) {
      await page.getByTestId("nav-tasks").click();
      await toggleThemeInPlace(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await openChatSurface(page);
      await page.getByTestId("chat-fullscreen-button").filter({ visible: true }).click();
      await expect(page.getByTestId("chat-session-sidebar")).toBeVisible();
      await expect(page.getByTestId("chat-options-button")).toBeVisible();
      await expect
        .poll(async () => (await page.getByTestId("chat-panel").boundingBox())?.width ?? 0)
        .toBeGreaterThan(1000);
      await expect(page.getByTestId("chat-input")).toHaveValue("Keep my unsent local draft");
      await captureState(page, {
        path: testInfo.outputPath("session-controls-light-1440.png"),
        animations: "disabled",
      });
      await page.getByTestId("nav-tasks").click();
      await toggleThemeInPlace(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      // The composer draft is user content: a full reload restores it with the tab.
      await page.goto("/tasks?chat=full");
      await expect(page.getByTestId("chat-input")).toHaveValue("Keep my unsent local draft");
    }
  });
}

test("temporary process-only sessions do not make the Done count jump on refresh", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const previousVisit = Date.now() - 60_000;
  await page.addInitScript(
    ({ secret, previousVisit }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      localStorage.setItem("orc_session_seen", JSON.stringify({ since: previousVisit, seen: {} }));
    },
    { secret: API_SECRET, previousVisit },
  );
  const indexed = {
    id: "native-indexed",
    session_id: "indexed",
    name: "Indexed Claude session",
    agent: "claude",
    cwd: "/demo",
    status: "idle",
    last_activity_at: new Date().toISOString(),
  };
  const pending = Array.from({ length: 11 }, (_, i) => ({
    ...indexed,
    id: `process-${i}`,
    session_id: `process-${i}`,
    name: `Discovered process ${i}`,
    transcript_pending: true,
  }));
  const olderParent = {
    ...indexed,
    id: "older-parent",
    session_id: "older-parent",
    name: "Previously read session",
    last_activity_at: new Date(previousVisit - 60_000).toISOString(),
  };
  const pendingChild = {
    ...pending[0],
    id: "pending-child",
    session_id: "pending-child",
    parent_id: olderParent.id,
  };
  let sessions = [indexed, olderParent, pendingChild, ...pending];
  const archived = [pending[1], pending[2]].map((entry, index) => ({
    id: `archived-${index}`,
    agent: "claude",
    native_id: entry.session_id,
    source_id: "test-archive",
    project_id: null,
    title: entry.name,
    metadata: { cwd: "/demo" },
    updated_at: index === 0 ? indexed.last_activity_at : olderParent.last_activity_at,
  }));
  await page.route(
    (url) => url.pathname === "/api/chat/threads",
    (route) => route.fulfill({ json: { threads: [] } }),
  );
  await page.route(
    (url) => url.pathname === "/api/terminals",
    (route) => route.fulfill({ json: { terminals: [] } }),
  );
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({ json: { sessions: archived, has_more: false } }),
  );
  await page.route("**/api/sessions/live?**", (route) => route.fulfill({ json: { sessions } }));
  await page.route("**/api/sessions/live/sync", (route) =>
    route.fulfill({ json: { results: [] } }),
  );
  await page.goto("/tasks?chat=full");
  await page.getByTestId("chat-session-filters").click();
  const count = (state: "done" | "all") =>
    page.getByTestId(`session-filter-${state}`).getByTestId("session-filter-count");
  const refresh = page.getByTestId("session-list-refresh").filter({ visible: true });
  await expect(count("all")).toHaveText("13");
  await expect(count("done")).toHaveText("2");
  sessions = [indexed, olderParent];
  await refresh.click();
  await expect(count("all")).toHaveText("4");
  await expect(count("done")).toHaveText("2");
  const recorded = { ...pending[0], transcript_pending: false };
  sessions = [indexed, olderParent, pendingChild, recorded, ...pending.slice(1)];
  await refresh.click();
  await expect(count("all")).toHaveText("13");
  await expect(count("done")).toHaveText("3");
});
