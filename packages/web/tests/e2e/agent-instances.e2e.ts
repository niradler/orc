import { readFile } from "node:fs/promises";
import type { AgentDefinition } from "@orcai/core/agent-instances";
import { expect, type Page, test } from "@playwright/test";
import { apiPost, gotoView, tid, toggleThemeInPlace } from "./_helpers";

function row(page: Page, id: string) {
  return page.locator(`[data-testid="instance-row"][data-instance-id="${id}"]`);
}
async function capture(page: Page, name: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ animations: "disabled", path: test.info().outputPath(`${name}.png`) });
}

test("@sanity persistent inventory opens separate conversations from the same profile on desktop and phone", async ({
  page,
  request,
}) => {
  const packageName = tid("engineering");
  const profile = `${packageName}/reviewer`;
  const plugin = tid("tools");
  const primary = "release-reviewer";
  const secondary = "design-reviewer";
  await apiPost(request, "/agent-packages", {
    name: packageName,
    format: "apm",
    content: `name: ${packageName}\nversion: 1.0.0\ndescription: Review specialist\n`,
    files: [
      {
        path: ".apm/agents/reviewer.agent.md",
        content:
          "---\nname: Reviewer\ndescription: Review changes before release.\n---\nCheck project changes.",
      },
    ],
  });
  await apiPost(request, "/agent-packages", {
    name: plugin,
    format: "agent-plugin",
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: plugin,
    }),
    files: [
      {
        path: "skills/example/SKILL.md",
        content: "---\nname: example\ndescription: Example workflow\n---\nUse evidence.",
      },
    ],
  });
  await gotoView(page, "skills");
  await page.goto("/packages/agents");
  await page.locator(`[data-testid="agent-row"][data-agent-id="${profile}"]`).click();
  await expect(page.getByTestId("agent-launch")).toBeVisible();
  await page.getByTestId("agent-persist").click();
  const dialog = page.getByTestId("instance-editor");
  await dialog.getByTestId("instance-id").fill("con");
  await expect(dialog.getByTestId("instance-save")).toBeDisabled();
  await dialog.getByTestId("instance-id").fill(primary);
  await dialog.getByTestId("instance-peer-assistant").check();
  await dialog.getByTestId("assistant-model").selectOption("__custom__");
  await dialog.getByTestId("assistant-model-custom").fill("test-local-model");
  await dialog.getByTestId("instance-id-help").focus();
  await expect(page.getByRole("tooltip")).toContainText("permanent ID");
  await dialog.getByTestId("instance-id").focus();
  await expect(dialog.getByRole("checkbox", { name: /morning brief|memory digest/i })).toHaveCount(
    0,
  );
  await capture(page, "instance-editor-desktop");
  await dialog.getByTestId("instance-save").click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(row(page, primary)).toContainText("test-local-model");
  await capture(page, "instances-desktop");
  await row(page, primary).getByTestId("instance-install").click();
  await expect(page.getByTestId("setup-host")).toBeDisabled();
  await expect(page.getByTestId("setup-cwd")).not.toBeEditable();
  await expect(page.getByTestId("setup-cwd")).toHaveValue(/release-reviewer$/);
  await expect(page.getByTestId("setup-launch")).toHaveCount(0);
  await expect(page.getByTestId("instance-install-confirm")).toBeDisabled();
  await page.getByTestId("instance-package").selectOption(packageName);
  await expect(page.getByTestId("setup-components")).toContainText(packageName);
  await page.getByTestId("instance-package").selectOption(plugin);
  await expect(page.getByTestId("setup-components")).toContainText(plugin);
  await expect(page.getByTestId("setup-backend").locator('option[value="claude"]')).toBeDisabled();
  await page.keyboard.press("Escape");
  const download = page.waitForEvent("download");
  await row(page, primary).getByTestId("instance-export").click();
  const bytes = await readFile(await (await download).path());
  const portable = JSON.parse(bytes.toString()) as AgentDefinition;
  expect(portable.allowedPeers).toEqual([]);
  expect(portable.settings.model).toBe("");
  expect(portable.profile).toBe(profile);
  await page
    .getByTestId("instance-import-file")
    .setInputFiles({ name: "reviewer.instance.json", mimeType: "application/json", buffer: bytes });
  await expect(dialog.getByTestId("instance-save")).toBeDisabled();
  await dialog.getByTestId("instance-id").fill(secondary);
  await expect(dialog.getByTestId("instance-peer-assistant")).not.toBeChecked();
  await dialog.getByTestId("instance-save").click();
  await expect(row(page, secondary)).toBeVisible();
  await row(page, primary).getByTestId("instance-open").click();
  const input = page.getByTestId("chat-input");
  await expect(input).toHaveAccessibleName(`Message ${primary}`);
  await input.fill("Reply with exactly: RELEASE-ONLY.");
  await page.getByTestId("chat-send-button").click();
  await expect(
    page.locator("[data-testid='chat-message'][data-role='assistant']").last(),
  ).toContainText("RELEASE-ONLY");
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await expect(page).toHaveURL((url) => url.searchParams.has("chatThread"));
  const thread = new URL(page.url()).searchParams.get("chatThread");
  await page.getByTestId("chat-side-panel-button").click();
  await expect(page.getByTestId("side-chat").getByTestId("chat-input")).toHaveAccessibleName(
    `Message ${primary}`,
  );
  await page.getByTestId("side-chat").getByTestId("chat-fullscreen-button").click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("agentInstance") === primary &&
      url.searchParams.get("assistant") === "1",
  );
  await page.reload();
  await expect(
    page.locator("[data-testid='chat-message'][data-role='assistant']").last(),
  ).toContainText("RELEASE-ONLY");
  expect(new URL(page.url()).searchParams.get("chatThread")).toBe(thread);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/packages/agents");
  await page.getByTestId("instances-toggle").click();
  await expect(row(page, secondary)).toBeVisible();
  await toggleThemeInPlace(page);
  await capture(page, "instances-phone");
  await row(page, secondary).getByTestId("instance-edit").click();
  await expect(dialog.getByText("Routine presets")).toHaveCount(0);
  await expect(dialog.getByRole("checkbox", { name: /morning brief|memory digest/i })).toHaveCount(
    0,
  );
  await dialog.getByTestId("assistant-model").selectOption("__custom__");
  await dialog.getByTestId("assistant-model-custom").fill("phone-model");
  await capture(page, "instance-editor-phone");
  await dialog.getByTestId("instance-save").click();
  await expect(row(page, secondary)).toContainText("phone-model");
  await row(page, secondary).getByTestId("instance-open").click();
  await expect(input).toHaveAccessibleName(`Message ${secondary}`);
  await expect(page).toHaveURL(
    (url) => url.searchParams.has("chatThread") && url.searchParams.get("chatThread") !== thread,
  );
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  await capture(page, "instance-chat-phone");
  await page.getByTestId("assistant-open-button").click();
  await expect(input).toHaveAccessibleName("Message Assistant");
  await expect(page).toHaveURL((url) => !url.searchParams.has("agentInstance"));
});
