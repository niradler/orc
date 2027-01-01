import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import {
  browseWorkspace,
  chooseChatModel,
  chooseWorkspaceHost,
  closeWorkspaceFolder,
  openChatSettings,
  openWorkspaceFolder,
  searchSessions,
  settingsSection,
  setWorkspaceWorktree,
  showSessionSection,
} from "./_chat-ui";
import { API_SECRET } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
const defaults = ChatSettingsSchema.parse({});
const artifacts = resolve(process.cwd(), "../../.claude/validation/chat");
mkdirSync(artifacts, { recursive: true });
test.beforeEach(async ({ page, request }) => {
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await request.patch("/api/settings", { headers, data: { chat: defaults } });
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
});
test.afterEach(async ({ request }) => {
  await request.patch("/api/settings", { headers, data: { chat: defaults } });
});
async function openChat(page: import("@playwright/test").Page) {
  await page.goto("/?chat=open");
  await expect(page.getByTestId("chat-input")).toBeEnabled();
}

async function workspaceFixture(page: import("@playwright/test").Page, hosts = ["lab"]) {
  await page.route("**/api/ssh", (route) =>
    route.fulfill({ json: { host: null, hosts, supported: true } }),
  );
  await page.route("**/api/git/worktrees?**", (route) => {
    const cwd = new URL(route.request().url()).searchParams.get("cwd") ?? "";
    return route.fulfill({
      json: { root: cwd, worktrees: [{ path: cwd, branch: "refs/heads/main", main: true }] },
    });
  });
  await page.route("**/api/git/branches?**", (route) => {
    const cwd = new URL(route.request().url()).searchParams.get("cwd") ?? "";
    return route.fulfill({
      json: {
        root: cwd,
        current: "main",
        default_branch: "origin/main",
        local: ["main"],
        remote: ["origin/main"],
      },
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      "orc_folder_history",
      JSON.stringify({
        local: {
          last: "/local/projects/a-long-project-name/packages/application",
          recent: ["/local/projects/a-long-project-name/packages/application", "/local/older"],
        },
        "ssh:lab": { last: "/remote/current", recent: ["/remote/current", "/remote/older"] },
      }),
    );
  });
}

for (const width of [1440, 390]) {
  test(`@sanity CLI folder opens a fresh local chat at ${width}px`, async ({ page }) => {
    await workspaceFixture(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/chat");
    const input = page.getByTestId("chat-input");
    await input.fill("Keep this earlier draft");
    await expect(input).toHaveValue("Keep this earlier draft");
    await page.screenshot({ path: resolve(artifacts, `before-${width}.png`) });
    const cwd = "/local/projects/Docs #1 & QA";
    const sends: Record<string, unknown>[] = [];
    await page.route("**/api/chat/stream", (route) => {
      sends.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { error: "Captured folder launch" } });
    });
    await page.goto("about:blank");
    await page.goto(`/chat#cwd=${encodeURIComponent(cwd)}`);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await expect(page.getByTestId("chat-workspace-folder")).toHaveAttribute(
      "title",
      new RegExp(cwd),
    );
    await expect(page).toHaveURL((url) => url.pathname === "/chat" && !url.hash);
    expect(sends).toEqual([]);
    if (width === 390) await openWorkspaceFolder(page);
    await page.screenshot({ path: resolve(artifacts, `after-${width}.png`) });
    if (width === 390) await closeWorkspaceFolder(page);
    await input.fill("Use this folder");
    await page.getByTestId("chat-send-button").click();
    await expect.poll(() => sends[0]?.workspace).toEqual({ cwd, host: null, worktree: false });
    expect(sends[0]).not.toHaveProperty("threadId");
  });

  test(`workspace folder chip names the project and exposes a copyable full path at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await workspaceFixture(page);
    await page.setViewportSize({ width, height: 900 });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openChat(page);
    const chip = page.getByTestId("chat-workspace-folder");
    const fullPath = "/local/projects/a-long-project-name/packages/application";
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText("application");
    await expect(chip).toHaveAttribute("title", `Local: ${fullPath}`);
    await expect(chip).toHaveAccessibleName(new RegExp(fullPath));
    const chipBounds = await chip.boundingBox();
    expect(chipBounds && chipBounds.x >= 0 && chipBounds.x + chipBounds.width <= width).toBe(true);
    for (const theme of ["dark", "light"]) {
      await request.patch("/api/settings", { headers, data: { theme } });
      await page.reload();
      await chip.click();
      const details = page.getByTestId("chat-workspace-folder-picker");
      await expect(details).toBeVisible();
      await expect(page.getByTestId("chat-workspace-full-path")).toHaveText(fullPath);
      await page.getByTestId("chat-workspace-copy-path").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fullPath);
      await expect(page.getByTestId("chat-workspace-copy-path")).toHaveAttribute(
        "aria-label",
        "Folder path copied",
      );
      const bounds = await details.boundingBox();
      expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`workspace-path-${theme}-${width}.png`) });
      await page.keyboard.press("Escape");
      await expect(details).toBeHidden();
      await expect(chip).toBeFocused();
    }
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("chat-workspace-folder-picker")).toBeVisible();
    await expect(page.getByTestId("chat-workspace-copy-path")).toBeFocused();
  });
}

test("the chosen folder decides a new chat's project, not the header selection", async ({
  page,
}) => {
  await workspaceFixture(page);
  await page.route(/\/api\/projects(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        projects: [
          {
            id: "proj-app",
            name: "app",
            scope: "/local/projects/a-long-project-name",
            status: "active",
          },
          { id: "proj-other", name: "other", scope: "/local/other", status: "active" },
        ],
        total: 2,
      },
    }),
  );
  const launches: Record<string, unknown>[] = [];
  await page.route("**/api/chat/stream", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    launches.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "Captured project launch" } });
  });
  await page.goto("/?chat=open&project=proj-other");
  await expect(page.getByTestId("chat-input")).toBeEnabled();
  const chip = page.getByTestId("chat-workspace-folder");
  // The project selection seeds its folder first; choosing a recent folder
  // maps that folder back to its own project.
  await expect(chip).toHaveText("other");
  await openWorkspaceFolder(page);
  await page
    .getByTestId("chat-workspace-recent-option")
    .filter({ hasText: "/local/projects/a-long-project-name/packages/application" })
    .click();
  await expect(chip).toHaveText("application");
  await page.getByTestId("chat-input").fill("Mapped folder");
  await page.getByTestId("chat-send-button").click();
  await expect.poll(() => launches[0]?.projectId).toBe("proj-app");

  await page.getByTestId("chat-input").fill("Unmapped folder");
  await openWorkspaceFolder(page);
  await page
    .getByTestId("chat-workspace-recent-option")
    .filter({ hasText: "/local/older" })
    .click();
  await page.getByTestId("chat-send-button").click();
  await expect.poll(() => launches.length).toBe(2);
  expect(launches[1]).toMatchObject({ workspace: { cwd: "/local/older" } });
  expect(launches[1]).not.toHaveProperty("projectId");
});

test("an unset workspace shows and copies the resolved default folder", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/ssh", (route) =>
    route.fulfill({ json: { host: null, hosts: [], supported: true } }),
  );
  await page.route("**/api/terminals/browse?**", (route) => {
    requests++;
    return route.fulfill({
      json: { host: null, path: "C:\\Users\\Nir", parent: "C:\\Users", directories: [] },
    });
  });
  await page.addInitScript(() => localStorage.removeItem("orc_folder_history"));
  await openChat(page);
  await expect(page.getByTestId("chat-workspace-folder")).toHaveText("Nir");
  await expect(page.getByTestId("chat-workspace-folder")).toHaveAttribute(
    "title",
    "Local: C:\\Users\\Nir",
  );
  await page.getByTestId("chat-workspace-folder").click();
  await expect(page.getByTestId("chat-workspace-full-path")).toHaveText("C:\\Users\\Nir");
  await expect(page.getByTestId("chat-workspace-copy-path")).toBeEnabled();
  await browseWorkspace(page);
  await expect(page.getByTestId("remote-folder-pick")).toBeEnabled();
  expect(requests).toBe(1);
  await page.getByTestId("remote-folder-refresh").click();
  await expect.poll(() => requests).toBe(2);
});

test("workspace chips stay inside the composer and preserve draft and host-scoped selections", async ({
  page,
  request,
}, testInfo) => {
  await workspaceFixture(page);
  await request.patch("/api/settings", {
    headers,
    data: { chat: { ...defaults, model: "fixture-extra-long-model-name-for-compact-composer" } },
  });
  await openChat(page);
  const composer = page.getByTestId("chat-composer-box");
  const workspace = composer.getByTestId("chat-workspace");
  const folder = workspace.getByTestId("chat-workspace-folder");
  const branch = workspace.getByTestId("chat-workspace-branch");
  await expect(workspace).toBeVisible();
  await expect(composer.getByTestId("chat-agent-model-button")).toBeVisible();
  await page.getByTestId("chat-input").fill("Keep this unsent draft while choosing a workspace");
  await expect(page.getByTestId("chat-workspace-cwd")).toBeHidden();
  await expect(branch).toHaveText("main");
  await expect(branch).toHaveAttribute("data-worktree", "false");
  await setWorkspaceWorktree(page, true);
  await expect(branch).toHaveText("New worktree from main");

  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const chip of [folder, branch, composer.getByTestId("chat-agent-model-button")]) {
      await expect(chip).toBeVisible();
      const bounds = await chip.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width).toBe(true);
      if (width < 640) expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
    await openWorkspaceFolder(page);
    await expect(page.getByTestId("chat-workspace-host-option").first()).toBeHidden();
    await page.getByTestId("chat-workspace-host").click();
    await expect(page.getByTestId("chat-workspace-host-option")).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath(`workspace-host-${width}.png`) });
    await page.getByTestId("chat-workspace-host-option").filter({ hasText: "lab" }).click();
    await expect(folder).toHaveAttribute(
      "title",
      `lab: ${width === 1440 ? "/remote/current" : "/remote/older"}`,
    );
    await expect(folder).toContainText("lab");
    const recent = page.getByTestId("chat-workspace-recent-option");
    await expect(recent).toContainText(
      width === 1440 ? ["/remote/current", "/remote/older"] : ["/remote/older", "/remote/current"],
    );
    await page.screenshot({ path: testInfo.outputPath(`workspace-recent-${width}.png`) });
    await recent.filter({ hasText: "/remote/older" }).click();
    await expect(page.getByTestId("chat-workspace-folder-picker")).toBeHidden();
    await expect(folder).toHaveAttribute("title", "lab: /remote/older");
    await chooseWorkspaceHost(page, "Local");
    await expect(folder).toHaveAttribute(
      "title",
      "Local: /local/projects/a-long-project-name/packages/application",
    );
    await expect(branch).toHaveAttribute("data-worktree", "true");
    await expect(page.getByTestId("chat-input")).toHaveValue(
      "Keep this unsent draft while choosing a workspace",
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath(`workspace-toolbar-${width}.png`) });
  }
  await openWorkspaceFolder(page);
  await expect(page.getByTestId("chat-workspace-cwd")).toBeHidden();
  await page.getByTestId("chat-workspace-full-path").click();
  await page.getByTestId("chat-workspace-cwd").fill("/local/not-applied-yet");
  await page.keyboard.press("Escape");
  await expect(folder).toHaveAttribute(
    "title",
    "Local: /local/projects/a-long-project-name/packages/application",
  );
  await openWorkspaceFolder(page);
  await expect(page.getByTestId("chat-workspace-cwd")).toHaveValue("/local/not-applied-yet");
  await page.getByTestId("chat-workspace-cwd").fill("");
  await page.getByTestId("chat-workspace-apply").click();
  await expect(branch).toHaveAttribute("data-worktree", "false");
  await branch.click();
  await expect(page.getByTestId("chat-workspace-worktree")).toBeDisabled();
  await expect(page.getByTestId("chat-workspace-worktree")).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await page.keyboard.press("Escape");
  await page.screenshot({ path: testInfo.outputPath("workspace-disabled-320.png") });
  let launch: unknown;
  await page.route("**/api/chat/stream", (route) => {
    launch = route.request().postDataJSON();
    return route.fulfill({ status: 400, json: { error: "Captured default-folder launch" } });
  });
  await page.getByTestId("chat-send-button").click();
  await expect
    .poll(() => launch)
    .toMatchObject({
      workspace: { host: null, cwd: "", worktree: false },
    });
});

test("switching to a host without folder history turns off worktree and preserves the draft", async ({
  page,
}) => {
  await workspaceFixture(page, ["lab", "empty-host"]);
  await page.route("**/api/terminals/browse?host=empty-host", (route) =>
    route.fulfill({
      json: { host: "empty-host", path: "/home/empty-host", parent: "/home", directories: [] },
    }),
  );
  await openChat(page);
  await page.getByTestId("chat-input").fill("Draft for a new execution host");
  const branch = page.getByTestId("chat-workspace-branch");
  await setWorkspaceWorktree(page, true);
  await chooseWorkspaceHost(page, "empty-host");
  await expect(page.getByTestId("chat-workspace-folder")).toHaveAttribute(
    "title",
    "empty-host: /home/empty-host",
  );
  await expect(branch).toHaveAttribute("data-worktree", "false");
  await branch.click();
  await expect(page.getByTestId("chat-workspace-worktree")).toBeDisabled();
  await expect(page.getByTestId("chat-workspace-worktree")).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-input")).toHaveValue("Draft for a new execution host");
  let launch: unknown;
  await page.route("**/api/chat/stream", (route) => {
    launch = route.request().postDataJSON();
    return route.fulfill({ status: 400, json: { error: "Captured default-folder host launch" } });
  });
  await page.getByTestId("chat-send-button").click();
  await expect
    .poll(() => launch)
    .toMatchObject({
      workspace: { host: "empty-host", cwd: "", worktree: false },
    });
});

test("local folder browsing opens the shared dialog and never asks the server for a native one", async ({
  page,
}) => {
  await workspaceFixture(page);
  let nativePicks = 0;
  await page.route("**/api/terminals/pick-folder", (route) => {
    nativePicks++;
    return route.fulfill({ json: { path: null } });
  });
  const browseRequests: string[] = [];
  await page.route("**/api/terminals/browse?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    browseRequests.push(params.get("path") ?? "");
    return route.fulfill({
      json: { host: null, path: "/local/chosen", parent: "/local", directories: [] },
    });
  });
  await openChat(page);
  await page.getByTestId("chat-input").fill("Preserve the draft");
  const folder = page.getByTestId("chat-workspace-folder");
  await browseWorkspace(page);
  await expect(page.getByTestId("remote-folder-browser")).toBeVisible();
  await expect(page.getByTestId("remote-folder-selection")).toHaveValue("/local/chosen");
  await expect.poll(() => browseRequests.length).toBeGreaterThan(0);
  await page.getByTestId("remote-folder-cancel").click();
  await expect(page.getByTestId("remote-folder-browser")).toBeHidden();
  await expect(folder).toHaveAttribute(
    "title",
    "Local: /local/projects/a-long-project-name/packages/application",
  );
  await browseWorkspace(page);
  await page.getByTestId("remote-folder-pick").click();
  await expect(folder).toHaveAttribute("title", "Local: /local/chosen");
  await expect(page.getByTestId("chat-input")).toHaveValue("Preserve the draft");
  expect(nativePicks).toBe(0);
});

test("a remote ORC host browses folders through that server", async ({ page }) => {
  await workspaceFixture(page);
  await page.route("**/api/remote-hosts", (route) =>
    route.fulfill({
      json: {
        hosts: [
          {
            id: "lab1",
            label: "Lab",
            url: "https://lab.example",
            has_token: true,
            header_names: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/remote-hosts/lab1/hosts", (route) =>
    route.fulfill({ json: { host: null, hosts: [] } }),
  );
  const remoteBrowse: string[] = [];
  await page.route("**/api/remote-hosts/lab1/browse?**", (route) => {
    remoteBrowse.push(new URL(route.request().url()).search);
    return route.fulfill({
      json: { host: null, path: "/srv/remote", parent: "/", directories: ["repo"] },
    });
  });
  await openChat(page);
  await page.getByTestId("chat-input").fill("Preserve the remote draft");
  await openWorkspaceFolder(page);
  await page.getByTestId("chat-workspace-host").click();
  const hosts = page.getByRole("menu", { name: "Workspace host" });
  await expect(hosts).toContainText("This server");
  await expect(hosts).toContainText("Remote ORC servers");
  await chooseWorkspaceHost(page, "Remote ORC");
  await browseWorkspace(page);
  await expect(page.getByTestId("remote-folder-browser")).toBeVisible();
  await expect(page.getByTestId("folder-picker-dialog")).toContainText("Folders on Lab");
  await expect.poll(() => remoteBrowse.at(-1)).toBe("?host=");
  await page.getByTestId("remote-folder-name-repo").click();
  await expect(page.getByTestId("remote-folder-selection")).toHaveValue("/srv/remote/repo");
  await page.getByTestId("remote-folder-pick").click();
  await expect(page.getByTestId("chat-workspace-folder")).toHaveAttribute(
    "title",
    "Lab: /srv/remote/repo",
  );
  await expect(page.getByTestId("chat-input")).toHaveValue("Preserve the remote draft");
});
for (const width of [320, 820, 1440]) {
  test(`chat model, saved history and configuration work at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const prompt = `Operator configuration ${width}`;
    await request.patch("/api/settings", {
      headers,
      data: {
        chat: {
          ...defaults,
          system: prompt,
          model: "fixture-default",
          models: [{ agent: "codex", id: "fixture-selected" }],
        },
      },
    });
    await openChat(page);
    await openChatSettings(page, "customize");
    await expect(page.getByTestId("chat-config-dialog")).toContainText(prompt);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({
      path: resolve(artifacts, `${testInfo.project.name}-model-${width}.png`),
    });
    await page.keyboard.press("Escape");
    await chooseChatModel(page, "fixture-selected");
    const marker = `chat-history-${width}-${Date.now()}`;
    const sent = page.waitForRequest((req) => req.url().endsWith("/api/chat/stream"));
    await page.getByTestId("chat-input").fill(`Reply with exactly: ${marker}.`);
    await page.getByTestId("chat-send-button").click();
    expect((await sent).postDataJSON().model).toBe("fixture-selected");
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    await expect(page.getByTestId("chat-message-content").last()).toContainText(marker);
    await expect(page.getByTestId("chat-message-content").first()).toContainText(
      `Reply with exactly: ${marker}.`,
    );
    await page.screenshot({
      path: resolve(artifacts, `${testInfo.project.name}-conversation-${width}.png`),
    });
    await page.reload();
    await expect(page.getByTestId("chat-input")).toBeEnabled();
    await page.getByTestId("chat-sessions-button").click();
    await showSessionSection(page, "recents");
    await searchSessions(page, marker);
    await page.getByTestId("chat-session-select").filter({ hasText: marker }).click();
    await expect(page.getByTestId("chat-sessions-dialog")).toHaveCount(0);
    await expect(page.getByTestId("chat-message-content").last()).toContainText(marker);
    await page.getByTestId("chat-input").fill("Follow up");
    await expect(page.getByTestId("chat-input")).toHaveValue("Follow up");
    const continued = page.waitForRequest((req) => req.url().endsWith("/api/chat/stream"));
    await page.getByTestId("chat-send-button").click();
    expect((await continued).postDataJSON().threadId).toMatch(/^[a-f0-9-]{36}$/);
    await expect(page.getByTestId("chat-message-content").last()).toContainText("Follow up");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
}

test("provider activity is collapsed, readable, safe and retained after completion", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const thread = {
    id: "00000000-0000-4000-8000-000000000001",
    title: "Structured fixture",
    config: defaults,
    cwd: "/fixture",
    host: null,
    backend: "codex-cli",
    runtimeId: "fixture-native",
    sourceId: null,
    messages: [],
    updatedAt: Date.now(),
  };
  const events = [
    { type: "thread", thread, runId: "00000000-0000-4000-8000-000000000002" },
    { type: "thinking", text: "Provider supplied summary" },
    {
      type: "tool_use",
      data: { id: "tool-1", name: "Read workspace", input: '{"project":"fixture"}' },
    },
    {
      type: "tool_result",
      data: {
        toolUseId: "tool-1",
        content: `<img src=x onerror="window.chatXss=true">${"x".repeat(1000)}`,
        isError: false,
      },
    },
    { type: "text", text: "Structured response finished" },
    { type: "done" },
  ];
  await page.route("**/api/chat/stream", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    }),
  );
  await openChat(page);
  await page.getByTestId("chat-input").fill("Show activity");
  await page.getByTestId("chat-send-button").click();
  const fold = page.getByTestId("chat-turn-fold");
  const thinking = page.getByTestId("chat-thinking");
  const tool = page.getByTestId("chat-tool");
  await expect(fold).toHaveCount(1);
  await expect(page.getByTestId("chat-turn-fold-label")).toHaveText(
    /^Worked( for \d+s)? · 1 tool$/,
  );
  await expect(fold).not.toHaveAttribute("open");
  await page.getByTestId("chat-turn-fold-summary").click();
  await expect(thinking).toBeVisible();
  await expect(thinking).not.toHaveAttribute("open");
  await expect(tool).toContainText("Read workspace");
  await expect(tool).not.toContainText("Running");
  await thinking.locator("summary").click();
  await expect(thinking).toContainText("Provider supplied summary");
  await tool.locator("summary").click();
  await expect(tool.locator("pre").last()).toContainText("<img src=x");
  expect(await page.evaluate(() => "chatXss" in window)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("chat defaults save and reload through Settings", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings?settingsSection=agents&agentsTab=chat");
  const aiTitles = page.getByTestId("chat-ai-titles");
  await expect(aiTitles).toBeChecked();
  await aiTitles.uncheck();
  await page.getByTestId("chat-system-prompt").fill("Saved from the mobile settings form");
  await page
    .getByTestId("chat-model-catalog")
    .fill("codex: fixture-settings-model\nclaude: fixture-claude-model");
  await page.getByRole("button", { name: "Manage providers", exact: true }).click();
  await page.getByTestId("provider-select-codex").click();
  await page.getByTestId("provider-model").fill("fixture-settings-model");
  await page.getByTestId("provider-default").selectOption("codex");
  await page.getByTestId("agent-settings-save").click();
  await expect(page.getByTestId("agent-settings-saved")).toBeVisible();
  await settingsSection(page, "agents", { agentsTab: "chat" });
  await expect(page.getByTestId("chat-system-prompt")).toHaveValue(
    "Saved from the mobile settings form",
  );
  await page.getByTestId("chat-settings-save").click();
  await expect(page.getByTestId("chat-settings-feedback")).toContainText("Chat defaults saved");
  await page.reload();
  await expect(aiTitles).not.toBeChecked();
  await expect(page.getByTestId("chat-system-prompt")).toHaveValue(
    "Saved from the mobile settings form",
  );
  await openChat(page);
  await expect(
    page.getByTestId("chat-agent-model-button").filter({ visible: true }),
  ).toHaveAccessibleName("Agent and model: Codex, fixture-settings-model");
});

