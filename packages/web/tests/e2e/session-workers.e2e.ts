import { ChatThreadSchema } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { openChatHistory, searchSessions, showSessionSection } from "./_chat-ui";
import { apiPost } from "./_helpers";
import { liveRows, mockDemo } from "./_session-demo";

async function workers(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockDemo(page, []);
  const project = { id: "shop", name: "Storefront", status: "active" };
  const updatedAt = Date.now() - 120_000;
  const parent = {
    id: "70000000-0000-4000-8000-000000000001",
    title: "Review checkout",
    agent: "codex",
    projectId: project.id,
    running: false,
    updatedAt,
  };
  const worker = {
    ...parent,
    id: "70000000-0000-4000-8000-000000000002",
    title: "Check delivery rates",
    agent: "pi",
    spawnedFrom: parent.id,
    runtimeId: "shipping",
  };
  const sibling = {
    ...parent,
    id: "70000000-0000-4000-8000-000000000003",
    title: "Audit discounts",
    spawnedFrom: parent.id,
  };
  const threads = [parent, worker, sibling];
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({ json: { projects: [project], total: 1 } }),
  );
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.fulfill({ json: { threads } }),
  );
  await page.route(`**/api/chat/threads/${worker.id}{,?window=tail*}`, (route) =>
    route.fulfill({
      json: ChatThreadSchema.parse({
        ...worker,
        cwd: "/demo/storefront",
        host: null,
        sourceId: null,
        config: { agent: "pi" },
        backend: "pi",
        messages: [
          { id: "q", role: "user", content: "Check standard shipping.", timestamp: updatedAt },
          {
            id: "a",
            role: "assistant",
            content: "The delivery rates match.",
            timestamp: updatedAt,
          },
        ],
      }),
    }),
  );
  await page.goto("/chat?project=all&sessionList=show");
  await openChatHistory(page);
}

const screenshots = process.env.ORC_SCREENSHOT_DIR;

