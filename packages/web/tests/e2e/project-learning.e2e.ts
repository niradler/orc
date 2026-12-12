import type { BrainStatus } from "@orc/core/kb";
import { expect, type Page, test } from "@playwright/test";
import { apiPatch, apiPost, gotoView, tid } from "./_helpers";

async function capture(page: Page, name: string) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
}
for (const phone of [false, true]) {
  const device = phone ? "phone" : "desktop";
  test.describe(`Project learning on ${device}`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: phone,
      reducedMotion: "reduce",
    });
    test("@sanity enable project learning, pause and find the reviewed lesson in Knowledge", async ({
      page,
      request,
    }) => {
      const project = await apiPost<{ id: string }>(request, "/projects", {
        name: tid("release-research"),
      });
      const task = await apiPost<{ id: string }>(request, "/tasks", {
        title: "Rehearse the migration",
        body: "Lesson: Check schema compatibility before releasing the migration.",
        project_id: project.id,
        required_review: true,
      });
      await apiPatch(request, `/tasks/${task.id}`, { status: "review" });
      await apiPatch(request, `/tasks/${task.id}`, { status: "done" });
      await gotoView(page, "projects");
      await page.goto(`/projects/${project.id}?project=${project.id}`);
      const edit = page.getByTestId("edit-project-dialog");
      const toggle = edit.getByTestId("project-learning-toggle");
      await expect(toggle).toHaveText("Enable now");
      if (phone) await toggle.tap();
      else await toggle.click();
      await expect(toggle).toHaveText("Pause");
      await capture(page, `project-learning-${device}`);
      // Exercise the real scheduled job without depending on a background timer.
      const run = await apiPost<BrainStatus>(
        request,
        `/kb/learning/run?project_id=${project.id}`,
        {},
      );
      expect(run.items).toContainEqual(
        expect.objectContaining({ task_id: task.id, status: "published" }),
      );
      expect(run.kb_id).toBeTruthy();
      if (phone) await toggle.tap();
      else await toggle.click();
      await expect(toggle).toHaveText("Enable now");
      await page.reload();
      await expect(toggle).toHaveText("Enable now");
      await page.goto(`/knowledge/base?project=${project.id}&kb=${run.kb_id}`);
      if (phone) await page.getByTestId("kb-browser-open").tap();
      await page.getByTestId("kb-search-input").fill("compatibility");
      await page.getByTestId("kb-search-submit").click();
      const result = page.getByTestId("kb-search-result").first();
      await expect(result).toContainText("Rehearse the migration");
      await result.getByTestId("kb-search-passage").first().click();
      await expect(page.getByTestId("markdown-preview")).toContainText(
        "Check schema compatibility",
      );
      await capture(page, `project-learning-reader-${device}`);
      await page
        .getByTestId("markdown-preview")
        .getByRole("button", { name: "Source task" })
        .click();
      await expect(
        page.getByText(`/tasks/${task.id}?project=${project.id}`, { exact: true }),
      ).toBeVisible();
    });
  });
}
