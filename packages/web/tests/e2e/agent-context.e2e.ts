import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

const source = [
  "Visible question before context.",
  "<recommended_plugins>",
  'Hidden plugin guidance <img src="https://example.invalid/tracker" onerror="window.contextXss=true">',
  "<nested>Nested guidance</nested>",
  "</recommended_plugins>",
  "Visible answer after context.",
  "<system-reminder>Hidden reminder</system-reminder>",
  "```xml\n<example_context>Code example stays visible</example_context>\n```",
].join("\n");

for (const width of [1440, 390]) {
  test(`agent context is collapsed in chat and session history at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(
      (secret) =>
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
      API_SECRET,
    );
    const session = {
      id: "context-fixture",
      session_id: "native-context",
      name: "Context fixture",
      agent: "codex",
      status: "stopped",
      cwd: "/fixture",
      project_id: null,
      last_activity_at: Date.now(),
      tokens_used: null,
    };
    const transcript = {
      turns: [
        { index: 0, role: "user", time: null, blocks: [{ type: "text", text: source }] },
        {
          index: 1,
          role: "assistant",
          time: null,
          blocks: [
            { type: "tool_use", name: "Edit", input: "n.ts", result: "Denied", isError: true },
            {
              type: "thinking",
              text: "    Check the cached count.\n\n```ts\nconst count = 2;\n```",
            },
          ],
        },
      ],
      total: 2,
      matches: [],
    };
    const thread = {
      id: "00000000-0000-4000-8000-000000000222",
      title: "Context fixture",
      config: ChatSettingsSchema.parse({}),
      backend: "codex-cli",
      runtimeId: session.session_id,
      host: null,
      cwd: session.cwd,
      sourceId: session.id,
      messages: [{ id: "context-message", role: "user", content: source, timestamp: Date.now() }],
      updatedAt: Date.now(),
    };
    let trackerRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("example.invalid/tracker")) trackerRequests++;
    });
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({ json: { sessions: [session] } }),
    );
    await page.route("**/api/sessions/live/context-fixture", (route) =>
      route.fulfill({ json: session }),
    );
    await page.route("**/api/sessions/live/context-fixture/transcript?**", (route) =>
      route.fulfill({
        json: {
          ...transcript,
          matches: new URL(route.request().url()).searchParams.has("q") ? [0] : [],
        },
      }),
    );
    await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
      route.fulfill({ json: thread }),
    );
    await page.goto("/chat?project=all&sessionView=context-fixture");
    const detail = page.getByTestId("session-view");
    const context = detail.locator('[data-testid="agent-context"][data-tag="recommended_plugins"]');
    await expect(context).toBeVisible();
    await expect(context.getByTestId("agent-context-content")).toBeHidden();
    await expect(detail).toContainText("Visible question before context.");
    await expect(detail).toContainText("Visible answer after context.");
    await context.locator("summary").press("Enter");
    await expect(context.getByTestId("agent-context-content")).toBeVisible();
    await expect(context).toContainText("<nested>Nested guidance</nested>");
    await expect(context.locator("img")).toHaveCount(0);
    await context.locator("summary").click();
    const thinking = detail.getByTestId("transcript-turn").last();
    await expect(thinking.getByTestId("tool-box").locator("summary")).toContainText("failed");
    await thinking.locator("summary").filter({ hasText: "thinking" }).click();
    await expect(thinking.locator("p")).toHaveText("Check the cached count.");
    await expect(thinking.locator("pre:visible")).toHaveText("const count = 2;");
    await thinking.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`session-thinking-${width}.png`) });
    const actions = detail.getByTestId("session-view-actions");
    await actions.click();
    const menu = page.getByTestId("session-view-menu");
    await expect(menu.getByTestId("copy-resume")).toBeVisible();
    await expect(menu.getByTestId("session-analytics")).toBeVisible();
    await expect(menu).not.toContainText("Created");
    await expect(menu).not.toContainText("tokens");
    await page.screenshot({
      path: testInfo.outputPath(`session-actions-${width}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await expect(actions).toBeFocused();
    await actions.press("Enter");
    await expect(menu.getByTestId("link-task")).toBeFocused();
    await page.keyboard.press("Escape");
    await actions.click();
    const analytics = page.waitForRequest("**/api/sessions/live/context-fixture/analytics");
    await menu.getByTestId("session-analytics").click();
    await analytics;
    await expect(page.getByTestId("chat-analytics-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    const searches: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/context-fixture/transcript?")) searches.push(request.url());
    });
    if (width === 1440) await toggleThemeInPlace(page);
    await detail.getByTestId("transcript-search-toggle").click();
    const search = detail.getByTestId("transcript-search");
    await expect(search).toBeFocused();
    await search.fill("missing text");
    await expect(detail.getByTestId("transcript-match-count")).toHaveText("no matches");
    await search.fill("co");
    await search.press("Enter");
    await expect(detail.getByTestId("transcript-match-count")).toHaveText("2 / 2");
    await page.screenshot({
      path: testInfo.outputPath(`session-search-${width}.png`),
      animations: "disabled",
    });
    await search.fill("Hidden plugin guidance");
    await expect(detail.getByTestId("transcript-match-count")).toHaveText("1 / 1");
    expect(searches).toEqual([]);
    await expect(context.getByTestId("agent-context-content")).toBeVisible();
    await search.press("Escape");
    await expect(detail.getByTestId("transcript-search-toggle")).toBeFocused();
    if (width === 1440) await toggleThemeInPlace(page);
    await page.goto("/chat?project=all&sessionLive=context-fixture");
    await expect(page.getByTestId("chat-input")).toBeVisible();
    await expect(detail).toHaveCount(0);
    const message = page.getByTestId("chat-message-content").filter({ visible: true });
    await expect(message.getByTestId("agent-context")).toHaveCount(2);
    const panel = message.locator('[data-tag="recommended_plugins"]');
    await expect(panel.getByTestId("agent-context-content")).toBeHidden();
    await expect(message).toContainText("Code example stays visible");
    await panel.locator("summary").click();
    await expect(panel.getByTestId("agent-context-content")).toBeVisible();
    await expect(panel.getByTestId("agent-context-content")).toContainText(
      "Hidden plugin guidance",
    );
    await panel.locator("summary").click();
    await expect(panel.getByTestId("agent-context-content")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath(`agent-context-${width}.png`) });
    expect(trackerRequests).toBe(0);
    expect(await page.evaluate(() => "contextXss" in window)).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}
