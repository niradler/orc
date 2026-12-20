import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";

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
    await page.route("**/api/chat/threads{,?window=tail}", (route) =>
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
    await thinking.locator("summary").click();
    await expect(thinking.locator("p")).toHaveText("Check the cached count.");
    await expect(thinking.locator("pre")).toHaveText("const count = 2;");
    await thinking.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`session-thinking-${width}.png`) });
    const searches: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/context-fixture/transcript?")) searches.push(request.url());
    });
    await detail.getByTestId("transcript-search").fill("missing text");
    await expect(detail.getByTestId("transcript-match-count")).toHaveText("no matches");
    await detail.getByTestId("transcript-search").fill("Hidden plugin guidance");
    await expect(detail.getByTestId("transcript-match-count")).toHaveText("1 / 1");
    expect(searches).toEqual([]);
    await expect(context.getByTestId("agent-context-content")).toBeVisible();
    await detail.getByTestId("open-chat-resume").click();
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
