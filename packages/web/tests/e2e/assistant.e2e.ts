import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ChatSettingsSchema } from "@orcai/core/chat";
import type { NotificationPage } from "@orcai/core/notifications";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { openChatAgentModel, showPickerTab, showSessionSection } from "./_chat-ui";
import { API_SECRET, repoRoot, toggleThemeInPlace } from "./_helpers";

test.describe.configure({ mode: "serial" });

const headers = { Authorization: `Bearer ${API_SECRET}` };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
});

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function seedThread(request: APIRequestContext, thread: object, finished = false) {
  const response = await request.post("/api/chat/assistant/thread", { headers });
  expect(response.status()).toBe(200);
  const { cwd, projectId } = await response.json();
  expect(projectId).toBeTruthy();
  const seeded = spawnSync(
    "bun",
    [
      "-e",
      `import {getSqlite} from "./packages/db/src/client.ts";
       import {ChatStore} from "./packages/db/src/chat.ts";
       const thread=JSON.parse(process.argv[1]);
       new ChatStore(getSqlite()).save(thread);
       if(process.argv[2]==="true"){
         const {recordChatNotification}=await import("./packages/api/src/notifications.ts");
         recordChatNotification(thread,crypto.randomUUID(),"finished");
       }`,
      JSON.stringify({ ...thread, cwd, projectId }),
      String(finished),
    ],
    { cwd: repoRoot(), env: process.env, encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  expect(seeded.status, seeded.stderr).toBe(0);
}

function message(role: "user" | "assistant", content: string, extra: object = {}) {
  return { id: randomUUID(), role, content, timestamp: Date.now(), ...extra };
}

function assistantThread(id: string, startedOrder: number, messages: unknown[], assistant: object) {
  return {
    id,
    title: "Assistant",
    assistant: { id: "assistant", startedOrder, ...assistant },
    config: ChatSettingsSchema.parse({ agent: "claude", sendWhileRunning: "queue" }),
    backend: "claude",
    runtimeId: null,
    host: null,
    sourceId: null,
    updatedAt: Date.now(),
    messages,
  };
}

const handoffText = "## Goal\nKeep the Assistant chain readable.\n## Pending asks\nNone.";

for (const width of [1440, 390]) {
  test(`Assistant inbox groups replies and reads handoffs on open at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const previous = randomUUID();
    const current = randomUUID();
    const order = Date.now();
    await seedThread(
      request,
      assistantThread(previous, order, [message("assistant", "I checked the release notes.")], {}),
      true,
    );
    await seedThread(
      request,
      assistantThread(current, order + 1, [message("assistant", "The release notes are ready.")], {
        previous,
      }),
      true,
    );
    const unread = async () => {
      const response = await request.get("/api/notifications?unread=true", { headers });
      const result: NotificationPage = await response.json();
      return result.notifications.filter((item) => [previous, current].includes(item.source_id))
        .length;
    };
    expect(await unread()).toBe(2);
    await page.goto("/activity?project=all&notifications=open");
    const group = page.getByTestId("notification-group").filter({ hasText: "Assistant" }).first();
    await expect(group).toContainText("2 updates");
    await page.getByTestId("notifications-mode-project").click();
    await expect(group).toContainText("2 updates");
    await expect(page.getByText("Loading workspace…")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath(`assistant-group-${width}.png`) });
    await page.goto("/activity?project=all");
    await page.getByTestId("assistant-open-button").click();
    await expect(page.getByTestId("chat-message").last()).toContainText(
      "The release notes are ready.",
    );
    await expect.poll(unread).toBe(0);
    await expectNoHorizontalOverflow(page);
    await page.goto("/activity?project=all&notifications=open");
    await page.getByTestId("notifications-show-read").click();
    await group.getByTestId("notification-group-toggle").click();
    await group.locator(`[data-source-id="${previous}"]`).getByTestId("notification-open").click();
    await expect(page.getByTestId("chat-message").last()).toContainText(
      "The release notes are ready.",
    );
  });
}

test("@sanity Assistant opens from the header, replies and persists across reload", async ({
  page,
}) => {
  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  const side = page.getByTestId("side-chat");
  const input = side.getByRole("textbox", { name: "Message Assistant" });
  await expect(input).toBeVisible();
  await expect(side.getByTestId("chat-attach-button")).toHaveCount(0);
  await expect(side.getByTestId("chat-config-button")).toHaveCount(0);
  await input.fill("Reply with exactly: ASSISTANT-PERSIST.");
  await side.getByTestId("chat-send-button").click();
  const answer = side.locator("[data-testid='chat-message'][data-role='assistant']").last();
  await expect(answer).toContainText("ASSISTANT-PERSIST");
  await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("assistant-side-desktop.png") });
  await expect(page).toHaveURL((url) => url.searchParams.has("chatThread"));
  const threadId = new URL(page.url()).searchParams.get("chatThread");
  await page.reload();
  await expect(answer).toContainText("ASSISTANT-PERSIST");
  expect(new URL(page.url()).searchParams.get("chatThread")).toBe(threadId);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  await expect(page).toHaveURL(/\/chat\?.*assistant=1/);
  const phoneAnswer = page.locator("[data-testid='chat-message'][data-role='assistant']").last();
  await expect(phoneAnswer).toContainText("ASSISTANT-PERSIST");
  await expect(page.getByRole("textbox", { name: "Message Assistant" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("assistant-page-phone.png") });
});

test("@sanity Assistant switches providers in place and uses the saved choice after reload", async ({
  page,
  request,
}) => {
  const initial = await (await request.get("/api/settings/assistant", { headers })).json();
  const thread = await (await request.post("/api/chat/assistant/thread", { headers })).json();
  await page.goto("/chat?assistant=1&project=all");
  const input = page.getByRole("textbox", { name: "Message Assistant" });
  await expect(input).toBeVisible();
  await input.fill("Keep this draft");
  try {
    await openChatAgentModel(page);
    await showPickerTab(page, "agent");
    await expect(page.getByTestId("chat-agent-option-copilot")).toHaveCount(0);
    const changed = page.waitForResponse(
      (res) =>
        res.request().method() === "PATCH" &&
        res.url().endsWith(`/chat/threads/${thread.id}/config`),
    );
    await page.getByTestId("chat-agent-option-codex").click();
    expect((await changed).ok()).toBeTruthy();
    await page.keyboard.press("Escape");
    await expect(input).toHaveValue("Keep this draft");
    await input.fill("Reply with exactly: NEW-PROVIDER.");
    await page.getByTestId("chat-send-button").click();
    await expect(
      page.locator("[data-testid='chat-message'][data-role='assistant']").last(),
    ).toContainText("NEW-PROVIDER");
    await expect(page.getByTestId("chat-panel").filter({ visible: true }).first()).toHaveAttribute(
      "data-streaming",
      "false",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(input).toBeVisible();
    await openChatAgentModel(page);
    await showPickerTab(page, "agent");
    await expect(page.getByTestId("chat-agent-option-codex")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const saved = await (await request.post("/api/chat/assistant/thread", { headers })).json();
    expect(saved).toMatchObject({ id: thread.id, config: { agent: "codex", providerId: "codex" } });
    expect(
      saved.messages.slice(0, thread.messages.length).map((m: { id: string }) => m.id),
    ).toEqual(thread.messages.map((m: { id: string }) => m.id));
    await expectNoHorizontalOverflow(page);
    await page.getByTestId("chat-agent-option-claude").click();
    await expect
      .poll(
        async () =>
          (await (await request.get("/api/settings/assistant", { headers })).json()).settings
            .providerId,
      )
      .toBe("claude");
  } finally {
    await request.put("/api/settings/assistant", { headers, data: initial.settings });
  }
});

test("Assistant edits heartbeat timing without replacing custom policy or enabling it implicitly", async ({
  page,
  request,
}) => {
  await request.post("/api/chat/assistant/thread", { headers });
  const jobs = await (await request.get("/api/jobs", { headers })).json();
  const job = jobs.jobs.find(
    (j: { action: { heartbeat?: { owner: string } } }) => j.action.heartbeat?.owner === "assistant",
  );
  expect(job).toBeTruthy();
  const path = `/api/jobs/${job.id}`;
  const custom = "0 9 * * 1-5";
  const read = async () => (await request.get(path, { headers })).json();
  try {
    expect(
      (await request.patch(path, { headers, data: { cron_expr: custom, enabled: false } })).ok(),
    ).toBeTruthy();
    await page.goto("/settings?settingsSection=assistant");
    const interval = page.getByTestId("assistant-heartbeat");
    const enabled = page.getByTestId("assistant-heartbeat-enabled");
    const save = page.getByTestId("assistant-settings-save");
    await expect(interval).toHaveValue(custom);
    await page.getByTestId("assistant-heartbeat-help").focus();
    await expect(page.getByRole("tooltip")).toContainText("Quiet hours");
    await interval.selectOption("*/10 * * * *");
    await save.click();
    await expect(page.getByTestId("assistant-settings").getByRole("status")).toHaveText("Saved");
    expect(await read()).toMatchObject({
      enabled: false,
      cron_expr: "*/10 * * * *",
      action: job.action,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(interval).toHaveValue("*/10 * * * *");
    await page.getByTestId("assistant-heartbeat-help").click();
    await expect(page.getByRole("tooltip")).toContainText("Quiet hours");
    await enabled.check();
    await save.click();
    await expect
      .poll(read)
      .toMatchObject({ enabled: true, cron_expr: "*/10 * * * *", action: job.action });
    await expectNoHorizontalOverflow(page);
    await page.getByTestId("assistant-heartbeat-job").click();
    await expect(page).toHaveURL((url) => url.pathname === path.slice(4));
    await expect(page.getByTestId("job-detail-sheet")).toContainText(job.name);
  } finally {
    await request.patch(path, {
      headers,
      data: { enabled: job.enabled, cron_expr: job.cron_expr },
    });
  }
});

test("Assistant shows a pending rule approval in the panel and answers it", async ({
  page,
  request,
}) => {
  const thread = (await (await request.post("/api/chat/assistant/thread", { headers })).json()) as {
    id: string;
  };
  const created = await request.post("/api/human-requests", {
    headers,
    data: {
      origin: {
        session_id: thread.id,
        backend: "claude",
        request_id: randomUUID(),
        chat_thread_id: thread.id,
      },
      kind: "approval",
      title: "Allow this ORC delete?",
      prompt: "Allow this ORC delete?",
      action: {
        tool: "mcp__orc__project_delete",
        input: { project: "scratch" },
        cwd: "/tmp",
        host: "local",
      },
    },
  });
  expect(created.status(), await created.text()).toBe(200);
  const pending = (await created.json()) as { id: string };
  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  const cards = page.getByTestId("side-chat").getByTestId("assistant-pending-requests");
  await expect(cards).toContainText("Allow this ORC delete?");
  await page.screenshot({ path: test.info().outputPath("assistant-approval-desktop.png") });
  await cards
    .getByRole("button", { name: /deny|reject/i })
    .first()
    .click();
  await expect(cards).toHaveCount(0);
  const answered = (await (
    await request.get(`/api/human-requests/${pending.id}`, { headers })
  ).json()) as { status: string };
  expect(answered.status).not.toBe("pending");
});

test("Assistant follows a handoff into a new session and scrolls back through older ones", async ({
  page,
  request,
}) => {
  const oldest = randomUUID();
  const previous = randomUUID();
  const order = Date.now();
  await seedThread(
    request,
    assistantThread(
      oldest,
      order,
      [
        message("user", "OLDEST-QUESTION"),
        message("assistant", "OLDEST-ANSWER"),
        message("user", "Write the handoff.", { automation: "handoff" }),
        message("assistant", handoffText),
      ],
      {
        handoff: { text: handoffText, at: Date.now(), status: "ok", trigger: "idle", missing: [] },
      },
    ),
  );
  const filler = Array.from({ length: 24 }, (_, index) =>
    message(index % 2 ? "assistant" : "user", `FILLER-${index} ${"lorem ipsum ".repeat(12)}`),
  );
  await seedThread(
    request,
    assistantThread(
      previous,
      order + 1,
      [
        ...filler,
        message("user", "PREVIOUS-QUESTION"),
        message("assistant", "PREVIOUS-ANSWER"),
        message("user", "Write the handoff.", { automation: "handoff" }),
        message("assistant", handoffText),
      ],
      {
        previous: oldest,
        handoff: {
          text: handoffText,
          at: Date.now(),
          status: "degraded",
          trigger: "burst",
          missing: ["Exact IDs"],
        },
      },
    ),
  );

  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  const side = page.getByTestId("side-chat");
  await expect(page).toHaveURL((url) => url.searchParams.get("chatThread") === previous);
  await expect(side.getByTestId("assistant-handoff-prompt")).toHaveText("Handoff written");
  const reply = side.getByTestId("assistant-handoff-reply");
  await expect(reply).not.toHaveAttribute("open");
  await reply.locator("summary").click();
  await expect(reply).toContainText("Keep the Assistant chain readable.");

  const input = side.getByRole("textbox", { name: "Message Assistant" });
  // Queue another message before the first response announces the replacement thread.
  const gate = Promise.withResolvers<void>();
  await page.route(
    "**/api/chat/stream",
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await input.fill("Reply with exactly: NEW-SESSION-ANSWER.");
    await side.getByTestId("chat-send-button").click();
    await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
    await input.fill("Reply with exactly: QUEUED-AFTER-HANDOFF.");
    await side.getByTestId("chat-send-button").click();
    await expect(side.getByTestId("chat-pending-count")).toHaveText("1 pending");
  } finally {
    gate.resolve();
  }
  await expect(
    side
      .locator("[data-testid='chat-message'][data-role='assistant']")
      .filter({ hasText: "NEW-SESSION-ANSWER" }),
  ).toHaveCount(1);
  await expect(
    side.locator("[data-testid='chat-message'][data-role='assistant']").last(),
  ).toContainText("QUEUED-AFTER-HANDOFF");
  await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await expect(page).toHaveURL((url) => {
    const id = url.searchParams.get("chatThread");
    return !!id && id !== previous;
  });
  const current = new URL(page.url()).searchParams.get("chatThread") ?? "";
  const saved = await request.get(`/api/chat/threads/${current}`, { headers });
  await expect(side.getByText("PREVIOUS-ANSWER")).toHaveCount(0);
  const thread = await saved.json();
  expect(thread.assistant.previous).toBe(previous);
  expect(
    thread.messages.filter(
      (entry: { role: string; content: string }) =>
        entry.role === "user" && entry.content.includes("QUEUED-AFTER-HANDOFF"),
    ),
  ).toHaveLength(1);

  await page.reload();
  await expect(
    side.locator("[data-testid='chat-message'][data-role='assistant']").last(),
  ).toContainText("QUEUED-AFTER-HANDOFF");
  await expect(side.getByText("NEW-SESSION-ANSWER", { exact: true })).toHaveCount(1);
  await expect(side.getByTestId("chat-queued-message")).toHaveCount(0);
  await side.getByTestId("assistant-load-previous").click();
  const dividers = side.getByTestId("assistant-session-divider");
  await expect(dividers).toHaveCount(1);
  await expect(dividers.first()).toContainText("New session · handoff");
  await expect(side.getByTestId("assistant-handoff-degraded")).toBeVisible();
  await expect(side.getByText("PREVIOUS-ANSWER")).toBeVisible();

  const viewport = side.getByTestId("chat-messages");
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  // The first upward scroll finishes the previous session's paginated history.
  await expect(side.getByText(/^FILLER-0 /)).toBeAttached();
  await expect(dividers).toHaveCount(1);
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(dividers).toHaveCount(2);
  await expect(side.getByText("OLDEST-ANSWER")).toBeAttached();
  await expect(side.getByTestId("assistant-load-previous")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: test.info().outputPath("assistant-chain-desktop.png") });
});

test("Assistant settings save on a phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings?settingsSection=assistant");
  const form = page.getByTestId("assistant-settings");
  await expect(form.getByTestId("assistant-provider")).toBeVisible();
  await form.getByTestId("assistant-tools-help").click();
  await expect(page.getByRole("tooltip")).toContainText("next turn");
  await form.getByTestId("assistant-tools-toggle").click();
  await form.getByTestId("assistant-tool-Bash").uncheck();
  await expect(form.getByTestId("assistant-tool-Read")).toBeChecked();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("native-tools-phone.png") });
  await form.getByTestId("assistant-idle-help").click();
  await expect(page.getByRole("tooltip")).toContainText("idle");
  await form.getByTestId("assistant-idle").fill("120");
  await form.getByTestId("assistant-handoff").fill("35");
  await form.getByTestId("assistant-burst").fill("80");
  await form.getByTestId("assistant-provider").selectOption("claude");
  await form.getByTestId("assistant-effort").selectOption("high");
  await form.getByTestId("assistant-model").selectOption("__custom__");
  await form.getByTestId("assistant-model-custom").fill("assistant-e2e-model");
  await form.getByTestId("assistant-settings-save").click();
  await expect(form.getByRole("status")).toHaveText("Saved");
  await expectNoHorizontalOverflow(page);
  await form.getByTestId("assistant-provider").scrollIntoViewIfNeeded();
  await expect(form.getByTestId("assistant-agent")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("assistant-settings-phone.png") });
  const saved = await request.get("/api/settings/assistant", { headers });
  expect((await saved.json()).settings).toMatchObject({
    providerId: "claude",
    effort: "high",
    nativeTools: ["Read", "Glob", "Grep"],
    idleSeconds: 120,
    handoffPercent: 35,
    burstPercent: 80,
    model: "assistant-e2e-model",
  });
  await page.reload();
  await expect(form.getByTestId("assistant-tools-toggle")).toContainText("3 enabled");
  await expect(form.getByTestId("assistant-idle")).toHaveValue("120");
  await expect(form.getByTestId("assistant-model")).toHaveValue("assistant-e2e-model");
  await expect(form.getByTestId("assistant-effort")).toHaveValue("high");
  await request.put("/api/settings/assistant", {
    headers,
    data: {
      providerId: null,
      model: "",
      effort: "",
      idleSeconds: 300,
      handoffPercent: 40,
      burstPercent: 70,
    },
  });
});

test("Assistant settings derive the runtime from the provider with model listing and effort on desktop", async ({
  page,
  request,
}) => {
  await page.route("**/api/chat/models?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const id = params.get("providerId");
    return route.fulfill({
      json: {
        models: [{ id: `${id}-model`, label: `${params.get("agent")} model` }],
        warning: null,
      },
    });
  });
  await page.goto("/settings?settingsSection=assistant");
  const form = page.getByTestId("assistant-settings");
  await expect(form.getByTestId("assistant-agent")).toHaveCount(0);
  await form.getByTestId("assistant-provider").selectOption("claude");
  const model = form.getByTestId("assistant-model");
  await expect(model.locator("option[value='claude-model']")).toHaveText("claude model");
  await model.selectOption("claude-model");
  await form.getByTestId("assistant-effort").selectOption("high");
  await form.getByTestId("assistant-provider").selectOption("codex");
  await expect(form.getByTestId("assistant-tools-unavailable")).toContainText("cannot enforce");
  await expect(model.locator("option[value='codex-model']")).toHaveText("codex model");
  await expect(model).toHaveValue("");
  await expect(form.getByTestId("assistant-effort")).toHaveValue("");
  await form.getByTestId("assistant-provider").selectOption("claude");
  await expect(model.locator("option[value='']")).toHaveText("Provider default");
  await expect(model.locator("option[value='__custom__']")).toHaveText("Custom model…");
  await expect(form.getByTestId("assistant-effort")).toBeEnabled();
  await form.getByTestId("assistant-effort").selectOption("high");
  await model.selectOption("__custom__");
  await form.getByTestId("assistant-model-custom").fill("assistant-desktop-model");
  await expect(form.getByTestId("assistant-permission-mode")).toBeVisible();
  await expect(form.getByTestId("assistant-tools-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await form.getByTestId("assistant-tools-help").focus();
  await expect(page.getByRole("tooltip")).toContainText("next turn");
  await page.keyboard.press("Escape");
  await form.getByTestId("assistant-tools-toggle").click();
  await expect(form.getByTestId("assistant-tool-Bash")).toBeChecked();
  await expect(form.getByTestId("assistant-tool-Write")).not.toBeChecked();
  await page.screenshot({ path: test.info().outputPath("native-tools-desktop.png") });
  await form.getByTestId("assistant-tools-clear").click();
  await expect(form.getByTestId("assistant-tools-toggle")).toContainText("All blocked");
  await expectNoHorizontalOverflow(page);
  await page.screenshot({
    path: test.info().outputPath("assistant-settings-desktop.png"),
    fullPage: true,
  });
  await form.getByTestId("assistant-settings-save").click();
  await expect(form.getByRole("status")).toHaveText("Saved");
  const saved = await request.get("/api/settings/assistant", { headers });
  expect((await saved.json()).settings).toMatchObject({
    providerId: "claude",
    effort: "high",
    model: "assistant-desktop-model",
    nativeTools: [],
  });
  await request.put("/api/settings/assistant", {
    headers,
    data: {
      providerId: null,
      model: "",
      effort: "",
      idleSeconds: 300,
      handoffPercent: 40,
      burstPercent: 70,
    },
  });
});

test("Assistant goes from the side panel to full screen and back on the same thread", async ({
  page,
  request,
}) => {
  const id = randomUUID();
  await seedThread(
    request,
    assistantThread(
      id,
      Date.now(),
      [message("user", "ROUNDTRIP-QUESTION"), message("assistant", "ROUNDTRIP-ANSWER")],
      {},
    ),
  );
  await page.goto("/tasks?project=all");
  await page.getByTestId("assistant-open-button").click();
  const side = page.getByTestId("side-chat");
  await expect(side.getByText("ROUNDTRIP-ANSWER")).toBeVisible();
  await side.getByTestId("chat-fullscreen-button").click();
  await expect(page).toHaveURL(/\/chat\?.*assistant=1/);
  await expect(page.getByTestId("session-home").getByText("ROUNDTRIP-ANSWER")).toBeVisible();
  await page.getByTestId("chat-side-panel-button").click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/tasks" &&
      url.searchParams.get("assistant") === "side" &&
      url.searchParams.get("chatThread") === id,
  );
  await expect(side.getByText("ROUNDTRIP-ANSWER")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/chat?project=all&assistant=1");
  await expect(page.getByText("ROUNDTRIP-ANSWER")).toBeVisible();
  await expect(page.getByTestId("chat-side-panel-button")).toHaveCount(0);
});

test("@sanity Assistant sessions stay separate across agents and return to regular chat", async ({
  page,
  request,
}) => {
  const regular = randomUUID();
  await seedThread(request, {
    id: regular,
    title: "REGULAR-SESSION",
    config: ChatSettingsSchema.parse({ agent: "claude", sendWhileRunning: "queue" }),
    backend: "claude",
    runtimeId: null,
    host: null,
    sourceId: null,
    updatedAt: Date.now(),
    messages: [message("user", "REGULAR-QUESTION"), message("assistant", "REGULAR-ANSWER")],
  });
  const pkg = await request.post("/api/agent-packages", {
    headers,
    data: {
      name: "picker-fixture",
      format: "apm",
      content: "name: picker-fixture\nversion: 1.0.0\n",
      files: [
        {
          path: ".apm/agents/reviewer.agent.md",
          content: "---\nname: Reviewer\ndescription: Review changes\n---\nReview.",
        },
      ],
    },
  });
  expect(pkg.ok()).toBe(true);
  const created = await request.put("/api/agent-instances/reviewer", {
    headers,
    data: { definition: { id: "reviewer", profile: "picker-fixture/reviewer" } },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/activity?project=all");
  await page.getByTestId("assistant-open-button").click();
  const side = page.getByTestId("side-chat");
  const actions = side.getByTestId("chat-options-button");
  await actions.click();
  const picker = page.getByTestId("chat-actions-menu").getByTestId("persistent-sessions");
  await expect(picker).toHaveValue("assistant");
  await expect(side.getByTestId("chat-sessions-button")).toBeVisible();
  await expect(side.getByTestId("chat-clear-button")).toBeVisible();
  await expect(picker.locator('option[value="assistant"]')).toHaveCount(1);
  await expect(picker).not.toContainText("REGULAR-SESSION");
  await expect(picker.locator('option[value="reviewer"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  const send = async (text: string) => {
    await side.getByRole("textbox", { name: "Message Assistant" }).fill(text);
    await side.getByTestId("chat-send-button").click();
    await expect(side.getByTestId("chat-message").last()).toContainText(
      text.replace("Reply with exactly: ", ""),
    );
    await expect(side.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  };
  const start = async (text: string) => {
    // The previous Assistant conversation can already be empty.
    const previous = new URL(page.url()).searchParams.get("chatThread");
    await side.getByTestId("chat-clear-button").click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.has("chatThread") && url.searchParams.get("chatThread") !== previous,
    );
    await expect(side.getByTestId("chat-message")).toHaveCount(0);
    await send(text);
  };
  await expect(page).toHaveURL((url) => url.searchParams.has("chatThread"));
  await start("Reply with exactly: Review the release notes");
  await start("Reply with exactly: Plan the next milestone");
  await side.getByTestId("chat-sessions-button").click();
  const drawer = page.getByTestId("chat-sessions-dialog");
  await showSessionSection(page, "recents", drawer);
  const rows = page.locator("[data-history-id]");
  await drawer.getByTestId("chat-session-search-toggle").click();
  await expect(drawer.getByTestId("chat-session-search")).toBeVisible();
  await expect(drawer).not.toContainText("REGULAR-SESSION");
  await expect(rows.first()).toContainText("Plan the next milestone");
  await page.screenshot({ path: test.info().outputPath("assistant-persistent-side.png") });
  await drawer.getByTestId("chat-session-search").fill("release notes");
  await expect(rows).toHaveCount(1);
  await rows
    .filter({ hasText: "Review the release notes" })
    .getByTestId(/^chat-(session-select|resume-thread)$/)
    .click();
  await expect(side.getByTestId("chat-message").last()).toContainText("Review the release notes");
  await send("Reply with exactly: Ready to publish");
  await actions.click();
  await picker.selectOption("reviewer");
  await expect(picker).toBeHidden();
  await expect(side.getByRole("textbox", { name: "Message reviewer" })).toBeVisible();
  await side.getByTestId("chat-sessions-button").click();
  if (!(await drawer.getByTestId("chat-session-search").isVisible()))
    await drawer.getByTestId("chat-session-search-toggle").click();
  await drawer.getByTestId("chat-session-search").clear();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).not.toContainText("release notes");
  await page.keyboard.press("Escape");
  await actions.click();
  await expect(picker).toHaveValue("reviewer");
  await picker.selectOption("assistant");
  await expect(side.getByRole("textbox", { name: "Message Assistant" })).toBeVisible();

  await page.goto("/chat?project=all&assistant=1");
  await page.setViewportSize({ width: 1440, height: 900 });
  const sidebar = page.getByTestId("chat-session-sidebar");
  await expect(sidebar).toBeVisible();
  await expect(sidebar).not.toContainText("REGULAR-SESSION");
  await expect(page.getByTestId("chat-message").last()).toContainText("Ready to publish");
  await expect(rows.filter({ hasText: "Plan the next milestone" })).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("assistant-sessions-sidebar-desktop.png") });
  await toggleThemeInPlace(page);
  await page.screenshot({
    path: test.info().outputPath("assistant-sessions-light.png"),
    animations: "disabled",
  });
  await sidebar.getByTestId("session-list-collapse").click();
  await expect(page.getByTestId("session-rail")).toBeVisible();
  await page.getByTestId("session-list-expand").click();
  await sidebar.getByTestId("chat-session-search-toggle").click();
  await expect(sidebar.getByTestId("chat-session-search")).toBeVisible();
  const assistantId = new URL(page.url()).searchParams.get("chatThread");
  expect(assistantId).toBeTruthy();
  await page.getByTestId("assistant-back-to-chat").click();
  await expect(page).toHaveURL((url) => !url.searchParams.has("assistant"));
  const regularSidebar = page.getByTestId("chat-session-sidebar");
  await showSessionSection(page, "recents", regularSidebar);
  await expect(regularSidebar.locator(`[data-history-id="chat:${assistantId}"]`)).toHaveCount(0);
  await regularSidebar
    .locator(`[data-history-id="chat:${regular}"]`)
    .getByTestId(/^chat-(session-select|resume-thread)$/)
    .click();
  await expect(page.getByText("REGULAR-ANSWER")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/chat?project=all&assistant=1");
  await page.getByTestId("chat-sessions-button").click();
  await expect(drawer).toBeVisible();
  await expect(drawer).not.toContainText("REGULAR-SESSION");
  await showSessionSection(page, "recents", drawer);
  await expectNoHorizontalOverflow(page);
  await page.screenshot({
    animations: "disabled",
    path: test.info().outputPath("assistant-sessions-phone.png"),
  });
  await rows
    .filter({ hasText: "Plan the next milestone" })
    .getByTestId(/^chat-(session-select|resume-thread)$/)
    .click();
  await expect(page.getByTestId("chat-message").last()).toContainText("Plan the next milestone");
  await page.screenshot({
    animations: "disabled",
    path: test.info().outputPath("assistant-back-phone.png"),
  });
  await page.getByTestId("chat-clear-button").click();
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await page.getByTestId("chat-options-button").click();
  await page.getByTestId("assistant-back-to-chat").click();
  await expect(page).toHaveURL((url) => !url.searchParams.has("assistant"));
  await expect(page.getByRole("textbox", { name: "Message your agent" })).toBeVisible();
});

test("A job session link opens its read-only view instead of a resume error", async ({ page }) => {
  const id = randomUUID();
  const seeded = spawnSync(
    "bun",
    [
      "-e",
      `import {getSqlite} from "./packages/db/src/client.ts";getSqlite().run("INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role) VALUES(?,'claude','job','/tmp','Job run','__task-loop__','exited','worker')",[process.argv[1]]);`,
      id,
    ],
    { cwd: repoRoot(), env: process.env, encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  expect(seeded.status, seeded.stderr).toBe(0);
  await page.goto(`/chat?project=all&sessionLive=${id}`);
  await expect(page.getByTestId("session-view")).toBeVisible();
  await expect(page.getByText(/Session not found/)).toHaveCount(0);
});
