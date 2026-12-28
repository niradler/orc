import { expect, type Page, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
});

async function checkHeader(page: Page) {
  const header = page.getByTestId("chat-header");
  const title = header.getByTestId("chat-options-button");
  const button = page.getByTestId("chat-clear-button");
  await expect(title).toBeVisible();
  await expect(button).toBeVisible();
  const a = await title.boundingBox();
  const b = await button.boundingBox();
  if (!a || !b) throw new Error("Missing header boxes");
  const gap = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
  expect(gap).toBeGreaterThanOrEqual(4);
  expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
}

test("Assistant keeps the title and actions usable across phone, tablet and desktop", async ({
  page,
}) => {
  await page.goto("/chat?project=all&assistant=1");
  const title = page.getByTestId("chat-options-button");
  const back = page.getByTestId("assistant-back-to-chat");
  for (const width of [320, 360, 390, 767, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: width === 767 ? 320 : 844 });
    if (width < 768) await expect(page.getByTestId("chat-sessions-button")).toBeVisible();
    else await expect(back).toBeVisible();
    await checkHeader(page);
    if (width < 768) {
      await expect(back).toBeHidden();
      const label = title.getByText("Assistant", { exact: true });
      await expect(label).toBeVisible();
      expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const id of [
        "chat-options-button",
        "chat-sessions-button",
        "chat-clear-button",
        "session-drawer-toggle",
        "session-inspector-toggle",
      ]) {
        const box = await page.getByTestId(id).boundingBox();
        expect(Math.min(box?.width ?? 0, box?.height ?? 0), id).toBeGreaterThanOrEqual(44);
      }
      await title.click();
      await expect(back).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(title).toBeFocused();
    }
  }
});

test("Assistant uses the title menu even in the smallest side panel", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("orc_chat_panel_width", "288"));
  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  const side = page.getByTestId("side-chat");
  const title = side.getByTestId("chat-options-button");
  await expect(title).toContainText("Assistant");
  await checkHeader(page);
  await title.click();
  await expect(page.getByTestId("chat-analytics-button")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(title).toBeFocused();
  await side.getByTestId("chat-panel-resize").press("ArrowLeft");
  await checkHeader(page);
});
