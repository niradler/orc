import { join } from "node:path";
import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { closeChatHistory, openChatHistory, searchSessions, showSessionSection } from "./_chat-ui";
import { openFinalFormStep } from "./_form-ui";
import { API_SECRET, repoRoot } from "./_helpers";

import { liveRows, mockDemo, SEEN_KEY } from "./_session-demo";

const screen = (name: string) => join(repoRoot(), "docs", "public", "screens", name);

const NAMES = ["Alpha newest", "Beta middle", "Gamma oldest"];

/** Reads the visible row order by the session title each row contains. */
async function rowOrder(page: Page, names: string[]): Promise<(string | undefined)[]> {
  const rows = page.getByTestId("chat-session-list").locator(":scope > [data-history-id]");
  return rows.evaluateAll(
    (elements, wanted) =>
      elements.map((el) => wanted.find((name) => el.textContent?.includes(name))),
    names,
  );
}

/** The list freezes its order while hovered/focused; move away so it reflects live recency. */
async function relaxList(page: Page): Promise<void> {
  const size = page.viewportSize() ?? { width: 1440, height: 900 };
  // Sweep to the top header, well outside the session list, so pointerleave fires.
  await page.mouse.move(Math.round(size.width / 2), 6, { steps: 12 });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** Shared route stubs: dev secret, no saved chats, and the live/archive/project payloads. */
async function stubSessionRoutes(
  page: Page,
  sessions: unknown[],
  projects: { id: string; name: string; scope?: string | null; status?: string }[],
): Promise<void> {
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
  }, API_SECRET);
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.fulfill({ json: { threads: [] } }),
  );
  await page.route("**/api/sessions/live?**", (route) =>
    route.fulfill({ json: { sessions, has_more: false } }),
  );
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({ json: { sessions: [], has_more: false } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({ json: { projects, total: projects.length } }),
  );
}

const liveFixture = (
  now: number,
  index: number,
  name: string,
  projectId: string | null,
  agoMinutes: number,
) => ({
  id: `live-${index}`,
  session_id: `runtime-${index}`,
  name,
  agent: "codex",
  status: "stopped",
  cwd: "/fixture/group",
  host: null,
  project_id: projectId,
  task_id: null,
  task: null,
  created_at: new Date(now - 60 * 60_000).toISOString(),
  last_activity_at: new Date(now - agoMinutes * 60_000).toISOString(),
});

