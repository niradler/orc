import { expect, test } from "@playwright/test";
import { apiDelete, apiGet, apiPatch, apiPost, gotoView, tid } from "./_helpers";

test("@sanity Saved opens custom task flow graphs and their recent runs", async ({
  page,
  request,
}, testInfo) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("task-flow-library"),
    scope: process.cwd(),
  });
  try {
    const task = await apiPost<{ id: string }>(request, "/tasks", {
      project_id: project.id,
      title: "Compare the baseline",
      status: "todo",
      priority: "normal",
    });
    const flow = `/tasks/${task.id}/flow`;
    const saveDefinition = (name: string, entry: string) =>
      apiPost(request, "/flows", {
        overwrite: true,
        definition: {
          name,
          entry,
          nodes: {
            [entry]: { kind: "human", prompt: "Review the result." },
            done: { kind: "terminal" },
          },
          edges: [{ from: entry, to: "done", when: { outcome: "pass" } }],
        },
      });
    const flowName = tid("kaop-local");
    const unrunName = tid("unrun");
    const startRun = () =>
      apiPost<{ flow_run_id: string }>(request, flow, { name: flowName, start: true });

    await page.setViewportSize({ width: 390, height: 844 });
    const connected = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/events" && response.ok(),
    );
    await gotoView(page, "skills");
    await page.goto(`/flows?project=${project.id}`);
    await connected;
    await page.getByTestId("flow-tab-saved").click();
    await saveDefinition(unrunName, "setup");
    await expect(page.getByTestId(`task-flow-row-${unrunName}`)).toBeVisible();
    await saveDefinition(flowName, "baseline");
    const row = page.getByTestId(`task-flow-row-${flowName}`);
    await expect(row).toBeVisible();
    const first = await startRun();
    await expect(row).toContainText("Compare the baseline");
    await apiPost(request, `${flow}/resume`, {
      outcome: "pass",
      summary: "Baseline was reviewed.",
    });
    await expect
      .poll(async () => (await apiGet<{ status: string }>(request, flow)).status)
      .toBe("completed");
    await apiPatch(request, `/tasks/${task.id}`, { status: "todo" });
    await saveDefinition(flowName, "coach");
    const latest = await startRun();

    await page.getByTestId(`task-flow-row-${unrunName}`).click();
    await expect(page.getByTestId("flow-detail")).toContainText("No runs in this project.");
    await expect(page.getByTestId("flow-detail-node").filter({ hasText: "setup" })).toBeVisible();
    await page.getByRole("dialog").getByTestId("sheet-close").click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.getByTestId(`task-flow-row-${flowName}`).click();
    const history = page.getByTestId("library-task-flow");
    const graphNode = (id: string) =>
      history.getByTestId("flow-graph-node").and(page.locator(`[data-node-id="${id}"]`));
    await expect(history.getByTestId(`task-flow-history-${latest.flow_run_id}`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(history.getByText(first.flow_run_id, { exact: true })).toBeVisible();
    await expect(graphNode("coach")).toBeAttached();
    await history.getByTestId(`task-flow-history-${first.flow_run_id}`).click();
    await expect(graphNode("baseline")).toBeAttached();
    await expect(
      history.getByTestId("flow-ledger-row").filter({ hasText: "Baseline was reviewed." }),
    ).toBeAttached();
    await expect(graphNode("coach")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("saved-task-flow-phone.png") });
    await page.getByRole("dialog").getByTestId("sheet-close").click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId(`task-flow-row-${flowName}`).click();
    await history.getByTestId(`task-flow-history-${first.flow_run_id}`).click();
    await expect(graphNode("baseline")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("saved-task-flow-desktop.png") });
  } finally {
    await apiDelete(request, `/projects/${project.id}?ttl_days=0`);
  }
});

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

test("Saved lists every project's flows in the All projects view", async ({ page, request }) => {
  const projects = await Promise.all(
    ["all-flows-a", "all-flows-b"].map((name) =>
      apiPost<{ id: string; name: string }>(request, "/projects", {
        name: tid(name),
        scope: process.cwd(),
      }),
    ),
  );
  try {
    const names = projects.map(() => tid("all-view-flow"));
    for (const [i, project] of projects.entries()) {
      const draft = await apiPost<{ id: string }>(request, "/factory/drafts", {
        project_id: project.id,
        definition: {
          name: names[i],
          entry: "review",
          nodes: {
            review: { kind: "human", prompt: "Review the result." },
            done: { kind: "terminal" },
          },
          edges: [{ from: "review", to: "done", when: { outcome: "pass" } }],
        },
      });
      await apiPost(request, `/factory/drafts/${draft.id}/save`, {});
    }
    await gotoView(page, "skills");
    const scopeLookups: string[] = [];
    page.on("request", (event) => {
      const path = new URL(event.url()).pathname;
      if (path === "/api/projects/all") scopeLookups.push(path);
    });
    await page.goto("/flows?project=all");
    await page.getByTestId("flow-tab-saved").click();
    for (const [i, project] of projects.entries()) {
      const row = page.getByTestId(`flow-row-${names[i]}`);
      await expect(row).toBeVisible();
      await expect(row.getByTestId("flow-row-project")).toHaveText(project.name);
    }
    expect(scopeLookups).toEqual([]);
    const runs = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/factory/runs" &&
        url.searchParams.get("project_id") === projects[1]?.id
      );
    });
    await page.getByTestId(`flow-row-${names[1]}`).click();
    expect((await runs).ok()).toBe(true);
    await page.getByTestId("flow-edit").click();
    await expect(page).toHaveURL(new RegExp(`[?&]project=${projects[1]?.id}(&|$)`));
    await page.goto("/flows?project=all");
    await page.getByTestId("flow-tab-templates").click();
    await page.getByTestId("flow-row-dreaming").click();
    await page.getByTestId("flow-example").click();
    await expect(page.getByTestId("flow-copy-needs-project")).toBeVisible();
    await expect(page.getByTestId("flow-clone")).toBeDisabled();
  } finally {
    for (const project of projects) await apiDelete(request, `/projects/${project.id}`);
  }
});
