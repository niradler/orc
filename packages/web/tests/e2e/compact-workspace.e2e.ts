import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { searchSessions } from "./_chat-ui";
import { apiDelete, apiPost, gotoView, repoRoot, tid, toggleThemeInPlace } from "./_helpers";

test("view help works with keyboard, hover and touch without permanent introductions", async ({
  page,
  browser,
}) => {
  await gotoView(page, "scratchpads");
  const help = page.getByTestId("view-help");
  await help.focus();
  await expect(page.getByTestId("view-help-content")).toBeVisible();
  await expect(page.getByTestId("view-help-content")).toContainText(
    "Working docs, diagrams and HTML pages",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("view-help-content")).toHaveCount(0);
  await help.hover();
  await expect(page.getByTestId("view-help-content")).toBeVisible();
  await page.mouse.move(0, 0);
  await help.blur();
  await expect(page.getByTestId("view-help-content")).toHaveCount(0);

  const phoneContext = await browser.newContext({
    hasTouch: true,
    viewport: { width: 320, height: 844 },
    baseURL: new URL(page.url()).origin,
  });
  try {
    const phone = await phoneContext.newPage();
    await gotoView(phone, "scratchpads");
    await phone.getByTestId("view-help").tap();
    await expect(phone.getByTestId("view-help-content")).toBeVisible();
    const bounds = await phone.getByTestId("view-help-content").boundingBox();
    if (!bounds) throw new Error("Help content has no visible bounds");
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
    await phone.getByTestId("view-help").tap();
    await expect(phone.getByTestId("view-help-content")).toHaveCount(0);
    await phone.getByTestId("view-help").tap();
    await expect(phone.getByTestId("view-help-content")).toBeVisible();
    await phone.getByTestId("view-title").tap();
    await expect(phone.getByTestId("view-help-content")).toHaveCount(0);
  } finally {
    await phoneContext.close();
  }
});

test.describe("touch session controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("phone session filters support tap and outside dismissal", async ({ page }) => {
    await gotoView(page, "sessions");
    await page.getByTestId("chat-session-search-toggle").tap();
    await page.getByTestId("chat-session-filters").tap();
    await expect(page.getByTestId("chat-session-agent")).toBeVisible();
    for (const id of ["filters", "agent", "sort", "search-toggle", "deep-search", "search"]) {
      const box = await page.getByTestId(`chat-session-${id}`).boundingBox();
      expect(box?.height, id).toBeGreaterThanOrEqual(44);
      expect(box?.width, id).toBeGreaterThanOrEqual(44);
    }
    await page.getByTestId("chat-session-search-toggle").tap();
    await expect(page.getByTestId("chat-session-agent")).toBeHidden();
  });
});

test("phone session filters survive resize and reload", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const shot = (name: string) =>
    (name === "desktop" || name === "desktop-alt"
      ? page.getByTestId("chat-session-sidebar")
      : page
    ).screenshot({
      animations: "disabled",
      path: info.outputPath(`filters-${name}.png`),
    });
  await page.setViewportSize({ width: 390, height: 844 });
  // The agent filter lists agents that actually have sessions.
  const now = new Date().toISOString();
  await page.route("**/api/sessions/live?**", (route) =>
    route.fulfill({
      json: {
        sessions: ["codex", "claude"].map((agent) => ({
          id: `filters-${agent}`,
          session_id: `native-filters-${agent}`,
          agent,
          name: agent === "codex" ? "Check release build" : "Review cart totals",
          status: "idle",
          cwd: "/fixture",
          project_id: null,
          last_activity_at: now,
          created_at: now,
          tokens_used: null,
        })),
      },
    }),
  );
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({ json: { sessions: [], has_more: false } }),
  );
  await gotoView(page, "sessions");
  const filters = page.getByTestId("chat-session-filters");
  await expect(page.getByTestId("chat-session-agent")).toBeHidden();
  await expect(
    page.getByTestId("chat-history-row").filter({ hasText: "Check release build" }),
  ).toBeVisible();
  await shot("phone");
  await filters.click();
  await page.getByTestId("chat-session-agent").selectOption("codex");
  await page.getByTestId("chat-session-sort").selectOption("active-asc");
  await shot("phone-open");
  await page.keyboard.press("Escape");
  await expect(filters).toBeFocused();
  await expect(filters).toHaveAccessibleName(/2 active/);
  const hidden = page.getByTestId("chat-session-hidden");
  await filters.click();
  await hidden.click();
  await expect(hidden).toBeChecked();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(filters).toHaveAccessibleName(/3 active/);
  await expect(page.getByTestId("chat-session-sidebar")).toBeVisible();
  await shot("desktop");
  await toggleThemeInPlace(page);
  await shot("desktop-alt");
  await toggleThemeInPlace(page);
  await filters.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-session-agent")).toBeVisible();
  const states = page.getByTestId("session-filters");
  await expect(states).toBeVisible();
  expect(await states.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shot("desktop-open");
  await expect(page.getByTestId("chat-session-agent")).toHaveValue("codex");
  await expect(page.getByTestId("chat-session-sort")).toHaveValue("active-asc");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await filters.click();
  await expect(page.getByTestId("chat-session-agent")).toHaveValue("codex");
  await expect(page.getByTestId("chat-session-sort")).toHaveValue("active-asc");
  await expect(page.getByTestId("chat-session-hidden")).toBeChecked();
  await page.keyboard.press("Escape");
  await searchSessions(page, "cart totals");
  await expect(page.getByTestId("chat-history-row")).toHaveCount(0);
  await filters.click();
  const agent = page.getByTestId("chat-session-agent");
  await expect(agent).toHaveValue("codex");
  await agent.selectOption("");
  await expect(page.getByTestId("chat-history-row")).toContainText("Review cart totals");
});

