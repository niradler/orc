import { ChatThreadSchema } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { openChatHistory, searchSessions, showSessionSection } from "./_chat-ui";
import { mockDemo } from "./_session-demo";

async function workers(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockDemo(page, []);
  const project = { id: "shop", name: "Storefront", status: "active" };
  const updatedAt = Date.now() - 120_000;
  const parent = {
    id: "70000000-0000-4000-8000-000000000001",
    title: "Review checkout",
    agent: "codex",
    projectId: project.id,
    running: false,
    updatedAt,
  };
  const worker = {
    ...parent,
    id: "70000000-0000-4000-8000-000000000002",
    title: "Check delivery rates",
    agent: "pi",
    spawnedFrom: parent.id,
    runtimeId: "shipping",
  };
  const sibling = {
    ...parent,
    id: "70000000-0000-4000-8000-000000000003",
    title: "Audit discounts",
    spawnedFrom: parent.id,
  };
  const threads = [parent, worker, sibling];
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({ json: { projects: [project], total: 1 } }),
  );
  await page.route("**/api/chat/threads{,?window=tail}", (route) =>
    route.fulfill({ json: { threads } }),
  );
  await page.route(`**/api/chat/threads/${worker.id}{,?window=tail}`, (route) =>
    route.fulfill({
      json: ChatThreadSchema.parse({
        ...worker,
        cwd: "/demo/storefront",
        host: null,
        sourceId: null,
        config: { agent: "pi" },
        backend: "pi",
        messages: [
          { id: "q", role: "user", content: "Check standard shipping.", timestamp: updatedAt },
          {
            id: "a",
            role: "assistant",
            content: "The delivery rates match.",
            timestamp: updatedAt,
          },
        ],
      }),
    }),
  );
  await page.goto("/chat?project=all&sessionList=show");
  await openChatHistory(page);
}

for (const width of [1440, 390]) {
  test(`filters linked workers without losing their parent at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await workers(page);
    const list = page.getByTestId("chat-session-list");
    const toggle = page.getByTestId("chat-session-subagents-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const filters = page.getByTestId("chat-session-filters");
    const agent = page.getByTestId("chat-session-agent");
    await filters.click();
    await expect(agent.locator("option")).toHaveText(["All agents", "Codex", "Pi"]);
    await agent.selectOption("pi");
    await page.getByTestId("chat-session-sort").selectOption("agent");
    await page.keyboard.press("Escape");
    const group = list.getByTestId("chat-session-agent-group-pi");
    await expect(group).toContainText("Review checkout");
    await expect(group).toContainText("Check delivery rates");
    await expect(group).not.toContainText("Audit discounts");
    if (width === 390) {
      expect(await toggle.evaluate((button) => button.clientHeight)).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Space");
    await searchSessions(page, "discounts");
    await expect(page.getByTestId("chat-history-row")).toHaveCount(0);
    await searchSessions(page, "");
    await showSessionSection(page, "projects");
    const project = page.getByTestId("session-project-toggle");
    await expect(project).toHaveAttribute("aria-expanded", "true");
    const nested = page.getByTestId("chat-session-subagents");
    await expect(nested).toContainText("Check delivery rates");
    await filters.click();
    await agent.selectOption("");
    await page.keyboard.press("Escape");
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await filters.click();
    await agent.selectOption("pi");
    await page.keyboard.press("Escape");
    await searchSessions(page, "discounts");
    await expect(project).toHaveCount(0);
    await searchSessions(page, "delivery");
    await expect(nested).toContainText("Check delivery rates");
    await searchSessions(page, "");
    await nested.getByTestId("chat-resume-thread").click();
    await expect(page.getByText("The delivery rates match.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("The delivery rates match.", { exact: true })).toBeVisible();
    await openChatHistory(page, "projects");
    await expect(nested.getByTestId("chat-tab")).toHaveCount(1);
    await filters.click();
    await expect(agent).toHaveValue("pi");
    await agent.selectOption("");
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(nested).toContainText("Audit discounts");
    await expect(page.locator("[data-history-id]")).toHaveCount(3);
  });
}
