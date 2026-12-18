import { expect, type Page, test } from "@playwright/test";
import { apiDelete, apiPost, gotoView, tid } from "./_helpers";

async function holdAccessCheck(page: Page): Promise<void> {
  await page.route("**/api/settings", (route) =>
    route.request().method() === "GET" ? new Promise(() => {}) : route.fallback(),
  );
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`ORC loader while connecting with ${reducedMotion} motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await holdAccessCheck(page);
    await page.goto("/activity");
    const loader = page.getByTestId("orc-loader");
    await expect(loader).toBeVisible();
    await expect(loader).toHaveAttribute("role", "status");
    await expect(loader).toContainText("Connecting to ORC…");
    const mark = page.getByTestId("orc-loader-mark");
    await expect(mark).toBeVisible();
    expect(
      await mark.evaluate((node) =>
        [...node.querySelectorAll("path")].map((path) => getComputedStyle(path).animationName),
      ),
    ).toEqual(reducedMotion === "reduce" ? ["none", "none"] : ["orc-spin", "orc-spin"]);
    expect(await mark.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(
      "rgba(0, 0, 0, 0)",
    );
  });
}

test("job run and delete confirm show pending state until the API answers", async ({
  page,
  request,
}) => {
  const job = await apiPost<{ id: string }>(request, "/jobs", {
    name: tid("pw-pending-job"),
    command: "echo pending",
    trigger_type: "manual",
  });
  try {
    await page.route(`**/api/jobs/${job.id}/trigger`, () => new Promise(() => {}));
    await page.route(`**/api/jobs/${job.id}`, (route) =>
      route.request().method() === "DELETE" ? new Promise(() => {}) : route.fallback(),
    );
    await gotoView(page, "jobs");
    const row = page.locator(`[data-testid="job-row"][data-job-id="${job.id}"]`);
    const run = row.getByTestId("job-trigger");
    await run.click();
    await expect(run).toBeDisabled();
    await expect(run).toContainText("Starting…");
    await row.getByTestId("job-delete").click();
    await page.getByTestId("confirm-dialog-confirm").click();
    await expect(page.getByTestId("confirm-dialog-confirm")).toBeDisabled();
    await expect(page.getByTestId("confirm-dialog-confirm").locator("svg")).toBeVisible();
    await expect(page.getByTestId("confirm-dialog-cancel")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("confirm-dialog-confirm")).toBeVisible();
  } finally {
    await apiDelete(request, `/jobs/${job.id}`);
  }
});
