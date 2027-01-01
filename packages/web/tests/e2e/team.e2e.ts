import { expect, test } from "@playwright/test";
import { olderConnections, settingsSection } from "./_chat-ui";
import { apiPost, gotoView, toggleThemeInPlace } from "./_helpers";

test("Team settings grant only the selected agents and retain a separate Assistant", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: `Atlas-${crypto.randomUUID().slice(0, 5)}`,
  });
  await page.setViewportSize({ width: 1440, height: 920 });
  await gotoView(page, "settings");
  await olderConnections(page);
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
  await expect(by("grant")).toBeDisabled();
  const search = by("agent-search");
  await search.fill("pers");
  await expect(by("agent-team")).toHaveCount(0);
  await expect(by("agent-assistant")).toBeVisible();
  await search.press("Enter");
  await expect(by("agent-remove-assistant")).toBeVisible();
  await search.press("Escape");
  await expect(by("trusted")).not.toBeChecked();
  await by("trusted").check();
  await expect(by("project")).toHaveCount(0);
  await search.fill("Team Ass");
  await by("agent-team").click();
  await expect(by("agent-remove-team")).toBeVisible();
  await search.press("Escape");
  await expect(by("trusted")).toHaveCount(0);
  await by("project").selectOption(project.id);
  await expect(by("grant")).toHaveText("Save 2 grants");
  await by("grant").click();
  await expect(by("grants-toggle")).toContainText("2");
  await by("grants-help").hover();
  await expect(by("grants-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);
  await by("grants-toggle").focus();
  await page.keyboard.press("Tab");
  await expect(by("grants-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await by("project").focus();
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
    await by(width === 390 ? "auth" : "settings").evaluate((el) => {
      el.style.scrollMarginTop = "86px";
      el.scrollIntoView({ block: "start" });
      el.style.scrollMarginTop = "";
    });
    await page.screenshot({
      path: test.info().outputPath(`team-${name}.png`),
      animations: "disabled",
    });
  }
  await by("agent-remove-team").click();
  await expect(by("trusted")).not.toBeChecked();
  await search.fill("nonexistent");
  await search.press("Enter");
  await expect(by("agent-remove-team")).toHaveCount(0);
  await search.fill("team");
  await by("agent-team").click();
  await expect(by("agent-remove-team")).toBeVisible();
  await search.press("Escape");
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
