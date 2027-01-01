import { expect, type Page, test } from "@playwright/test";
import { openChatAgentModel, openChatHistory, openChatSurface, showPickerTab } from "./_chat-ui";
import { API_SECRET, apiPatch, tid } from "./_helpers";

async function signIn(page: Page): Promise<void> {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
}

async function startChat(page: Page, prompt: string): Promise<string> {
  await page.goto("/");
  await openChatSurface(page);
  const panel = page.getByTestId("chat-panel");
  await page.getByTestId("chat-input").fill(prompt);
  await page.getByTestId("chat-input").press("Enter");
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "false", { timeout: 45_000 });
  return new URL(page.url()).searchParams.get("chatThread") ?? "";
}

test.use({ viewport: { width: 1440, height: 900 } });

test("a chat created in one tab appears in another tab's session list", async ({ context }) => {
  const watcher = await context.newPage();
  await signIn(watcher);
  await watcher.goto("/chat?project=all&sessionList=show");
  await openChatHistory(watcher, "recents");
  const marker = tid("listed");
  const rows = watcher
    .getByTestId("chat-session-list")
    .getByTestId("chat-history-row")
    .filter({ hasText: marker });
  const sender = await context.newPage();
  await signIn(sender);
  await startChat(sender, `Reply with exactly: ${marker}`);
  const pill = watcher.getByTestId("stable-order-pill");
  await expect(async () => {
    if (await pill.isVisible()) await pill.click();
    await expect(rows).toHaveCount(1);
  }).toPass();
  const assistant = sender.locator('[data-testid="chat-message"][data-role="assistant"]').last();
  await assistant.getByTestId("chat-message-selection-menu").click();
  await sender.getByTestId("chat-message-fork").click();
  await expect(sender.getByTestId("chat-fork-notice")).toBeVisible();
  const forked = rows.filter({ hasText: "(fork)" });
  await expect(forked.or(pill)).toBeVisible();
  if (await pill.isVisible()) await pill.click();
  await expect(forked).toHaveCount(1);
});

test("renaming the open chat updates its header", async ({ page, request }) => {
  await signIn(page);
  const id = await startChat(page, `Reply with exactly: ${tid("rename")}`);
  const renamed = tid("Renamed chat");
  await apiPatch(request, `/sessions/live/${id}`, { display_title: renamed });
  await expect(page.getByTestId("chat-panel").getByRole("heading", { level: 2 })).toHaveText(
    renamed,
  );
});

test("searching models with one named default leaves only the match", async ({ page }) => {
  await signIn(page);
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({
      json: {
        models: ["default", "opus", "fable", "sonnet", "haiku", "opus-plan", "sonnet-long"].map(
          (id) => ({ id, label: id }),
        ),
        warning: null,
      },
    }),
  );
  await page.goto("/");
  await openChatSurface(page);
  await openChatAgentModel(page);
  await showPickerTab(page, "model");
  await page.getByTestId("chat-model-search").fill("haiku");
  const rows = page
    .getByTestId("chat-model-select")
    .locator('[data-testid^="chat-model-option-"]:not([data-testid$="-custom"])');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("data-testid", "chat-model-option-haiku");
});

test("a chat that failed stays Failed after a reload and keeps its title", async ({ page }) => {
  await signIn(page);
  const marker = tid("failed");
  const id = await startChat(page, `Reply with exactly: ${marker}`);
  await page.route(/\/api\/chat\/threads(\?|$)/, async (route) => {
    const response = await route.fetch();
    const body: { threads: { id: string }[] } = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        threads: body.threads.map((thread) =>
          thread.id === id ? { ...thread, outcome: "failed" } : thread,
        ),
      },
    });
  });
  await page.goto("/chat?project=all&sessionList=show");
  await openChatHistory(page, "recents");
  const row = page.locator("[data-history-id]").filter({ hasText: marker });
  await expect(row).toHaveAttribute("data-state", "failed");
  await page.reload();
  await openChatHistory(page, "recents");
  await expect(row).toHaveAttribute("data-state", "failed");
  await expect(row).toHaveCount(1);
});