test("coding-session selection opens native history before sending a continuation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const thread = {
    id: "00000000-0000-4000-8000-000000000011",
    title: "Imported coding work",
    config: defaults,
    cwd: "/fixture/repository",
    host: null,
    backend: "codex-cli",
    runtimeId: "existing-native-session",
    sourceId: "discovered-fixture",
    messages: [
      {
        id: "original-message",
        role: "assistant",
        content: "Earlier native answer",
        timestamp: Date.now(),
        agent: "codex",
      },
    ],
    updatedAt: Date.now(),
  };
  await page.route("**/api/sessions/live?**", (route) =>
    route.fulfill({
      json: {
        sessions: [
          {
            id: "discovered-fixture",
            agent: "codex",
            session_id: "existing-native-session",
            name: "Imported coding work",
            cwd: "/fixture/repository",
            status: "stopped",
            host: null,
          },
        ],
      },
    }),
  );
  await page.route("**/api/chat/threads{,?window=tail*}", async (route) => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toEqual({ sourceSessionId: "discovered-fixture" });
      await route.fulfill({ json: thread });
    } else await route.continue();
  });
  await openChat(page);
  await page.getByTestId("chat-sessions-button").click();
  await showSessionSection(page, "recents");
  await searchSessions(page, "Imported coding work");
  await page.getByTestId("chat-resume-live").filter({ hasText: "Imported coding work" }).click();
  await expect(page.getByTestId("chat-message-content")).toContainText("Earlier native answer");
  await expect(
    page.getByTestId("chat-agent-model-button").filter({ visible: true }),
  ).toHaveAccessibleName(/Codex/);
  await openChatSettings(page);
  await expect(page.getByTestId("chat-config-dialog")).toContainText("/fixture/repository");
});

