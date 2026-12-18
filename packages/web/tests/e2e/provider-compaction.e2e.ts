import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { settingsSection } from "./_chat-ui";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

const providers = [
  { id: "claude", tokens: "256000" },
  { id: "codex", tokens: "128000" },
  { id: "opencode", tokens: "20000" },
] as const;

for (const width of [1440, 390]) {
  test.describe(`provider compaction at ${width}px`, () => {
    test.use({ hasTouch: width === 390 });
    test("saves, clears and reloads each native compaction setting", async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript((secret) => {
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      }, API_SECRET);
      await page.goto("/settings");
      await settingsSection(page, "agents");
      const field = page.getByTestId("provider-compaction-tokens");
      for (const { id, tokens } of providers) {
        await page.getByTestId(`provider-select-${id}`).click();
        const initial = await field.inputValue();
        await field.fill(tokens);
        await page.getByTestId("agent-settings-save").click();
        await expect(page.getByTestId("agent-settings-saved")).toBeVisible();
        await page.reload();
        await settingsSection(page, "agents");
        await page.getByTestId(`provider-select-${id}`).click();
        await expect(field).toHaveValue(tokens);
        await expect(field).toHaveAccessibleName(
          id === "opencode" ? "Compaction buffer (tokens)" : "Auto-compact after (tokens)",
        );
        await field.scrollIntoViewIfNeeded();
        const directory = process.env.ORC_SCREENSHOT_DIR;
        if (directory)
          await page.screenshot({
            path: join(directory, `compaction-${id}-${width}.png`),
            animations: "disabled",
          });
        if (id === "opencode") {
          const help = page.getByTestId("provider-compact-help");
          if (width === 390) await help.tap();
          else await help.focus();
          await expect(page.getByTestId("provider-compact-help-content")).toContainText(
            "keeps free",
          );
          await page.keyboard.press("Escape");
          if (width === 1440 && directory) {
            await toggleThemeInPlace(page);
            await page.screenshot({
              path: join(directory, "compaction-opencode-light.png"),
              animations: "disabled",
            });
          }
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await field.fill(initial);
        await page.getByTestId("agent-settings-save").click();
        await expect(page.getByTestId("agent-settings-saved")).toBeVisible();
      }
    });
  });
}
