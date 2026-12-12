import { expect, test } from "@playwright/test";
import { settingsSection } from "./_chat-ui";
import { apiPost, gotoView, toggleThemeInPlace } from "./_helpers";

test("Team settings grant only the selected agent and retain a separate Assistant", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: `Atlas-${crypto.randomUUID().slice(0, 5)}`,
  });
  await page.setViewportSize({ width: 1440, height: 920 });
  await gotoView(page, "settings");
  await settingsSection(page, "team");
  const by = (name: string) => page.getByTestId(`team-${name}`);
  await expect(by("settings")).toBeVisible();
  await by("membership-toggle").click();
  await by("enable").click();
  await expect(by("join")).toHaveCount(0);
  await by("membership-toggle").click();
  await by("assistant-toggle").click();
  await by("agent-save").click();
  await expect(by("agent-save")).toHaveText("Save settings");
  await by("assistant-toggle").click();
  await by("grants-toggle").click();
  const peer = crypto.randomUUID();
  await by("auth").selectOption("team");
  await by("incoming").fill(peer);
  await by("agent").selectOption("assistant");
  await expect(by("trusted")).not.toBeChecked();
  await by("trusted").check();
  await expect(by("project")).toHaveCount(0);
  await by("agent").selectOption("team");
  await expect(by("trusted")).toHaveCount(0);
  await by("project").selectOption(project.id);
  await by("grant").click();
  await expect(by("grants-toggle")).toContainText("1");
  await by("grants-help").hover();
  await expect(by("grants-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);
  await by("grants-toggle").focus();
  await page.keyboard.press("Tab");
  await expect(by("grants-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await by("incoming").focus();
  for (const [name, width, height] of [
    ["desktop", 1440, 920],
    ["light", 1440, 920],
    ["phone", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    if (name === "light") await toggleThemeInPlace(page);
    await expect(by("grants-toggle")).toBeVisible();
    await expect(by("grants-help-content")).toBeHidden();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await page.screenshot({
      path: test.info().outputPath(`team-${name}.png`),
      animations: "disabled",
    });
  }
  await by("grants-help").click();
  await expect(by("grants-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await settingsSection(page, "security");
  await by("credentials-toggle").click();
  await by("tokenName").fill("Maya");
  await by("peer").fill(peer);
  await by("purpose").selectOption("membership");
  await by("mint").click();
  await expect(by("credentials")).toContainText("Available once");
});