test("synced sessions can supply missing checkout details before chat resume", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const source = {
    id: "archive-fixture",
    agent: "codex",
    native_id: "existing-native",
    title: "Synced work without checkout metadata",
    revision: 3,
    metadata: { subdirectory: "" },
  };
  const thread = {
    id: "00000000-0000-4000-8000-000000000021",
    title: source.title,
    config: defaults,
    cwd: "/fixture/repository/packages/app",
    host: null,
    backend: "codex-cli",
    runtimeId: source.native_id,
    sourceId: "prepared-live",
    messages: [
      {
        id: "original-message",
        role: "assistant",
        content: "Synced native history",
        timestamp: Date.now(),
        agent: "codex",
      },
    ],
    updatedAt: Date.now(),
  };
  await page.route("**/api/sessions/archive?**", (route) =>
    route.fulfill({ json: { sessions: [source], has_more: false } }),
  );
  await page.route("**/api/sessions/archive/archive-fixture/resume", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 3,
      repository: "https://example.test/fixture.git",
      branch: "main",
      commit: "a".repeat(40),
      subdirectory: "packages/app",
    });
    return route.fulfill({ json: { status: "ready", live_session_id: "prepared-live" } });
  });
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.request().method() === "POST" ? route.fulfill({ json: thread }) : route.continue(),
  );
  await openChat(page);
  await page.getByTestId("chat-sessions-button").click();
  await showSessionSection(page, "recents");
  await searchSessions(page, source.title);
  await page.getByTestId("chat-resume-archive").filter({ hasText: source.title }).click();
  await expect(page.getByTestId("chat-archive-prepare")).toBeDisabled();
  await page.getByTestId("chat-archive-repository").fill("https://example.test/fixture.git");
  await page.getByTestId("chat-archive-branch").fill("main");
  await page.getByTestId("chat-archive-commit").fill("a".repeat(40));
  await page.getByTestId("chat-archive-subdirectory").fill("packages/app");
  await page.getByTestId("chat-archive-prepare").click();
  await expect(page.getByTestId("chat-message-content")).toContainText("Synced native history");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a local Goal does not reject an ordinary message after switching to SSH", async ({
  page,
}) => {
  await workspaceFixture(page);
  const sends: Record<string, unknown>[] = [];
  await page.route("**/api/chat/stream", (route) => {
    sends.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "Captured SSH launch" } });
  });
  await openChat(page);
  await page.getByTestId("chat-input").fill("/goal");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("goal-condition")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByTestId("chat-input").fill("Read the workspace");
  await chooseWorkspaceHost(page, "lab");
  await expect(page.getByTestId("goal-status")).toHaveCount(0);
  await page.getByTestId("chat-send-button").click();
  await expect.poll(() => sends[0]?.workspace).toMatchObject({ host: "lab" });
  expect(sends[0]).not.toHaveProperty("supervisor");
  expect(sends[0]).not.toHaveProperty("supervisorOptions");
});