for (const width of [1440, 390]) {
  test(`identifies a worker when its parent is unavailable in Sessions and tasks at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const project = await apiPost<{ id: string }>(request, "/projects", {
      name: `storefront-${width}`,
    });
    const task = await apiPost<{ id: string }>(request, "/tasks", {
      title: "Review checkout",
      project_id: project.id,
    });
    const sessions = liveRows([project.id])
      .slice(0, 2)
      .map((row, index) => ({
        ...row,
        project_id: project.id,
        task_id: task.id,
        chat_thread_id: row.session_id,
        name: index ? "Review cart" : "Test rates",
        agent: "codex" as const,
        status: "idle" as const,
        waiting_for_human: false,
        spawned_from_id: index ? null : "unavailable",
        automatic: !index,
      }));
    await mockDemo(page, sessions);
    await page.goto("/chat?project=all&sessionList=show");
    await openChatHistory(page);
    const list = page.getByTestId("chat-session-list");
    await expect(list.getByTestId("chat-history-row")).toHaveCount(2);
    if (screenshots)
      await page.screenshot({
        path: `${screenshots}/${width}-standalone.png`,
        animations: "disabled",
      });
    await expect(list.getByTestId("automatic-session")).toHaveAccessibleName(
      "Started by another session",
    );
    await expect(
      list
        .getByTestId("chat-history-row")
        .filter({ hasText: "Review cart" })
        .getByTestId("automatic-session"),
    ).toHaveCount(0);
    await page.goto(`/tasks/${task.id}?project=${project.id}`);
    const tasks = page.getByTestId("task-sessions");
    await expect(tasks.getByTestId("task-session-row")).toHaveCount(2);
    if (screenshots)
      await tasks.screenshot({ path: `${screenshots}/${width}-task.png`, animations: "disabled" });
    await expect(tasks.getByTestId("automatic-session")).toHaveAccessibleName(
      "Started by another session",
    );
    await expect(
      tasks
        .getByTestId("task-session-row")
        .filter({ hasText: "Review cart" })
        .getByTestId("automatic-session"),
    ).toHaveCount(0);
  });
  test(`groups runs started from another project at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 620 });
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
    const projects = [
      { id: "shop", name: "storefront", status: "active" },
      { id: "billing", name: "billing-api", status: "active" },
    ];
    const base = liveRows(["shop"]);
    const sessions = (linked: boolean) =>
      (
        [
          ["Plan checkout release", "shop", 2],
          ["Review invoice totals", "billing", 1],
          ["Review tax rules", "billing", 1.5],
          ["Review refund flow", "billing", 2],
          ["Fix cart badge", "shop", 14],
          ["Rotate webhook keys", "billing", 25],
        ] as const
      ).map(([name, project_id, minutes], index) => {
        const run = linked && index > 0 && index < 4;
        return {
          ...base[index],
          name,
          agent: "claude" as const,
          status: index < 4 ? ("running" as const) : ("idle" as const),
          waiting_for_human: false,
          project_id,
          cwd: `/demo/${project_id}`,
          last_activity_at: new Date(Date.now() - minutes * 60_000).toISOString(),
          spawned_from_id: run ? base[0].id : null,
          starter: run
            ? { id: base[0].id, title: "Plan checkout release", project_id: "shop" }
            : null,
        };
      });
    const shot = async (name: string) => {
      if (screenshots)
        await page.screenshot({
          path: `${screenshots}/${width}-${name}.png`,
          animations: "disabled",
          ...(width === 390 ? {} : { clip: { x: 0, y: 0, width: 640, height: 620 } }),
        });
    };
    const open = async (section: "recents" | "projects", linked: boolean) => {
      await mockDemo(page, sessions(linked));
      await page.route(/\/api\/projects(\?.*)?$/, (route) =>
        route.fulfill({ json: { projects, total: projects.length } }),
      );
      await page.goto("/chat?project=all&sessionList=show");
      await openChatHistory(page, section);
      if (section === "recents") return;
      for (const { id } of projects) {
        const toggle = page
          .getByTestId(`session-project-${id}`)
          .getByTestId("session-project-toggle");
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      }
    };
    if (screenshots) {
      for (const section of ["recents", "projects"] as const) {
        await open(section, false);
        await expect(page.getByText("Rotate webhook keys").first()).toBeVisible();
        await shot(`${section}-before`);
      }
    }
    await open("recents", true);
    const nested = page.getByTestId("chat-session-subagents-toggle");
    await expect(nested).toHaveAttribute("aria-expanded", "false");
    await shot("recents-after-closed");
    await nested.click();
    await shot("recents-after-open");

    await open("projects", true);
    const billing = page.getByTestId("session-project-billing");
    const shop = page.getByTestId("session-project-shop");
    const toggle = billing.getByTestId("session-started-group-toggle");
    await expect(toggle).toHaveText("3 sessions started by Plan checkout release");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(billing.getByTestId("chat-history-row")).toHaveCount(1);
    await expect(shop.getByTestId("chat-history-row")).toHaveCount(2);
    await expect(shop.getByTestId("session-started-group-toggle")).toHaveCount(0);
    await shot("projects-after-closed");
    await toggle.click();
    await expect(billing.getByTestId("chat-history-row")).toHaveCount(4);
    await shot("projects-after-open");
    const starter = billing.getByTestId("session-started-by");
    if (width === 390) {
      for (const control of [toggle, starter])
        expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      ).toBeLessThanOrEqual(0);
    }
    const resumed = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith("/chat/threads") &&
        request.postDataJSON()?.sourceSessionId === base[0].id,
    );
    await starter.click();
    await resumed;
  });
  test(`filters linked workers without losing their parent at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await workers(page);
    const list = page.getByTestId("chat-session-list");
    const toggle = page.getByTestId("chat-session-subagents-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const filters = page.getByTestId("chat-session-filters");
    const agent = page.getByTestId("chat-session-agent");
    await filters.click();
    await expect(agent.locator("option")).toHaveText(["All agents", "Codex", "Pi"]);
    await agent.selectOption("pi");
    await page.getByTestId("chat-session-sort").selectOption("agent");
    await page.keyboard.press("Escape");
    const group = list.getByTestId("chat-session-agent-group-pi");
    await expect(group).toContainText("Review checkout");
    await expect(group).toContainText("Check delivery rates");
    await expect(group).not.toContainText("Audit discounts");
    if (screenshots)
      await page.screenshot({
        path: `${screenshots}/${width}-recents.png`,
        animations: "disabled",
      });
    await expect(group.getByTestId("automatic-session")).toHaveAccessibleName(
      "Started by another session",
    );
    if (width === 390) {
      expect(await toggle.evaluate((button) => button.clientHeight)).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
    const robot = group.getByTestId("automatic-session");
    if (width === 390) {
      await robot.dispatchEvent("pointerdown", { pointerType: "touch", bubbles: true });
    } else await robot.hover();
    await expect(page.getByTestId("action-help-content")).toHaveText(
      "Started by another session · Review checkout",
    );
    if (width === 390) {
      await robot.dispatchEvent("pointerup", { pointerType: "touch", bubbles: true });
      await page.locator("body").dispatchEvent("pointerdown", { pointerType: "touch" });
    }
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Space");
    await searchSessions(page, "discounts");
    await expect(page.getByTestId("chat-history-row")).toHaveCount(0);
    await searchSessions(page, "");
    await showSessionSection(page, "projects");
    const project = page.getByTestId("session-project-toggle");
    await expect(project).toHaveAttribute("aria-expanded", "true");
    const nested = page.getByTestId("chat-session-subagents");
    await expect(nested).toContainText("Check delivery rates");
    if (screenshots)
      await page.screenshot({
        path: `${screenshots}/${width}-projects.png`,
        animations: "disabled",
      });
    await expect(nested.getByTestId("automatic-session")).toHaveAccessibleName(
      "Started by another session",
    );
    await filters.click();
    await agent.selectOption("");
    await page.keyboard.press("Escape");
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await filters.click();
    await agent.selectOption("pi");
    await page.keyboard.press("Escape");
    await searchSessions(page, "discounts");
    await expect(project).toHaveCount(0);
    await searchSessions(page, "delivery");
    await expect(nested).toContainText("Check delivery rates");
    await searchSessions(page, "");
    await nested.getByTestId("chat-resume-thread").click();
    await expect(page.getByText("The delivery rates match.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("The delivery rates match.", { exact: true })).toBeVisible();
    await openChatHistory(page, "projects");
    await expect(nested.getByTestId("chat-tab")).toHaveCount(1);
    await expect(nested.getByTestId("automatic-session")).toHaveAccessibleName(
      "Started by another session",
    );
    await filters.click();
    await expect(agent).toHaveValue("pi");
    await agent.selectOption("");
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(nested).toContainText("Audit discounts");
    await expect(page.locator("[data-history-id]")).toHaveCount(3);
  });
}

test("live independent sessions have a robot while native subagents remain a count", async ({
  page,
}) => {
  const [parent, worker, sub] = liveRows(["starter", "worker"]);
  const sessions = [
    parent,
    { ...worker, spawned_from_id: parent.id },
    { ...sub, parent_id: parent.id },
  ];
  await mockDemo(page, sessions);
  await page.goto("/chat?project=all&sessionList=show");
  await openChatHistory(page);
  const list = page.getByTestId("chat-session-list");
  await expect(list.getByTestId("chat-history-row")).toHaveCount(1);
  await expect(list.getByTestId("chat-session-subagent-count")).toHaveAccessibleName("1 subagent");
  await expect(list.getByTestId("automatic-session")).toHaveCount(0);
  await list.getByTestId("chat-session-subagents-toggle").click();
  await expect(list.getByTestId("chat-history-row")).toHaveCount(2);
  const robot = list.getByTestId("chat-session-subagents").getByTestId("automatic-session");
  await expect(robot).toHaveAccessibleName("Started by another session");
  await robot.hover();
  await expect(page.getByTestId("action-help-content")).toHaveText("Started by another session");
  await expect(list).not.toContainText(sub.name);
});