test("scratchpad search applies without a button and retains kind and project filters", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("compact-pads"),
  });
  const title = tid("Working plan");
  const pad = await apiPost<{ id: string }>(request, "/scratchpads", {
    title,
    kind: "doc",
    project_id: project.id,
    content: "A compact workspace",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoView(page, "scratchpads");
  await page.getByTestId("scratchpad-search-input").fill(title);
  const row = page.locator(`[data-testid="scratchpad-row"][data-scratchpad-id="${pad.id}"]`);
  await expect(row).toBeVisible();
  await expect(page).toHaveURL(/padQuery=/);
  await page.getByTestId("view-filters-toggle").click();
  await page.getByTestId("scratchpad-kind-doc").click();
  await page.getByTestId("scratchpad-project-filter").click();
  await page.getByTestId(`scratchpad-project-${project.id}`).click();
  await page.getByTestId("view-filters-toggle").click();
  await page.reload();
  await expect(row).toBeVisible();
  await expect(page.getByTestId("scratchpad-search-input")).toHaveValue(title);
  await row.click();
  await expect(page.getByTestId("scratchpad-title")).toHaveText(title);
});

test("job filters reset selection and restrict bulk changes to visible jobs", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("compact-jobs"),
  });
  const names = [tid("Daily audit"), tid("Manual review")] as const;
  for (const name of names)
    await apiPost(request, "/jobs", {
      name,
      command: "echo compact-ui",
      trigger_type: "manual",
      project_id: project.id,
      enabled: false,
    });
  await gotoView(page, "jobs");
  await page.goto(`/jobs?project=${project.id}`);
  await expect(page.getByTestId("job-row")).toHaveCount(2);
  await page.getByTestId("job-select").first().check();
  await page.getByTestId("job-search").fill(names[1]);
  await expect(page.getByTestId("job-row")).toHaveCount(1);
  await expect(page.getByTestId("job-select")).not.toBeChecked();
  await page.getByTestId("job-select").check();
  await page.getByTestId("jobs-bulk-enable").click();
  await expect(page.getByTestId("jobs-bulk-result")).toContainText("1 jobs enabled");
  await page.getByTestId("job-search").clear();
  await page.getByTestId("job-status-filter").selectOption("disabled");
  await expect(page.getByTestId("job-row")).toHaveCount(1);
  await expect(page.getByTestId("job-row")).toContainText(names[0]);
});

