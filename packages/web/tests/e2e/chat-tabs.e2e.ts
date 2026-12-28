import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { chooseChatAgent, openChatActions, openChatSettings, showSessionSection } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
const defaults = ChatSettingsSchema.parse({});
const login = (secret: string) =>
  localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);

test.beforeEach(async ({ page, request }) => {
  await request.patch("/api/settings", { headers, data: { chat: defaults } });
  await page.addInitScript(login, API_SECRET);
});
test.afterEach(async ({ request }) => {
  await request.patch("/api/settings", { headers, data: { chat: defaults } });
});

test("a run keeps going in its own tab while another conversation runs, and the link opens it", async ({
  page,
  browser,
  baseURL,
}) => {
  const background = `BG-${Date.now()}`;
  const foreground = `FG-${Date.now()}`;
  await page.goto("/tasks?chat=full");
  const panel = page.getByTestId("chat-panel");
  await showSessionSection(page, "recents");
  await panel
    .getByTestId("chat-input")
    .fill(`${background}. Respond after 2500ms. Reply with exactly: ${background}.`);
  await panel.getByTestId("chat-send-button").click();
  const tabs = panel.getByTestId("chat-session-list").getByTestId("chat-tab");
  const backgroundTab = tabs.filter({ hasText: background });
  await expect(backgroundTab).toHaveAttribute("data-state", "working");

  await panel.getByTestId("chat-clear-button").click();
  await expect(tabs).toHaveCount(1);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await panel.getByTestId("chat-input").fill(`Reply with exactly: ${foreground}.`);
  await expect(tabs).toHaveCount(2);
  await panel.getByTestId("chat-send-button").click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText(foreground);
  await expect(panel.getByTestId("chat-messages")).not.toContainText(background);

  // The first run finished unseen, so its tab asks for attention instead of being dropped.
  await expect(backgroundTab).toHaveAttribute("data-state", "done", { timeout: 10000 });
  await backgroundTab.getByTestId("chat-session-select").click();
  await expect(backgroundTab).toHaveAttribute("data-active", "true");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText(background);
  await expect(backgroundTab).toHaveAttribute("data-state", "idle");

  await expect(page).toHaveURL(/[?&]chatThread=[0-9a-f-]{36}/);
  const shared = page.url();
  const other = await browser.newContext({ baseURL });
  try {
    const visitor = await other.newPage();
    await visitor.addInitScript(login, API_SECRET);
    await visitor.goto(shared);
    await expect(
      visitor.getByTestId("chat-panel").getByTestId("chat-message-content").last(),
    ).toContainText(background);
  } finally {
    await other.close();
  }
});

test("chat preferences picked in the browser survive a reload", async ({ page }) => {
  await page.goto("/tasks?chat=full");
  await chooseChatAgent(page, "claude");
  await openChatSettings(page, "customize");
  await page.getByTestId("chat-permission-mode").selectOption("bypassPermissions");
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(
    page.getByTestId("chat-panel").getByTestId("chat-agent-model-button"),
  ).toHaveAccessibleName(/Claude Code/);
  await openChatSettings(page, "customize");
  await expect(page.getByTestId("chat-permission-mode")).toHaveValue("bypassPermissions");
});

test("refresh and page reload follow a real server-owned turn without starting it twice", async ({
  page,
}) => {
  let posts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/chat/stream")) posts++;
  });
  await page.goto("/tasks?chat=full");
  const panel = page.getByTestId("chat-panel");
  const reply = `REFRESH-${Date.now()}`;
  await panel.getByTestId("chat-input").fill(`Respond after 3500ms. Reply with exactly: ${reply}.`);
  await panel.getByTestId("chat-send-button").click();
  await expect(page).toHaveURL(/[?&]chatThread=[0-9a-f-]{36}/);
  await openChatActions(page);
  await page.getByTestId("chat-refresh-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "true");
  await page.reload();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText(reply);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(2);
  expect(posts).toBe(1);
});

test("stopping a reply before its run is named and closing the tab still stops the run", async ({
  page,
}) => {
  await page.goto("/tasks?chat=full");
  const panel = page.getByTestId("chat-panel");
  await showSessionSection(page, "recents");
  const first = `FIRST-${Date.now()}`;
  await panel.getByTestId("chat-input").fill(`Reply with exactly: ${first}.`);
  await panel.getByTestId("chat-send-button").click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText(first);

  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/chat/stream", async (route) => {
    await held;
    await route.continue();
  });
  await panel.getByTestId("chat-clear-button").click();
  const tabs = panel.getByTestId("chat-session-list").getByTestId("chat-tab");
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute("data-active", "false");
  await expect(page).not.toHaveURL(/chatThread=/);
  await panel.getByTestId("chat-input").fill("Respond after 5000ms. Reply with exactly: LATE.");
  await expect(tabs).toHaveCount(2);
  await panel.getByTestId("chat-send-button").click();
  await panel.getByTestId("chat-cancel-button").click();
  await tabs
    .filter({ has: page.locator('[data-testid="chat-session-select"][aria-current="true"]') })
    .getByTestId("chat-session-actions")
    .click();
  await page.getByTestId("chat-tab-close").click();
  await expect(tabs).toHaveCount(1);
  const cancelled = page.waitForRequest(
    (request) =>
      request.method() === "POST" && /\/api\/chat\/runs\/[^/]+\/cancel$/.test(request.url()),
  );
  release();
  await cancelled;
});

test("a reopened tab shows a reply that finished between loading it and attaching", async ({
  page,
}) => {
  const reply = `DONE-${Date.now()}`;
  await page.goto("/tasks?chat=full");
  const panel = page.getByTestId("chat-panel");
  await panel.getByTestId("chat-input").fill(`Reply with exactly: ${reply}.`);
  await panel.getByTestId("chat-send-button").click();
  const assistant = page.locator('[data-testid="chat-message"][data-role="assistant"]').last();
  await expect(assistant).toContainText(reply);
  await expect(page).toHaveURL(/[?&]chatThread=[0-9a-f-]{36}/);

  // The first load sees the question still unanswered; by the time the tab attaches, the turn
  // has finished.
  await page.route(
    /\/api\/chat\/threads\/[0-9a-f-]{36}$/,
    async (route) => {
      const response = await route.fetch();
      const thread = await response.json();
      expect(thread.messages.at(-1).role).toBe("assistant");
      thread.messages = thread.messages.slice(0, -1);
      await route.fulfill({ response, json: thread });
    },
    { times: 1 },
  );
  await page.reload();
  await expect(assistant).toContainText(reply);
});
