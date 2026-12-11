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
  test.describe(`Brain on ${device}`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: phone,
      reducedMotion: "reduce",
    });
    test("@sanity enable, pause, recall and link a reviewed lesson on a second task", async ({
      page,
      request,
    }) => {
      const project = await apiPost<{ id: string }>(request, "/projects", {
        name: tid("release-research"),
      });
      const create = (title: string, body: string) =>
        apiPost<{ id: string }>(request, "/tasks", {
          title,
          body,
          project_id: project.id,
          required_review: true,
        });
      const first = await create(
        "Rehearse the migration",
        "Lesson: Check schema compatibility before releasing the migration.",
      );
      const second = await create("Plan the next release", "Review the rollout checklist.");
      await apiPatch(request, `/tasks/${first.id}`, { status: "review" });
      await apiPatch(request, `/tasks/${first.id}`, { status: "done" });
      await gotoView(page, "projects");
      await page.goto(`/projects/${project.id}?project=${project.id}`);
      await page.getByTestId("project-brain").click();
      const modal = page.getByTestId("project-brain-dialog");
      await expect(modal.getByTestId("brain-mode")).toHaveText("Automatic learning off");
      await modal.getByTestId("brain-toggle").click();
      await expect(modal.getByTestId("brain-mode")).toHaveText("Automatic learning on");
      await modal.getByTestId("brain-run").click();
      await expect(modal.getByTestId("brain-results")).toContainText("Rehearse the migration");
      await expect(modal.getByTestId("brain-results")).toContainText(/published/i);
      await capture(page, `brain-settings-${device}`);
      await modal.getByTestId("brain-toggle").click();
      await expect(modal.getByTestId("brain-mode")).toHaveText("Automatic learning off");
      await page.reload();
      await page.getByTestId("project-brain").click();
      await expect(modal.getByTestId("brain-mode")).toHaveText("Automatic learning off");
      await page.goto(`/tasks/${second.id}?project=${project.id}`);
      await page.getByTestId("brain-ask").click();
      const query = page.getByTestId("brain-query");
      await query.fill("unrelatedquasarxyz");
      await page.getByTestId("brain-search").click();
      await expect(page.getByTestId("brain-insufficient")).toBeVisible();
      await query.fill("schema compatibility");
      await query.press("Enter");
      const answer = page.getByTestId("brain-answer").first();
      await expect(answer).toContainText("schema compatibility");
      await expect(answer.getByRole("link", { name: "Source task" })).toHaveAttribute(
        "href",
        `/tasks/${first.id}?project=${project.id}`,
      );
      await answer.scrollIntoViewIfNeeded();
      await capture(page, `brain-recall-${device}`);
      await answer.getByTestId("brain-link").click();
      await expect(answer.getByTestId("brain-link")).toHaveText("Added");
      await page.reload();
      const view = page.getByRole("button", { name: "View cited lesson" });
      await view.click();
      await expect(page.getByText(/Check schema compatibility before releasing/)).toBeVisible();
      await expect(page.getByRole("link", { name: "Source task · Revision 1" })).toBeVisible();
      await apiPatch(request, `/tasks/${first.id}`, { body: "Changed after review." });
      await page.reload();
      await view.click();
      await expect(page.getByText("This lesson is unavailable or out of date.")).toBeVisible();
    });
  });
}