test("populated workspaces fit desktop and phone", async ({ page, request }) => {
  test.setTimeout(120_000);
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("visual-workspace"),
  });
  const pads: string[] = [];
  for (const [kind, title] of [
    ["doc", "Release checklist"],
    ["html", "UI cleanup proposal"],
    ["diagram", "Access provider flow"],
  ]) {
    pads.push(
      (
        await apiPost<{ id: string }>(request, "/scratchpads", {
          title,
          kind,
          project_id: project.id,
        })
      ).id,
    );
  }
  const previewJob = await apiPost<{ id: string }>(request, "/jobs", {
    name: "Knowledge digest",
    command: "echo preview",
    trigger_type: "manual",
    project_id: project.id,
    enabled: false,
  });
  const backgroundJob = await apiPost<{ id: string }>(request, "/jobs", {
    name: "Background workspace job",
    command: "echo background",
    trigger_type: "manual",
    project_id: project.id,
    enabled: false,
  });
  try {
    await page.route("**/api/sessions/live?*", (route) =>
      route.fulfill({
        json: {
          sessions: [
            {
              id: "compact-session",
              session_id: "compact-native",
              agent: "codex",
              name: "Workspace UI cleanup",
              status: "stopped",
              project_id: project.id,
              task: null,
              handoff: null,
              last_activity_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
              tokens_used: 48200,
              tokens_estimated: false,
              cwd: "C:/Projects/orc",
              summary: "Reduce repeated introductions and make room for active work.",
            },
          ],
        },
      }),
    );
    await gotoView(page, "sessions");
    const output = join(repoRoot(), ".claude/validation/ux-density");
    mkdirSync(output, { recursive: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const route of ["webhooks", "chat", "knowledge/scratchpads", "jobs"]) {
        await page.goto(
          `/${route}?project=${project.id}${route === "knowledge/scratchpads" ? `&padProject=${project.id}` : ""}${route === "chat" ? "&sessionList=show" : ""}`,
        );
        if (route === "chat")
          await expect(
            page.getByTestId("chat-session-list").getByTestId("chat-history-row"),
          ).toBeVisible();
        if (route === "knowledge/scratchpads") {
          // Concurrent fixtures can add pads, so check the seeded titles.
          for (const title of ["Release checklist", "UI cleanup proposal", "Access provider flow"])
            await expect(
              page.getByTestId("scratchpad-row").filter({ hasText: title }),
            ).toBeVisible();
        }
        if (route === "jobs")
          await expect(page.locator(`[data-job-id="${previewJob.id}"]`)).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `${width} ${route}`,
        ).toBe(true);
        await page.screenshot({ path: join(output, `${route}-${width}.png`) });
      }
    }
  } finally {
    // A retry must not collide with the previous attempt's fixtures (jobs key 409).
    await apiDelete(request, `/jobs/${previewJob.id}`);
    await apiDelete(request, `/jobs/${backgroundJob.id}`);
    for (const id of pads) await apiDelete(request, `/scratchpads/${id}?ttl_days=0`);
    await apiDelete(request, `/projects/${project.id}?ttl_days=0`);
  }
});

test("Hidden reveals automatic sessions with a robot on desktop and phone", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/api/chat/threads",
    (route) => route.fulfill({ json: { threads: [] } }),
  );
  const now = new Date().toISOString();
  const sessions = ["Review onboarding copy", "Release checks", "Update search filters"].map(
    (name, index) => ({
      id: `example-${index}`,
      session_id: `native-example-${index}`,
      agent: index === 0 ? "claude" : "codex",
      name,
      automatic: index === 1,
      hidden: index === 1,
      status: "idle",
      cwd: "/demo/workspace",
      project_id: null,
      last_activity_at: now,
      created_at: now,
      tokens_used: null,
    }),
  );
  await page.route("**/api/sessions/live?**", (route) => {
    const includeHidden = new URL(route.request().url()).searchParams.has("include_hidden");
    return route.fulfill({
      json: { sessions: sessions.filter((row) => includeHidden || !row.hidden) },
    });
  });
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({
      json: {
        sessions: [
          {
            id: "indexed-run",
            metadata: { cwd: "/demo/workspace", subdirectory: "" },
            project_id: null,
            native_id: "native-example-1",
            source_id: "orc-host:local",
            agent: "codex",
            title: "Release checks",
            updated_at: now,
            hidden: true,
            automatic: true,
          },
        ],
        has_more: false,
      },
    }),
  );
  await gotoView(page, "sessions");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const robot = page.getByTestId("automatic-session");
    const toggle = page.getByTestId("chat-session-hidden");
    await page.getByTestId("chat-session-filters").click();
    const rows = page.getByTestId("chat-history-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Release checks" })).toHaveCount(0);
    await toggle.click();
    await expect(page.getByTestId("chat-resume-live")).toHaveCount(3);
    await expect(rows.filter({ hasText: "Release checks" })).toHaveCount(1);
    await expect(robot).toBeVisible();
    await expect(rows.filter({ hasText: "Hidden" })).toHaveCount(0);
    await expect(robot).toHaveAccessibleName("Automatically started session");
    await toggle.click();
    await expect(robot).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
});
