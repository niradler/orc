import { expect, test } from "@playwright/test";
import { apiDelete, apiPost, gotoView, tid } from "./_helpers";

test("Knowledge has three canonical destinations and knowledge-base state is shareable", async ({
  page,
  request,
}) => {
  const kb = await apiPost<{ id: string; name: string }>(request, "/kb/bases", {
    name: tid("pw-kb-nav"),
    project_id: null,
  });
  const doc = await apiPost<{ id: string }>(request, `/kb/bases/${kb.id}/documents`, {
    title: "Navigation target",
    content: "# Navigation target\n\nkbnavigationneedle",
  });
  try {
    await gotoView(page, "memories");
    await expect(page.getByTestId("section-knowledge")).toHaveAttribute(
      "href",
      /\/knowledge\/base/,
    );
    await expect(page.getByTestId("nav-memories")).toHaveAttribute("href", /\/knowledge\/memories/);
    await expect(page.getByTestId("nav-scratchpads")).toHaveAttribute(
      "href",
      /\/knowledge\/scratchpads/,
    );
    // Choosing a workspace section gives the page the room: the app rail folds to icons.
    await page.getByTestId("nav-knowledge").click();
    await expect(
      page.getByTestId("workspace-sidebar").getByRole("button", { name: "Expand sidebar" }),
    ).toBeVisible();
    await page.getByTestId("section-knowledge").click();
    await expect(page.getByTestId("view-title")).toHaveText("Knowledge bases");
    await page.locator(`[data-testid="kb-row"][data-kb-name="${kb.name}"]`).click();
    await expect(page).toHaveURL(new RegExp(`kb=${kb.id}`));
    await page
      .locator('[data-testid="kb-document-row"][data-document-title="Navigation target"]')
      .click();
    await expect(page).toHaveURL(new RegExp(`document=${doc.id}`));
    await page.reload();
    await expect(page.getByTestId("kb-document-title")).toHaveText("Navigation target");
    await page.goBack();
    await expect(page.getByTestId("kb-overview-name")).toHaveText(kb.name);
    await page.goForward();
    await expect(page.getByTestId("kb-document-title")).toHaveText("Navigation target");
    await page.goto(`/knowledge/base?kb=${kb.id}&q=kbnavigationneedle`);
    await expect(page.getByTestId("kb-search-result").first()).toContainText("Navigation target");
    await page.getByTestId("nav-memories").click();
    expect(new URL(page.url()).pathname).toBe("/knowledge/memories");
    await expect(page.getByTestId("new-memory-button")).toBeVisible();
    await page.getByTestId("nav-scratchpads").click();
    expect(new URL(page.url()).pathname).toBe("/knowledge/scratchpads");
    await expect(page.getByTestId("new-scratchpad-button")).toBeVisible();
  } finally {
    await apiDelete(request, `/kb/bases/${kb.id}`);
  }
});

test("choosing a knowledge base shows its documents and marks the selection", async ({
  page,
  request,
}) => {
  const bases = await Promise.all(
    ["first", "second"].map(async (which) => {
      const kb = await apiPost<{ id: string; name: string }>(request, "/kb/bases", {
        name: tid(`pw-kb-tree-${which}`),
        project_id: null,
      });
      await apiPost(request, `/kb/bases/${kb.id}/documents`, {
        title: `Tree ${which}`,
        content: `# Tree ${which}`,
      });
      return kb;
    }),
  );
  const [first, second] = bases;
  const docRow = (title: string) =>
    page.locator(`[data-testid="kb-document-row"][data-document-title="${title}"]`);
  const kbRow = (name: string) => page.locator(`[data-testid="kb-row"][data-kb-name="${name}"]`);
  try {
    // A knowledge base opened by link lists its documents on the home pane without another click.
    await gotoView(page, "knowledge");
    await page.goto(`/knowledge/base?kb=${first.id}`);
    await expect(kbRow(first.name)).toHaveAttribute("aria-current", "page");
    await expect(docRow("Tree first")).toBeVisible();

    await kbRow(second.name).click();
    await expect(docRow("Tree second")).toBeVisible();
    await expect(docRow("Tree first")).toHaveCount(0);
    await expect(kbRow(first.name)).not.toHaveAttribute("aria-current", "page");
    await expect(kbRow(second.name)).toHaveAttribute("aria-current", "page");

    // Opening a document keeps its knowledge base selected in the rail.
    await docRow("Tree second").click();
    await expect(page.getByTestId("kb-document-title")).toHaveText("Tree second");
    await expect(kbRow(second.name)).toHaveAttribute("aria-current", "page");
  } finally {
    await Promise.all(bases.map((kb) => apiDelete(request, `/kb/bases/${kb.id}`)));
  }
});

test("search across all visible knowledge bases finds a document outside the selected base", async ({
  page,
  request,
}) => {
  const first = await apiPost<{ id: string }>(request, "/kb/bases", {
    name: tid("pw-kb-all-a"),
    project_id: null,
  });
  const second = await apiPost<{ id: string }>(request, "/kb/bases", {
    name: tid("pw-kb-all-b"),
    project_id: null,
  });
  await apiPost(request, `/kb/bases/${second.id}/documents`, {
    title: "Cross base target",
    content: "# Cross base target\n\nkbcrossbaseneedle",
  });
  try {
    await gotoView(page, "memories");
    await page.goto(`/knowledge/base?kb=${first.id}&q=kbcrossbaseneedle`);
    await page.getByTestId("kb-search-kb").click();
    await page.getByRole("option", { name: "All visible bases" }).click();
    await expect(page.getByTestId("kb-search-kb")).toContainText("All visible bases");
    await expect(page.getByTestId("kb-search-result").first()).toContainText("Cross base target");
    await page.reload();
    await expect(page.getByTestId("kb-search-kb")).toContainText("All visible bases");
    await expect(page.getByTestId("kb-search-result").first()).toContainText("Cross base target");
  } finally {
    await apiDelete(request, `/kb/bases/${first.id}`);
    await apiDelete(request, `/kb/bases/${second.id}`);
  }
});

test("clicking view help after hovering it keeps the help open", async ({ page }) => {
  await gotoView(page, "scratchpads");
  const help = page.getByTestId("view-help");
  await help.hover();
  await expect(page.getByTestId("view-help-content")).toBeVisible();
  await help.click();
  await expect(page.getByTestId("view-help-content")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("view-help-content")).toHaveCount(0);
});
