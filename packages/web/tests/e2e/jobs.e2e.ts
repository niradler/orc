import { expect, test } from "@playwright/test";
import { openFinalFormStep, revealFormField } from "./_form-ui";
import { apiDelete, apiGet, apiPost, gotoView, tid } from "./_helpers";

interface Job {
  id: string;
  name: string;
  command: string;
}

test.describe("Jobs CRUD", () => {
  test("create via UI then delete via UI", async ({ page, request }) => {
    const name = tid("pw-job");
    await gotoView(page, "jobs");
    await expect(page.getByTestId("view-title")).toHaveText(/jobs/i);

    await page.getByTestId("new-job-button").click();
    await revealFormField(page, page.getByTestId("job-name-input"));
    await page.getByTestId("job-name-input").fill(name);
    await revealFormField(page, page.getByTestId("job-command-input"));
    await page.getByTestId("job-command-input").fill("echo hello from pw");
    await openFinalFormStep(page);
    await page.getByTestId("job-submit").click();

    const row = page.locator(`[data-testid="job-row"][data-job-name="${name}"]`);
    await expect(row).toBeVisible();

    const id = await row.getAttribute("data-job-id");
    expect((await apiGet<Job>(request, `/jobs/${id}`)).name).toBe(name);

    await row.getByTestId("job-delete").click();
    await page.getByTestId("confirm-dialog-confirm").click();
    await expect(row).toHaveCount(0);

    await expect(apiGet<Job>(request, `/jobs/${id}`)).rejects.toThrow("404");
  });

  test("trigger via UI increments run count in API", async ({ page, request }) => {
    const name = tid("pw-job-run");
    const created = await apiPost<Job>(request, "/jobs", {
      name,
      command: "echo pw-trigger",
      trigger_type: "manual",
    });
    try {
      await gotoView(page, "jobs");
      const row = page.locator(`[data-testid="job-row"][data-job-id="${created.id}"]`);
      await expect(row).toBeVisible();
      await row.getByTestId("job-trigger").click();

      await expect
        .poll(async () => {
          const result = await apiGet<{ runs: { status: string }[] }>(
            request,
            `/jobs/${created.id}/runs`,
          );
          return result.runs.some((run) => run.status === "success");
        })
        .toBe(true);
    } finally {
      await apiDelete(request, `/jobs/${created.id}`);
    }
  });
});

test("project digest keeps native access opt-in on desktop and phone", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", { name: tid("digest") });
  const job = await apiPost<Job>(request, "/jobs", {
    name: tid("native"),
    project_id: project.id,
    trigger_type: "manual",
    action: {
      type: "agent",
      agent: "pi",
      permissions: "read_only",
      mcp: "meta",
      prompt: "Review project memory",
      memory_digest: { stale_days: 30 },
    },
  });
  try {
    await gotoView(page, "jobs");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const row = page.locator(`[data-testid="job-row"][data-job-id="${job.id}"]:visible`);
      await row.getByTestId("job-edit").click();
      const mode = page.getByTestId("job-native-mode");
      await revealFormField(page, mode);
      await expect(mode).toHaveValue(width === 1440 ? "off" : "learn");
      const help = page.getByTestId("job-native-help");
      const content = page.getByTestId("job-native-help-content");
      if (width === 1440) {
        await help.hover();
        await expect(content).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(content).toBeHidden();
        await page.mouse.move(0, 0);
        await help.focus();
      } else await help.click();
      await expect(content).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(content).toBeHidden();
      await mode.selectOption("maintain");
      await expect(page.getByTestId("job-native-warning")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      const selected = width === 1440 ? "learn" : "maintain";
      await mode.selectOption(selected);
      await openFinalFormStep(page);
      await page.getByTestId("job-edit-submit").click();
      await expect(mode).toHaveCount(0);
      expect(await apiGet(request, `/jobs/${job.id}`)).toMatchObject({
        action: { memory_digest: { stale_days: 30, native_mode: selected } },
      });
    }
  } finally {
    await apiDelete(request, `/jobs/${job.id}`);
    await apiDelete(request, `/projects/${project.id}`);
  }
});

test("system jobs stay visible and can be paused without a delete action", async ({
  page,
  request,
}) => {
  await apiPost(request, "/chat/assistant/thread", {});
  await gotoView(page, "jobs");
  await page.goto("/jobs?project=all&jobQuery=memory-digest");
  const row = page.locator('[data-testid="job-row"][data-job-name="memory-digest"]');
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(row.getByTestId("job-system")).toHaveText("System");
    await expect(row.getByTestId("job-delete")).toHaveCount(0);
    const toggle = row.getByTestId("job-toggle-enabled");
    await expect(toggle).toBeVisible();
    const before = await toggle.getAttribute("aria-pressed");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", String(before !== "true"));
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", String(before));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
});
