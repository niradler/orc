import { expect, test } from "@playwright/test";
import { apiDelete, apiGet, apiPost, gotoView, tid } from "./_helpers";

for (const width of [1440, 390]) {
  test(`@sanity clone a flow template and continue in chat at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const project = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("library"),
      scope: process.cwd(),
    });
    const get = (id: string) => page.getByTestId(id);
    try {
      await gotoView(page, "skills");
      await page.goto(`/flows?project=${project.id}`);
      await get("flow-tab-templates").click();
      await get("flow-row-dreaming").click();
      await get("flow-example").click();
      await get("flow-copy-name").fill("memory-review");
      await get("flow-clone").click();
      await expect(get("flow-preview")).toBeVisible();
      await get("flow-save").click();
      await expect(get("library-saved")).toContainText("memory-review");
      const runs = await apiGet<{ runs: unknown[] }>(
        request,
        `/factory/runs?project_id=${project.id}`,
      );
      expect(runs.runs).toHaveLength(0);
      await get("flow-export-options").click();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        get("flow-export").click(),
      ]);
      await page.keyboard.press("Escape");
      await get("flow-file").setInputFiles(await download.path());
      await expect(get("flow-copy-name")).toHaveValue("memory-review-2");
      await page.keyboard.press("Escape");
      await get("flow-row-memory-review").click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await get("flow-evidence").fill("Supplier report from Tuesday");
      await get("flow-edit").click();
      await expect(get("chat-input").first()).toHaveValue(/edit saved flow/);
      await expect(get("chat-input").first()).not.toHaveValue(/Supplier report/);
      await get("chat-input").first().fill("Unrelated message");
      await page.goBack();
      await get("flow-row-memory-review").click();
      await expect(get("flow-evidence")).toHaveValue("Supplier report from Tuesday");
      await page.keyboard.press("Escape");
      await get("flow-tab-templates").click();
      await get("flow-row-dreaming").click();
      await get("flow-copy-name").fill("custom-review");
      page.once("dialog", (dialog) => dialog.dismiss());
      await get("flow-customize").click();
      await expect(get("chat-input").first()).toHaveValue("Unrelated message");
      await get("chat-input").first().fill("");
      await page.goBack();
      await get("flow-tab-templates").click();
      await get("flow-row-dreaming").click();
      await get("flow-copy-name").fill("custom-review");
      await get("flow-customize").click();
      await expect(get("chat-input").first()).toHaveValue(/custom-review/);
    } finally {
      await apiDelete(request, `/projects/${project.id}`);
    }
  });
}
