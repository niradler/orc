import { expect, test } from "@playwright/test";
import { openChatSurface } from "./_chat-ui";
import { apiDelete, apiPost, gotoView, leavePhoneChatViaNav, selectProject, tid } from "./_helpers";

test("shared project URLs align the shell and page without replacing the saved preference", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string; name: string }>(request, "/projects", {
    name: tid("shared-workspace"),
  });
  await gotoView(page, "tasks");
  await page.goto(`/tasks?project=${project.id}&view=table&status=todo`);
  await expect(page.getByTestId("sidebar-project-select")).toHaveAttribute(
    "data-project-id",
    project.id,
  );
  await expect(page.getByRole("banner")).toContainText(project.name);
  expect(await page.evaluate(() => localStorage.getItem("orc_selected_project"))).toBe("all");
  await selectProject(page, "unassigned");
  await expect(page).toHaveURL(/project=unassigned/);
  expect(new URL(page.url()).searchParams.get("view")).toBe("table");
  await page.goBack();
  await expect(page.getByTestId("sidebar-project-select")).toHaveAttribute(
    "data-project-id",
    project.id,
  );
  await page.getByTestId("nav-knowledge").click();
  await expect(page).toHaveURL(new RegExp(`/knowledge/base\\?project=${project.id}`));
  await page.getByTestId("nav-memories").click();
  await expect(page).toHaveURL(new RegExp(`/knowledge/memories\\?project=${project.id}`));
  await page.getByTestId("section-knowledge").click();
  await expect(page).toHaveURL(new RegExp(`/knowledge/base\\?project=${project.id}`));
  await expect(page.getByTestId("view-title")).toHaveText("Knowledge bases");
  await page.reload();
  await expect(page.getByRole("banner")).toContainText(project.name);
});

test("Knowledge base document modes restore from shared URLs and browser history", async ({
  page,
  request,
}) => {
  const kb = await apiPost<{ id: string }>(request, "/kb/bases", {
    name: tid("pw-kb-shared"),
    project_id: null,
  });
  const doc = await apiPost<{ id: string }>(request, `/kb/bases/${kb.id}/documents`, {
    title: "Shareable document",
    content: "# Shareable document\n\nCommitted content.",
  });
  try {
    await gotoView(page, "knowledge");
    await page.goto(`/knowledge/base?kb=${kb.id}&document=${doc.id}&project=all&editorMode=read`);
    await expect(page.getByTestId("markdown-mode-read")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("markdown-mode-edit").click();
    expect(new URL(page.url()).searchParams.get("document")).toBe(doc.id);
    expect(new URL(page.url()).searchParams.get("editorMode")).toBe("edit");
    await page.goBack();
    await expect(page.getByTestId("markdown-mode-read")).toHaveAttribute("aria-pressed", "true");
    await page.goForward();
    await expect(page.getByTestId("markdown-mode-edit")).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await expect(page.getByTestId("markdown-mode-edit")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("markdown-mode-read").click();
    await expect(page.getByTestId("markdown-preview")).toContainText("Committed content.");
  } finally {
    await apiDelete(request, `/kb/bases/${kb.id}`);
  }
});

test("Chat is generic and its open view restores from the URL across breakpoints", async ({
  page,
}) => {
  await gotoView(page, "tasks");
  await expect(page.getByTestId("chat-open-button")).toHaveCount(0);
  await expect(page.getByTestId("assistant-open-button")).toBeVisible();
  await openChatSurface(page);
  expect(new URL(page.url()).searchParams.get("chat")).toBe("open");
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await page.getByTestId("nav-activity").click();
  await expect(page).toHaveURL(/\/activity\?/);
  expect(new URL(page.url()).searchParams.get("chat")).toBe("open");
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  // Below the side-panel breakpoint the side chat becomes the Chat page.
  await expect(page).toHaveURL(/\/chat\?/);
  await expect(page.getByTestId("session-home")).toBeVisible();
  // The phone chat page has no close button: navigation moves to another page. A plain
  // Back would land on the `chat=open` entry and redirect straight back into chat.
  await leavePhoneChatViaNav(page, "activity");
  await expect(page.getByTestId("session-home")).toHaveCount(0);
  await expect(page).toHaveURL(/\/activity\?/);
  expect(new URL(page.url()).searchParams.has("chat")).toBe(false);
  await page.goBack();
  await expect(page.getByTestId("session-home")).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByTestId("session-home")).toBeVisible();
});

test("workspace footer keeps connection details and utility shortcuts accessible", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoView(page, "activity");
  const sidebar = page.getByTestId("workspace-sidebar").filter({ visible: true });
  const status = sidebar.getByTestId("workspace-connection-status");
  const details = page.getByTestId("workspace-connection-status-content");
  await expect(status).toContainText("Connected");
  await status.focus();
  await page.keyboard.press("Enter");
  await expect(details).toContainText("Connected");
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(status).toBeFocused();
  for (const id of ["settings", "terminals"]) {
    await expect(sidebar.getByTestId(`nav-${id}`)).toBeVisible();
    await expect(sidebar.locator("nav").getByTestId(`nav-${id}`)).toHaveCount(0);
  }
  await sidebar.screenshot({ path: info.outputPath("footer.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("mobile-nav-open").click();
  await status.click();
  await expect(details).toContainText("Connected");
  await page.keyboard.press("Escape");
  await sidebar.getByTestId("nav-settings").click();
  await expect(page).toHaveURL(/\/settings/);
});

test("root link preserves shared state and mobile navigation returns focus", async ({ page }) => {
  await gotoView(page, "tasks");
  await page.goto("/?project=unassigned&chat=open#shared-view");
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await expect(page.getByTestId("view-title")).toHaveText("Activity");
  expect(new URL(page.url()).pathname).toBe("/activity");
  expect(new URL(page.url()).searchParams.get("project")).toBe("unassigned");
  expect(new URL(page.url()).hash).toBe("#shared-view");
  await expect(
    page.getByTestId("workspace-sidebar").locator("nav > button").first(),
  ).toHaveAttribute("data-testid", "nav-activity");
  await page.goto("/activity?project=unassigned");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("mobile-nav-open").click();
  await expect(page.getByTestId("mobile-nav-drawer")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mobile-nav-drawer")).not.toBeVisible();
  await expect(page.getByTestId("mobile-nav-open")).toBeFocused();
});
