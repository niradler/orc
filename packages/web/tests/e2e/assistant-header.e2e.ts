import { expect, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";

for (const width of [360, 768]) {
  test(`Assistant header keeps the title clear of New session at ${width}px`, async ({ page }) => {
    await page.addInitScript(
      (secret) =>
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
      API_SECRET,
    );
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/chat?project=all&assistant=1");
    const header = page.locator("header.chat-header").first();
    const title = header.locator("h2").first();
    const button = page.getByTestId("chat-clear-button").first();
    await expect(title).toBeVisible();
    await expect(button).toBeVisible();
    const a = await title.boundingBox();
    const b = await button.boundingBox();
    if (!a || !b) throw new Error("Missing header boxes");
    const gap = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
    expect(gap).toBeGreaterThanOrEqual(4);
  });
}