for (const width of [1440, 390]) {
  test(`opening a session keeps its recency place; sending a message moves it up at ${width}px`, async ({
    page,
  }) => {
    const now = Date.now();
    const minute = 60_000;
    const ago = [1, 5, 10];
    const sessions = NAMES.map((name, index) => ({
      id: `live-${index}`,
      session_id: `runtime-${index}`,
      name,
      agent: "codex",
      status: "stopped",
      cwd: "/fixture/recency",
      host: null,
      project_id: null,
      task_id: null,
      task: null,
      created_at: new Date(now - 60 * minute).toISOString(),
      last_activity_at: new Date(now - ago[index] * minute).toISOString(),
    }));
    const gamma = sessions[2];
    const resumedId = "60000000-0000-4000-8000-000000000001";
    // The fixed contract: resume carries the conversation's last activity, not the open time.
    const resumed: ChatThread = {
      id: resumedId,
      title: gamma.name,
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      cwd: gamma.cwd,
      host: null,
      runtimeId: gamma.session_id,
      sourceId: gamma.id,
      backend: "codex-cli",
      updatedAt: now - 10 * minute,
      messages: [
        { id: "gamma-q", role: "user", content: "Old question", timestamp: now - 10 * minute },
        { id: "gamma-a", role: "assistant", content: "Old answer", timestamp: now - 10 * minute },
      ],
    };
    await page.addInitScript(
      ({ secret, thread }) => {
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
        const original = window.fetch.bind(window);
        const encoder = new TextEncoder();
        window.fetch = async (input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            location.href,
          );
          if (url.pathname !== "/api/chat/stream") return original(input, init);
          return new Response(
            new ReadableStream({
              start(controller) {
                const emit = (event: unknown) =>
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
                emit({ type: "thread", thread: { ...thread, updatedAt: Date.now() }, runId: "r" });
                emit({ type: "text", data: "Moved up." });
                emit({ type: "done" });
                controller.close();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        };
      },
      { secret: API_SECRET, thread: resumed },
    );
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { threads: [] } })
        : route.fulfill({ json: resumed }),
    );
    // A finished turn re-reads the stored thread, so the fixture has to persist the
    // sent turn; otherwise the read reverts the new message and the bumped recency.
    let sent = false;
    const persisted = (): ChatThread => ({
      ...resumed,
      updatedAt: sent ? Date.now() : resumed.updatedAt,
      messages: sent
        ? [
            ...resumed.messages,
            {
              id: "gamma-sent-q",
              role: "user",
              content: "Move this session up",
              timestamp: Date.now(),
            },
            {
              id: "gamma-sent-a",
              role: "assistant",
              content: "Moved up.",
              timestamp: Date.now(),
            },
          ]
        : resumed.messages,
    });
    await page.route(`**/api/chat/threads/${resumedId}{,?window=tail*}`, (route) =>
      route.fulfill({ json: persisted() }),
    );
    await page.route(`**/api/chat/threads/${resumedId}/live`, (route) =>
      route.fulfill({ status: 204 }),
    );
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({ json: { sessions, has_more: false } }),
    );
    await page.route("**/api/sessions/archive?**", (route) =>
      route.fulfill({ json: { sessions: [], has_more: false } }),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tasks?chat=full");
    await openChatHistory(page);
    await relaxList(page);
    await expect
      .poll(() => rowOrder(page, NAMES))
      .toEqual(["Alpha newest", "Beta middle", "Gamma oldest"]);

    // Open the oldest session: it must keep its place, not jump to the top.
    await page
      .getByTestId("chat-session-list")
      .locator('[data-history-id="native:live-2"]')
      .getByTestId("chat-resume-live")
      .click();
    await expect(page.getByTestId("chat-message-content").last()).toContainText("Old answer");
    await relaxList(page);
    await openChatHistory(page);
    await relaxList(page);
    await expect
      .poll(() => rowOrder(page, NAMES))
      .toEqual(["Alpha newest", "Beta middle", "Gamma oldest"]);

    // Sending a message is what moves the conversation to the top.
    await closeChatHistory(page);
    await page.getByTestId("chat-input").click();
    await page.getByTestId("chat-input").fill("Move this session up");
    sent = true;
    await expect(page.getByTestId("chat-send-button")).toBeEnabled();
    await page.getByTestId("chat-send-button").click();
    await relaxList(page);
    await openChatHistory(page);
    await relaxList(page);
    await expect
      .poll(() => rowOrder(page, NAMES))
      .toEqual(["Gamma oldest", "Alpha newest", "Beta middle"]);
  });
}

