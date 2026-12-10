import { expect, test } from "@playwright/test";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

test("@sanity Assistant keeps a conversation through panel close, expansion and reload", async ({
  page,
}) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  await page.goto("/activity?project=all");
  const open = page.getByTestId("assistant-open-button");
  await open.click();
  const side = page.getByTestId("side-chat");
  const input = side.getByRole("textbox", { name: "Message Assistant" });
  await expect(input).toBeVisible();
  await input.fill("Reply with exactly: ASSISTANT-RESUME. Respond after 1500ms.");
  await side.getByTestId("chat-send-button").click();
  await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
  await side.getByTestId("chat-close-button").click();
  await expect(side).toBeHidden();
  await open.click();
  const marker = "ASSISTANT-RESUME";
  const answer = page.locator("[data-testid='chat-message'][data-role='assistant']").last();
  await expect(answer).toContainText(marker);
  await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await page.screenshot({
    path: test.info().outputPath("assistant-panel-desktop.png"),
    animations: "disabled",
  });
  await expect(page).toHaveURL((url) => url.searchParams.has("chatThread"));
  const threadId = new URL(page.url()).searchParams.get("chatThread");
  await side.getByTestId("chat-fullscreen-button").click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/chat" &&
      url.searchParams.get("assistant") === "1" &&
      url.searchParams.get("chatThread") === threadId,
  );
  await expect(answer).toContainText(marker);
  await page.reload();
  await expect(answer).toContainText(marker);
  expect(new URL(page.url()).searchParams.get("chatThread")).toBe(threadId);
  await page.screenshot({ path: test.info().outputPath("assistant-full-desktop-dark.png") });
  await toggleThemeInPlace(page);
  await page.screenshot({
    path: test.info().outputPath("assistant-full-desktop-light.png"),
    animations: "disabled",
  });
  await page.getByTestId("assistant-new-thread").click();
  await expect(page.getByRole("textbox", { name: "Message Assistant" })).toBeVisible();
  await expect(answer).toHaveCount(0);
  await expect(page).toHaveURL(
    (url) => url.searchParams.has("chatThread") && url.searchParams.get("chatThread") !== threadId,
  );
  const freshId = new URL(page.url()).searchParams.get("chatThread");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await open.click();
  await expect(page).toHaveURL((url) => url.searchParams.get("chatThread") === freshId);
  await expect(side.getByRole("textbox", { name: "Message Assistant" })).toBeVisible();
  await expect(answer).toHaveCount(0);
  await page.goto(`/chat?project=all&assistant=1&chatThread=${threadId}`);
  await expect(answer).toContainText(marker);
});

test("Assistant opens on a phone and can edit its independent settings", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  await page.goto("/settings?settingsSection=assistant");
  const prompt = page.getByLabel("System prompt", { exact: true });
  await expect(prompt).toBeVisible();
  await prompt.fill("Keep replies concise.");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("status", { name: "" }).filter({ hasText: "Saved" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("assistant-settings-phone.png") });
  await page.getByTestId("assistant-open-button").click();
  await expect(page.getByRole("textbox", { name: "Message Assistant" })).toBeVisible();
  await expect(page).toHaveURL(/\/chat\?.*assistant=1/);
  await expect(page.getByTestId("side-chat")).toBeHidden();
  await page
    .getByRole("textbox", { name: "Message Assistant" })
    .fill("Reply with exactly: MIGRATION-CHECK-READY.");
  await page.getByTestId("chat-send-button").click();
  await expect(
    page.locator("[data-testid='chat-message'][data-role='assistant']").last(),
  ).toContainText("MIGRATION-CHECK-READY");
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await page.screenshot({
    path: test.info().outputPath("assistant-full-phone.png"),
    animations: "disabled",
  });
});
