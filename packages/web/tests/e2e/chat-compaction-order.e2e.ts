import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { HOME, mockSessionHome } from "./_session-home-demo";

for (const width of [1440, 390]) {
  test(`activity stays after each compaction at ${width}px`, async ({ page }, testInfo) => {
    const now = Date.now();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript(() => localStorage.setItem("orc_theme", "dark"));
    await mockSessionHome(page, now);
    const content = "I’ll check how the cart total is rounded.";
    const thread: ChatThread = {
      id: HOME.chatA,
      title: "Check cart totals",
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      cwd: "/home/demo/acme-shop",
      host: null,
      runtimeId: "demo-runtime",
      sourceId: "demo-order",
      backend: "codex-cli",
      updatedAt: now,
      messages: [
        {
          id: "question",
          role: "user",
          content: "Check the cart total before checkout.",
          timestamp: now - 65000,
        },
        {
          id: "answer",
          role: "assistant",
          timestamp: now,
          content,
          turn: { startedAt: now - 60000, finishedAt: now, outcome: "completed" },
          activity: [
            {
              type: "tool",
              id: "a",
              name: "list_directory",
              input: JSON.stringify({ path: "src/cart" }),
              startedAt: now - 55000,
              contentOffset: 0,
              result: "total.ts",
            },
            {
              type: "tool",
              id: "b",
              name: "search",
              input: JSON.stringify({ query: "round", path: "src/cart" }),
              startedAt: now - 30000,
              contentOffset: content.length,
              result: "total.ts:12",
            },
            {
              type: "tool",
              id: "c",
              name: "read_file",
              input: JSON.stringify({ path: "src/cart/total.ts" }),
              startedAt: now - 5000,
              contentOffset: content.length,
              result: "return Math.round(total * 100) / 100;",
            },
          ],
        },
      ],
    };
    await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (route) =>
      route.fulfill({ json: thread }),
    );
    await page.route("**/api/sessions/live/demo-order/cache", (route) =>
      route.fulfill({
        json: {
          latest: null,
          totals: null,
          compactions: [40000, 20000].map((ago, i) => ({
            recorded_at: new Date(now - ago).toISOString(),
            pre_tokens: 166000 + i * 1000,
            post_tokens: 21000,
            trigger: "auto",
          })),
        },
      }),
    );
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    for (const state of ["initial", "reload"]) {
      if (state === "reload") await page.reload();
      const answer = page.getByTestId("chat-message-content").filter({ hasText: content });
      await expect(answer.getByTestId("chat-turn-divider-compaction")).toHaveCount(2);
      const order = await answer
        .locator('[data-testid="chat-turn-fold"],[data-testid="chat-turn-divider-compaction"]')
        .evaluateAll((nodes) => nodes.map((n) => n.dataset.testid));
      expect(order).toEqual([
        "chat-turn-fold",
        "chat-turn-divider-compaction",
        "chat-turn-fold",
        "chat-turn-divider-compaction",
        "chat-turn-fold",
      ]);
      const folds = answer.getByTestId("chat-turn-fold-summary");
      for (const i of [0, 1, 2]) await folds.nth(i).click();
      const tools = answer.getByTestId("chat-tool");
      await expect(tools).toHaveCount(3);
      for (const [i, kind] of ["read", "search", "read"].entries())
        await expect(tools.nth(i)).toHaveAttribute("data-kind", kind);
      await expect(tools.last()).toContainText("src/cart/total.ts");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      if (state === "reload") {
        if (width === 390) {
          await folds.nth(0).click();
          await folds.nth(1).click();
        }
        await expect(tools.last()).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath("timeline.png") });
      }
    }
  });
}
