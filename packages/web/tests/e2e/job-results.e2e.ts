import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { apiDelete, apiPost, gotoView, tid } from "./_helpers";

for (const width of [1440, 390, 320]) {
  test(`job results show output and open the exact native conversation ${width}`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const job = await apiPost<{ id: string }>(request, "/jobs", {
      name: tid("job-results"),
      trigger_type: "manual",
      action: { type: "agent", agent: "codex-cli", prompt: "Inspect the change" },
    });
    const now = new Date().toISOString();
    await page.route(`**/api/jobs/${job.id}/runs**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/logs"))
        return route.fulfill({
          json: {
            logs: [
              {
                id: 1,
                run_id: "result-run",
                ts: now,
                stream: "stdout",
                line: "Job inspection completed successfully",
              },
            ],
          },
        });
      if (path.endsWith("/session"))
        return route.fulfill({ json: { session_id: "job-native-conversation" } });
      return route.fulfill({
        json: {
          runs: [
            {
              id: "result-run",
              job_id: job.id,
              session_id: "job-audit-record",
              native_session_id: "provider-runtime-id",
              status: "success",
              trigger_by: "cron",
              started_at: now,
              ended_at: now,
              created_at: now,
              exit_code: 0,
              error_msg: null,
              retry_num: 0,
              retry_of: null,
              retry_at: null,
            },
          ],
        },
      });
    });
    await page.route("**/api/sessions/live**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/transcript"))
        return route.fulfill({
          json: {
            total: 1,
            offset: 0,
            matches: [],
            turns: [
              {
                index: 0,
                role: "assistant",
                time: now,
                blocks: [
                  { type: "text", text: "This is the exact conversation created by the job" },
                ],
              },
            ],
          },
        });
      if (path.endsWith("/usage"))
        return route.fulfill({ json: { latest: null, totals: null, output_tokens: null } });
      if (path.endsWith("/cache"))
        return route.fulfill({
          json: { latest: null, totals: null, output_tokens: null, compactions: [] },
        });
      const session = {
        id: "job-native-conversation",
        agent: "codex",
        session_id: "provider-runtime-id",
        name: "Job inspection",
        status: "stopped",
        cwd: "/demo/project",
        host: null,
        summary: "Inspection result",
        project_id: null,
        task: null,
        handoff: null,
        tokens_used: null,
        tokens_estimated: false,
        pid: null,
        created_at: now,
        last_activity_at: now,
        waiting_for_human: false,
      };
      if (path.endsWith("/job-native-conversation")) return route.fulfill({ json: session });
      return route.fulfill({ json: { sessions: [session] } });
    });
    await page.route("**/api/chat/threads{,?window=tail*}", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      expect(route.request().postDataJSON()).toEqual({
        sourceSessionId: "job-native-conversation",
      });
      return route.fulfill({
        json: {
          id: "job-native-thread",
          title: "Job inspection",
          config: ChatSettingsSchema.parse({ agent: "codex", model: "" }),
          cwd: "/demo/project",
          host: null,
          runtimeId: "provider-runtime-id",
          sourceId: "job-native-conversation",
          backend: "codex",
          updatedAt: Date.now(),
          messages: [
            {
              id: "job-native-a1",
              role: "assistant",
              content: "This is the exact conversation created by the job",
              timestamp: Date.now(),
            },
          ],
        },
      });
    });
    try {
      await gotoView(page, "jobs");
      await page
        .locator(`[data-testid="job-row"][data-job-id="${job.id}"]`)
        .getByTestId("job-open-detail")
        .click();
      await page.getByTestId("job-run-result").click();
      await expect(
        page.getByText("Job inspection completed successfully", { exact: true }),
      ).toBeVisible();
      await expect(page.getByTestId("job-run-session-link")).toHaveText("Session summary");
      const result = page.getByTestId("job-run-result");
      await expect(result).toBeInViewport();
      expect(await result.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await expect(page.getByTestId("job-run-open-session")).toBeInViewport();
      await page.screenshot({ path: info.outputPath("job-run-results.png") });
      await page.getByTestId("job-run-open-session").click();
      await expect(page).toHaveURL(/\/chat\?/);
      await expect(
        page.getByText("This is the exact conversation created by the job").first(),
      ).toBeVisible();
    } finally {
      await apiDelete(request, `/jobs/${job.id}`);
    }
  });
}

test("job runs show each attempt and when a waiting retry starts", async ({
  page,
  request,
}, info) => {
  const job = await apiPost<{ id: string }>(request, "/jobs", {
    name: tid("nightly-sync"),
    trigger_type: "manual",
    command: "exit 1",
    max_retries: 2,
  });
  const failedRun = {
    job_id: job.id,
    session_id: null,
    native_session_id: null,
    status: "failed",
    trigger_by: "cron",
    started_at: "2026-12-01T02:00:00.000Z",
    ended_at: "2026-12-01T02:00:04.000Z",
    created_at: "2026-12-01T02:00:00.000Z",
    exit_code: 1,
    error_msg: null,
    retry_num: 0,
    retry_of: null,
    retry_at: null,
  };
  const runs = [
    {
      ...failedRun,
      id: "attempt-3",
      status: "pending",
      started_at: null,
      ended_at: null,
      exit_code: null,
      retry_num: 2,
      retry_of: "attempt-1",
      retry_at: "2026-12-01T02:00:36.000Z",
    },
    { ...failedRun, id: "attempt-2", retry_num: 1, retry_of: "attempt-1" },
    { ...failedRun, id: "attempt-1" },
  ];
  await page.route(`**/api/jobs/${job.id}/runs**`, (route) => route.fulfill({ json: { runs } }));
  await gotoView(page, "jobs");
  await page
    .locator(`[data-testid="job-row"][data-job-id="${job.id}"]`)
    .getByTestId("job-open-detail")
    .click();
  await expect(page.getByText("Attempt 1 of 3")).toBeVisible();
  await expect(page.getByText("Attempt 2 of 3")).toBeVisible();
  await expect(page.getByText("Attempt 3 of 3")).toBeVisible();
  await expect(page.getByText(/Retry starts about/)).toHaveCount(1);
  for (const row of await page.getByTestId("job-run-result").all()) {
    const label = await row.getByText(/^Attempt/).boundingBox();
    const link = await row.getByText("View result").boundingBox();
    expect(Math.abs((label?.y ?? 0) - (link?.y ?? 99))).toBeLessThan(4);
  }
  await page.screenshot({ path: info.outputPath("job-attempts.png") });
  await page.setViewportSize({ width: 390, height: 900 });
  await expect
    .poll(async () => (await page.getByTestId("job-detail-sheet").boundingBox())?.x)
    .toBe(0);
  await expect(page.getByText(/Retry starts about/)).toBeInViewport();
  await page.screenshot({ path: info.outputPath("job-attempts-phone.png") });
  await apiDelete(request, `/jobs/${job.id}`);
});
