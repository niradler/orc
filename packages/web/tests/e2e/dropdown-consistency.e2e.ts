import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Locator, test } from "@playwright/test";
import { chooseChatAgent, openChatModel, showPickerTab } from "./_chat-ui";
import { revealFormField } from "./_form-ui";
import { API_SECRET, apiPatch, apiPost, gotoView, tid } from "./_helpers";

async function nativeChevron(control: Locator) {
  const style = await control.evaluate((element) => {
    const css = getComputedStyle(element);
    return {
      appearance: css.appearance,
      image: decodeURIComponent(css.backgroundImage),
      size: css.backgroundSize,
      position: css.backgroundPosition,
      padding: css.paddingInlineEnd,
    };
  });
  expect(style.appearance).toBe("none");
  expect(style.image).toContain("stroke-width='1.5'");
  expect(style.image).toContain("m6 9 6 6 6-6");
  expect(style.size).toBe("14px 14px");
  expect(style.position).toContain("12px");
  expect(style.padding).toBe("36px");
  return style.image;
}

test("agent dropdown is readable on a phone and the chosen agent survives reload", async ({
  page,
  request,
}, testInfo) => {
  const width = 390;
  await apiPatch(request, "/settings", { theme: "dark", chat: ChatSettingsSchema.parse({}) });
  await page.setViewportSize({ width, height: 900 });
  await gotoView(page, "tasks");
  await page.goto("/tasks?chat=full");
  const picker = page.getByTestId("chat-agent-model-button");
  await expect(picker).toHaveAccessibleName(/^Agent and model: Codex,/);
  await picker.click();
  await showPickerTab(page, "agent");
  await expect(page.getByTestId("chat-agent-select")).toBeVisible();
  const list = page.getByTestId("chat-agent-model-picker");
  await expect(list).toBeVisible();
  await expect(page.getByRole("heading", { name: "Choose agent" })).toHaveCount(0);
  await expect(page.getByTestId("chat-agent-option-cursor")).toBeVisible();
  expect(
    (await page.getByTestId("chat-agent-option-cursor").boundingBox())?.height,
  ).toBeGreaterThanOrEqual(44);
  const colours = await list.evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, text: style.color };
  });
  expect(colours).toEqual({ background: "rgb(28, 28, 28)", text: "rgb(229, 229, 229)" });
  const bounds = await list.boundingBox();
  expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width).toBe(true);
  await page.screenshot({ path: testInfo.outputPath(`agents-${width}.png`) });
  await page.keyboard.press("Escape");
  await chooseChatAgent(page, "cursor");
  await expect(picker).toHaveAccessibleName(/^Agent and model: Cursor,/);
  await openChatModel(page);
  expect(
    await page.getByTestId("chat-agent-model-picker").evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      text: getComputedStyle(element).color,
    })),
  ).toEqual(colours);
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.getByTestId("chat-agent-model-button")).toHaveAccessibleName(
    /^Agent and model: Cursor,/,
  );
});

test("native dropdown chevrons align without hiding labels or changing keyboard selection", async ({
  page,
  request,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { theme: "dark" },
  });
  await page.addInitScript(() => localStorage.setItem("orc_theme", "dark"));
  const longName = `${tid("long-project")}-${"selected-project-label-".repeat(6)}`.slice(0, 100);
  await apiPost(request, "/projects", { name: longName });
  await gotoView(page, "jobs");
  await page.getByTestId("new-job-button").click();
  const action = page.getByTestId("job-action-type");
  const trigger = page.getByTestId("job-trigger-type");
  await revealFormField(page, action);
  const nativeImage = await nativeChevron(action);
  await action.focus();
  await action.press("c");
  await action.press("Enter");
  await expect(action).toHaveValue("task");
  await action.selectOption("command");
  await expect(action).toHaveValue("command");
  await revealFormField(page, trigger);
  await trigger.focus();
  await trigger.press("s");
  await trigger.press("Enter");
  await expect(trigger).toHaveValue("cron");
  expect(await nativeChevron(trigger)).toBe(nativeImage);

  const projectChoice = page.getByTestId("job-project-select");
  await revealFormField(page, projectChoice);
  await projectChoice.selectOption({ label: longName });
  await expect(projectChoice.locator("option:checked")).toHaveText(longName);
  expect(await nativeChevron(projectChoice)).toBe(nativeImage);
  expect(
    await projectChoice.evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  await revealFormField(page, action);
  await action.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("job-dropdowns.png"),
    animations: "disabled",
  });
  await revealFormField(page, projectChoice);
  await projectChoice.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("long-project.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await page.getByTestId("discard-form-changes").click();

  await page.route("**/api/ssh", (route) =>
    route.fulfill({ json: { host: null, hosts: [longName], supported: true } }),
  );
  await page.route("**/api/terminals?**", (route) =>
    route.fulfill({
      json: { terminals: [], ready: true, reason: null, launchers: ["shell"], host: null },
    }),
  );
  await page.goto("/terminals");
  await page.getByTestId("terminal-new").click();
  const host = page.getByTestId("terminal-host-select");
  await nativeChevron(host);
  await host.focus();
  await page.keyboard.type("long");
  await host.press("Enter");
  await expect(host).toHaveValue(longName);
  await expect(host.locator("..").locator("svg")).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("terminal-dropdown.png"),
    animations: "disabled",
  });

  const listboxes = await page.evaluate(() => {
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;visibility:hidden;pointer-events:none";
    const multiple = document.createElement("select");
    multiple.multiple = true;
    const sized = document.createElement("select");
    sized.size = 4;
    const single = document.createElement("select");
    single.size = 1;
    container.append(multiple, sized, single);
    document.body.append(container);
    const images = [multiple, sized, single].map(
      (select) => getComputedStyle(select).backgroundImage,
    );
    container.remove();
    return images;
  });
  expect(listboxes[0]).toBe("none");
  expect(listboxes[1]).toBe("none");
  expect(listboxes[2]).toContain("data:image/svg+xml");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