test("Projects groups sessions by project and Recents stays a single descending list", async ({
  page,
}) => {
  const now = Date.now();
  const minute = 60_000;
  const titles = ["Shop checkout", "Billing API", "Loose scratch", "Shop cart"];
  const sessions = [
    { name: "Shop checkout", project_id: "proj-shop", ago: 1 },
    { name: "Shop cart", project_id: "proj-shop", ago: 4 },
    { name: "Billing API", project_id: "proj-billing", ago: 2 },
    { name: "Loose scratch", project_id: null, ago: 3 },
  ].map((session, index) => ({
    id: `live-${index}`,
    session_id: `runtime-${index}`,
    name: session.name,
    agent: "codex",
    status: "stopped",
    cwd: "/fixture/group",
    host: null,
    project_id: session.project_id,
    task_id: null,
    task: null,
    created_at: new Date(now - 60 * minute).toISOString(),
    last_activity_at: new Date(now - session.ago * minute).toISOString(),
  }));
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
  }, API_SECRET);
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.fulfill({ json: { threads: [] } }),
  );
  await page.route("**/api/sessions/live?**", (route) =>
    route.fulfill({ json: { sessions, has_more: false } }),
  );
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({ json: { sessions: [], has_more: false } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        projects: [
          { id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" },
          { id: "proj-billing", name: "Billing", scope: "/fixture/billing", status: "active" },
        ],
        total: 2,
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tasks?chat=full");
  await openChatHistory(page);
  await relaxList(page);

  // Recents is one descending list across projects.
  await expect
    .poll(() => rowOrder(page, titles))
    .toEqual(["Shop checkout", "Billing API", "Loose scratch", "Shop cart"]);

  // Projects groups by project; expanding reveals only that project's sessions.
  await showSessionSection(page, "projects");
  const projectList = page.getByTestId("session-project-list");
  await expect(projectList.getByTestId("session-project-proj-shop")).toContainText("Shop");
  await expect(projectList.getByTestId("session-project-proj-shop")).toContainText("2");
  await expect(projectList.getByTestId("session-project-proj-billing")).toContainText("1");
  await expect(projectList.getByTestId("session-project-unassigned")).toHaveCount(0);
  await expect(projectList.getByTestId("session-folder-group")).toContainText("1");
  await projectList
    .getByTestId("session-project-proj-shop")
    .getByTestId("session-project-toggle")
    .click();
  const shop = projectList.getByTestId("session-project-proj-shop");
  await expect(shop.locator("[data-history-id]")).toHaveCount(2);
  await expect(shop).toContainText("Shop checkout");
  await expect(shop).toContainText("Shop cart");
  await expect(shop).not.toContainText("Billing API");
});

for (const width of [1440, 390]) {
  test(`capture session view screenshots at ${width}px`, async ({ page }) => {
    test.skip(process.env.ORC_CAPTURE_SESSION_SCREENS !== "1", "docs capture");
    const now = Date.now();
    const minute = 60_000;
    const demo = [
      {
        name: "Redesign the checkout flow",
        project_id: "proj-shop",
        ago: 2,
        status: "running",
        waiting: false,
      },
      {
        name: "Round cart totals to cents",
        project_id: "proj-shop",
        ago: 18,
        status: "stopped",
        waiting: false,
      },
      {
        name: "Fix the payments webhook",
        project_id: "proj-shop",
        ago: 55,
        status: "running",
        waiting: true,
      },
      {
        name: "Upgrade the billing SDK",
        project_id: "proj-billing",
        ago: 8,
        status: "running",
        waiting: false,
      },
      {
        name: "Reconcile invoice exports",
        project_id: "proj-billing",
        ago: 90,
        status: "stopped",
        waiting: false,
      },
      {
        name: "Scratch: explore rate limits",
        project_id: null,
        ago: 35,
        status: "stopped",
        waiting: false,
      },
    ].map((session, index) => ({
      id: `live-${index}`,
      session_id: `runtime-${index}`,
      name: session.name,
      agent: index % 2 ? "codex" : "claude",
      status: session.status,
      waiting_for_human: session.waiting,
      cwd: "/workspace/acme-shop",
      host: "build-west",
      model: "claude-opus-5-5",
      permission_mode: "acceptEdits",
      project_id: session.project_id,
      task_id: null,
      task: null,
      created_at: new Date(now - 240 * minute).toISOString(),
      last_activity_at: new Date(now - session.ago * minute).toISOString(),
    }));
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      localStorage.setItem("orc_chat_history_section_v2", "recents");
    }, API_SECRET);
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
      route.fulfill({ json: { threads: [] } }),
    );
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({ json: { sessions: demo, has_more: false } }),
    );
    await page.route("**/api/sessions/archive?**", (route) =>
      route.fulfill({ json: { sessions: [], has_more: false } }),
    );
    await page.route(/\/api\/projects(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          projects: [
            { id: "proj-shop", name: "Acme Shop", scope: "/fixture/shop", status: "active" },
            {
              id: "proj-billing",
              name: "Billing API",
              scope: "/fixture/billing",
              status: "active",
            },
          ],
          total: 2,
        },
      }),
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tasks?chat=full");
    await openChatHistory(page);
    await expect(page.getByTestId("chat-session-list").locator("[data-history-id]")).toHaveCount(6);
    const suffix = width === 1440 ? "desktop" : "phone";
    const dir = process.env.ORC_SCREENSHOT_DIR;
    const shot = dir ? (name: string) => join(dir, name) : screen;
    await expect(page.getByTestId("chat-session-list")).toContainText("Acme Shop");
    const area = width === 1440 ? page.getByTestId("chat-session-sidebar") : page;
    await (dir ? area : page).screenshot({
      path: shot(`session-recents-${suffix}.png`),
      animations: "disabled",
    });
    if (dir) {
      const row = page.locator('[data-history-id="native:live-0"]');
      await row.getByTestId("chat-session-details").click();
      const details = page.getByTestId("session-history-details");
      await expect(details).toBeVisible();
      await expect(details).toContainText("Opus 5.5");
      await expect(details).toContainText("Allow edits");
      await expect(details).toContainText("build-west");
      const clip = width === 1440 ? { x: 0, y: 49, width: 408, height: 640 } : undefined;
      await page.screenshot({ path: shot(`provider-${suffix}.png`), clip, animations: "disabled" });
      await page.keyboard.press("Escape");
      await row.getByTestId("chat-session-actions").click();
      await expect(details).toBeVisible();
      await expect(page.getByTestId("rename-session")).toBeVisible();
      await page.screenshot({ path: shot(`menu-${suffix}.png`), clip, animations: "disabled" });
      await page.keyboard.press("Escape");
    }
    await showSessionSection(page, "projects");
    const projectList = page.getByTestId("session-project-list");
    await projectList
      .getByTestId("session-project-proj-shop")
      .getByTestId("session-project-toggle")
      .click();
    await expect(
      projectList.getByTestId("session-project-proj-shop").locator("[data-history-id]"),
    ).toHaveCount(3);
    await (dir ? area : page).screenshot({
      path: shot(`session-projects-${suffix}.png`),
      animations: "disabled",
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test("sessions in archived projects stay reachable in the Projects view", async ({ page }) => {
  const now = Date.now();
  const sessions = [
    liveFixture(now, 0, "Active shop work", "proj-shop", 1),
    liveFixture(now, 1, "Old archived work", "proj-old", 2),
  ];
  await stubSessionRoutes(page, sessions, [
    { id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" },
    { id: "proj-old", name: "Old Project", scope: "/fixture/old", status: "archived" },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tasks?chat=full");
  await openChatHistory(page);
  await relaxList(page);
  await showSessionSection(page, "projects");
  const projectList = page.getByTestId("session-project-list");
  await expect(projectList.getByTestId("session-project-proj-shop")).toContainText("Shop");
  await expect(projectList.getByTestId("session-project-proj-old")).toContainText("Old Project");
  await projectList
    .getByTestId("session-project-proj-old")
    .getByTestId("session-project-toggle")
    .click();
  await expect(projectList.getByTestId("session-project-proj-old")).toContainText(
    "Old archived work",
  );
});

test("the Projects view follows the selected project scope", async ({ page }) => {
  const now = Date.now();
  const sessions = [
    liveFixture(now, 0, "Shop work", "proj-shop", 1),
    liveFixture(now, 1, "Billing work", "proj-billing", 2),
  ];
  await stubSessionRoutes(page, sessions, [
    { id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" },
    { id: "proj-billing", name: "Billing", scope: "/fixture/billing", status: "active" },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tasks?chat=full&project=proj-shop");
  await openChatHistory(page);
  await relaxList(page);
  await showSessionSection(page, "projects");
  const projectList = page.getByTestId("session-project-list");
  await expect(projectList.getByTestId("session-project-proj-shop")).toContainText("Shop");
  await expect(projectList.getByTestId("session-project-proj-billing")).toHaveCount(0);
  await expect(projectList.getByTestId("session-project-unassigned")).toHaveCount(0);
  await searchSessions(page, "Billing");
  await expect(projectList.getByTestId("session-project-toggle")).toHaveCount(0);
  await searchSessions(page, "/fixture/shop");
  await expect(projectList).toContainText("Shop work");
});

test("the chosen session section persists across reloads", async ({ page }) => {
  const now = Date.now();

  await stubSessionRoutes(
    page,
    [liveFixture(now, 0, "Shop work", "proj-shop", 1)],
    [{ id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" }],
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tasks?chat=full");
  await expect(page.getByTestId("chat-session-filters")).toHaveAttribute("data-section", "recents");
  await showSessionSection(page, "projects");
  const toggle = page
    .getByTestId("session-project-proj-shop")
    .getByTestId("session-project-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("chat-session-filters")).toHaveAttribute(
    "data-section",
    "projects",
  );
  await expect(page.getByTestId("session-project-list")).toBeVisible();
});

test("the per-project new-session button starts a chat in that project", async ({ page }) => {
  const now = Date.now();
  await stubSessionRoutes(
    page,
    [liveFixture(now, 0, "Shop work", "proj-shop", 1)],
    [{ id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" }],
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tasks?chat=full");
  await openChatHistory(page);
  await relaxList(page);
  await showSessionSection(page, "projects");
  const group = page.getByTestId("session-project-list").getByTestId("session-project-proj-shop");
  await group.hover();
  await group.getByTestId("session-project-new").click();
  await expect(page.getByTestId("session-project-breadcrumb").filter({ visible: true })).toHaveText(
    "Shop",
  );
});

for (const width of [1440, 390]) {
  test(`unassigned sessions group by folder and a folder becomes a project at ${width}px`, async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const shop = { id: "proj-shop", name: "Shop", scope: "/fixture/shop", status: "active" };
    const sessions = [
      { ...liveFixture(now, 0, "Shop work", "proj-shop", 1), cwd: "/fixture/shop" },
      { ...liveFixture(now, 1, "Scratch idea", null, 2), cwd: "/fixture/scratch" },
      { ...liveFixture(now, 2, "SFT run", null, 3), cwd: "/fixture/nebius-sft" },
      { ...liveFixture(now, 3, "SFT eval", null, 4), cwd: "/fixture/nebius-sft" },
    ];
    let projects = [shop];
    let created: unknown = null;
    await stubSessionRoutes(page, sessions, projects);
    await page.route(/\/api\/projects(\?.*)?$/, (route) => {
      if (route.request().method() !== "POST")
        return route.fulfill({ json: { projects, total: projects.length } });
      created = route.request().postDataJSON();
      const project = {
        id: "proj-sft",
        name: "nebius-sft",
        scope: "/fixture/nebius-sft",
        status: "active",
      };
      projects = [shop, project];
      return route.fulfill({ status: 201, json: project });
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tasks?chat=full");
    await openChatHistory(page);
    await relaxList(page);
    await showSessionSection(page, "projects");
    const list = page.getByTestId("session-project-list");
    const folders = list.getByTestId("session-folder-group");
    await expect(folders).toHaveCount(2);
    const sft = folders.filter({ hasText: "nebius-sft" });
    await expect(sft).toContainText("2");
    await expect(sft.getByTestId("session-project-toggle")).toHaveAttribute(
      "title",
      "/fixture/nebius-sft",
    );
    await sft.getByTestId("session-project-toggle").click();
    await expect(sft).toContainText("SFT run");
    await expect(sft).not.toContainText("Scratch idea");
    await page.screenshot({ path: testInfo.outputPath(`folder-groups-${width}.png`) });

    await sft.getByTestId("session-folder-adopt").click();
    // #402: adopt opens the prefilled New project dialog instead of posting directly.
    const dialog = page.getByTestId("form-dialog");
    await expect(dialog.getByTestId("project-name-input")).toHaveValue("nebius-sft");
    await openFinalFormStep(page);
    await dialog.getByTestId("project-submit").click();
    await expect
      .poll(() => created)
      .toMatchObject({ name: "nebius-sft", scope: "/fixture/nebius-sft" });
    await expect(folders).toHaveCount(1);
    const adopted = list.getByTestId("session-project-proj-sft");
    await expect(adopted).toContainText("SFT run");
    await expect(adopted).toContainText("SFT eval");
    await page.screenshot({ path: testInfo.outputPath(`folder-adopted-${width}.png`) });
  });
}

for (const width of [1440, 390])
  test(`mixed groups at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const now = Date.now();
    const projects = Array.from({ length: 30 }, (_, i) => ({
      id: `p${i}`,
      name: i === 28 ? "Orchard" : `Studio ${String(i).padStart(2, "0")}`,
      scope: `/work/p${i}`,
      status: "active",
    }));
    const sessions = Array.from({ length: 109 }, (_, i) =>
      Array.from({ length: i < 2 ? 55 : 3 }, (_, j) => ({
        ...liveFixture(
          now,
          i * 100 + j,
          `Review batch ${i} item ${j}`,
          i < 29 ? `p${i}` : null,
          i + j + 1,
        ),
        cwd:
          i === 108
            ? null
            : i < 29
              ? `/work/p${i}`
              : i === 29
                ? "/east/tmp"
                : i === 107
                  ? "/west/tmp"
                  : `/work/site-${i}`,
        status:
          j === 0 && i === 2
            ? "error"
            : j === 0 && (i < 9 || i === 29 || i === 30)
              ? "running"
              : "stopped",
        waiting_for_human: j === 0 && ((i < 9 && i !== 2) || i === 29),
        spawned_from_id: i === 8 && j === 0 ? "live-801" : null,
      })),
    ).flat();
    await stubSessionRoutes(page, sessions, projects);
    // A failure from before the first visit counts as seen, so this client visited earlier.
    await page.addInitScript(
      ([key, since]) => localStorage.setItem(key, JSON.stringify({ since, seen: {} })),
      [SEEN_KEY, now - 4 * 60_000] as const,
    );
    await page.goto("/chat?sessionList=show&project=all");
    await showSessionSection(page, "projects");
    const list = page.getByTestId("session-project-list");
    const headings = list.getByTestId("session-project-toggle");
    await expect(list.getByTestId("session-project-p0")).toBeVisible();
    await expect(headings).toHaveCount(6);
    const more = list.getByTestId("session-groups-more");
    await expect(more).toContainText("104");
    await expect(more).toContainText("4 need you");
    await more.click();
    await expect(headings).toHaveCount(12);
    await expect(more).toContainText("98");
    await expect(headings.nth(10)).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expect(headings.nth(9)).toContainText("east/tmp");
    await expect(headings.nth(10)).toContainText("site-30");
    await headings.first().click();
    await headings.nth(1).click();
    const rows = list.locator("[data-history-id]");
    await expect(rows).toHaveCount(100);
    await list.getByTestId("session-group-more").first().click();
    await expect(rows).toHaveCount(105);
    const scrollTop = () =>
      list.evaluate((el) => {
        for (let at = el.parentElement; at; at = at.parentElement)
          if (getComputedStyle(at).overflowY === "auto") return at.scrollTop;
        return 0;
      });
    const before = await scrollTop();
    expect(before).toBeGreaterThan(0);
    await searchSessions(page, "Review batch");
    await expect(headings).toHaveCount(6);
    await expect(rows).toHaveCount(0);
    await more.click();
    await expect(headings).toHaveCount(12);
    await more.click();
    await expect(headings).toHaveCount(18);
    await expect(more).toContainText("91");
    await searchSessions(page, "Orchard");
    await expect(headings).toHaveCount(1);
    await expect(rows).toHaveCount(3);
    await expect(list.getByText("Orchard")).toBeVisible();
    await expect(page.getByRole("button", { name: /^\d+ needs? you$/ })).toHaveCount(0);
    await searchSessions(page, "Review batch 8 item 0");
    await expect(headings).toHaveCount(1);
    await expect(list).toContainText("Review batch 8 item 1");
    await list.getByTestId("chat-session-subagents-toggle").click();
    await expect(list).toContainText("Review batch 8 item 0");
    await searchSessions(page, "/west/tmp");
    await expect(headings).toHaveCount(1);
    await expect(headings).toContainText("west/tmp");
    await expect(rows).toHaveCount(3);
    await searchSessions(page, "Unassigned");
    await expect(list.getByTestId("session-project-unassigned")).toBeVisible();
    await searchSessions(page, "no matching entry");
    await expect(headings).toHaveCount(0);
    await searchSessions(page, "");
    await expect(headings).toHaveCount(12);
    await expect(rows).toHaveCount(105);
    expect(await scrollTop()).toBe(before);
    await list.getByTestId("session-groups-less").click();
    await expect(headings).toHaveCount(6);
    await expect(rows).toHaveCount(105);
    projects[28].name = "Cedar";
    await page.reload();
    await expect(headings).toHaveCount(6);
    await expect(rows).toHaveCount(100);
    await searchSessions(page, "Orchard");
    await expect(headings).toHaveCount(0);
    await searchSessions(page, "Cedar");
    await expect(rows).toHaveCount(3);
    await searchSessions(page, "Studio 29");
    await expect(headings).toHaveCount(1);
    await expect(rows).toHaveCount(0);
  });

test("group updates keep focus and apply the next order on refresh", async ({ page }) => {
  const sessions = liveRows([]);
  for (const [i, row] of sessions.entries()) {
    row.cwd = `/work/job-${i}`;
    row.status = "stopped";
    row.waiting_for_human = false;
  }
  const events = await mockDemo(page, sessions);
  await page.goto("/chat?sessionList=show&project=all");
  await showSessionSection(page, "projects");
  const headings = page.getByTestId("session-project-toggle");
  await expect(headings).toHaveCount(6);
  const first = await headings.first().innerText();
  const focused = headings.nth(2);
  await page.keyboard.press("Tab");
  await focused.focus();
  await focused.hover();
  const before = await focused.innerText();
  const top = (await focused.boundingBox())?.y;
  const changed = sessions[8];
  if (!changed) throw new Error("Missing oldest session");
  changed.status = "running";
  changed.waiting_for_human = true;
  changed.last_activity_at = new Date().toISOString();
  await events.push();
  await expect(page.getByTestId("session-groups-more")).toContainText("1 needs you");
  await expect(focused).toBeFocused();
  expect(await focused.innerText()).toBe(before);
  expect((await focused.boundingBox())?.y).toBe(top);
  expect(await headings.first().innerText()).toBe(first);
  await page.getByTestId("stable-order-pill").click();
  await expect(headings.first()).toContainText("job-8");
  changed.status = "stopped";
  changed.waiting_for_human = false;
  await events.push();
  await expect(headings.first()).not.toContainText("Needs you");
  await page.goto("/chat?sessionList=show&project=all&sessionView=demo-live-7");
  await expect(headings.first()).toContainText("job-7");
  await expect(headings.first()).toHaveAttribute("aria-expanded", "true");
  await searchSessions(page, "job-6");
  await expect(headings).toHaveCount(1);
  await page.getByTestId("chat-session-filters").click();
  await page.getByTestId("session-filter-needs-you").click();
  await page.keyboard.press("Escape");
  await expect(headings).toHaveCount(0);
  await page.getByTestId("chat-session-filters").click();
  await page.getByTestId("session-filter-all").click();
  await page.keyboard.press("Escape");
  await page.getByTestId("chat-resume-live").click();
  await expect.poll(() => events.resumed).toContain("demo-live-6");
});
