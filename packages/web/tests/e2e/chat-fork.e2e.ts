import { expect, test } from "@playwright/test";
import { openChatSurface } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
});

// The browser suite runs with ORC_E2E_CHAT_MOCK, so a fork must fall back to the
// portable context replay and say so instead of spawning a provider process.
for (const width of [1440, 390]) {
  test(`forks a completed response with a visible context notice at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tasks");
    await openChatSurface(page);
    await page
      .getByTestId("chat-input")
      .fill("Respond after 1500ms. Reply with exactly: FORK-SOURCE.");
    await page.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("chat-message-content").last()).toContainText("FORK-SOURCE", {
      timeout: 15_000,
    });
    // Durations below a second are intentionally hidden, so the mock waits.
    await expect(page.getByTestId("chat-message-duration").last()).toBeVisible();

    const assistant = page.locator('[data-testid="chat-message"][data-role="assistant"]').last();
    const id = new URL(page.url()).searchParams.get("chatThread");
    const response = await request.get(`/api/chat/threads/${id}`, {
      headers: { Authorization: `Bearer ${API_SECRET}` },
    });
    expect(response.ok()).toBe(true);
    const { messages } = await response.json();
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      const row = page.locator(`[data-testid="chat-message"][data-message-id="${message.id}"]`);
      const time = row.getByTestId("chat-message-time");
      await expect(time).toHaveAttribute("datetime", new Date(message.timestamp).toISOString());
      const local = await page.evaluate(
        (timestamp) =>
          new Date(timestamp).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          }),
        message.timestamp as number,
      );
      await expect(time).toHaveText(local);
      await expect(time).toHaveAttribute(
        "title",
        await page.evaluate((timestamp) => new Date(timestamp).toLocaleString(), message.timestamp),
      );
      await expect(row.getByTestId("chat-message-selection-menu")).toHaveAccessibleName(
        "Message actions",
      );
    }
    await expect(assistant.getByTestId("chat-message-copy")).toHaveCount(0);
    await assistant.getByTestId("chat-message-selection-menu").click();
    const actions = page.getByTestId("chat-message-selection-actions");
    await expect(actions.getByTestId("chat-message-selection-save")).toBeVisible();
    await expect(actions.getByTestId("chat-message-copy")).toBeVisible();
    await actions.getByTestId("chat-message-fork").click();

    const notice = page.getByTestId("chat-fork-notice");
    await expect(notice).toContainText("Forked from");
    await expect(notice).toContainText("context replay");
    await expect(notice).toContainText("2 messages");
    await expect(notice).toContainText("text only");
    await expect(page.locator('[data-testid="chat-message"][data-role="assistant"]')).toHaveCount(
      1,
    );

    await notice.getByRole("button", { name: "Open source chat" }).click();
    await expect(page.getByTestId("chat-fork-notice")).toHaveCount(0);
    await expect(page.getByTestId("chat-message-content").last()).toContainText("FORK-SOURCE");

    // Revisit the same conversation a year later without changing its stored timestamps.
    const sent = new Date(messages[0].timestamp);
    const nextYear = new Date(sent);
    nextYear.setFullYear(sent.getFullYear() + 1);
    await page.clock.setFixedTime(nextYear);
    await page.reload();
    const original = page.locator(
      `[data-testid="chat-message"][data-message-id="${messages[0].id}"]`,
    );
    await expect(original.getByTestId("chat-message-time")).toContainText(
      String(sent.getFullYear()),
    );
  });
}
