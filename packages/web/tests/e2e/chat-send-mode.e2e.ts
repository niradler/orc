import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { holdChatStream } from "./_chat-stream";
import { openChatSettings } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };

test.beforeEach(async ({ page, request }) => {
  await request.patch("/api/settings", {
    headers,
    data: { chat: ChatSettingsSchema.parse({}) },
  });
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
  }, API_SECRET);
  await page.goto("/tasks?chat=open");
});

for (const width of [390, 1440]) {
  test(`While responding saves the send choice per conversation at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const release = await holdChatStream(page);
    try {
      await panel
        .getByTestId("chat-input")
        .fill("Respond after 2500ms. Reply with exactly: FIRST.");
      await panel.getByTestId("chat-send-button").click();
      await expect(page).toHaveURL(/chatThread=/);
      await expect(panel).toHaveAttribute("data-streaming", "true");
    } finally {
      await release();
    }
    await expect(panel).toHaveAttribute("data-streaming", "false");
    const threadId = new URL(page.url()).searchParams.get("chatThread");
    expect(threadId).toBeTruthy();

    await openChatSettings(page, "customize");
    await expect(page.getByTestId("chat-send-mode")).toHaveValue("steer");
    await page.getByTestId("chat-send-mode").focus();
    await page.screenshot({ path: testInfo.outputPath(`send-mode-${width}.png`) });
    await page.getByTestId("chat-send-mode").selectOption("queue");
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    await expect
      .poll(async () => {
        const response = await request.get(`/api/chat/threads/${threadId}`, { headers });
        return ((await response.json()) as { config: { sendWhileRunning: string } }).config
          .sendWhileRunning;
      })
      .toBe("queue");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-config-dialog")).toHaveCount(0);

    // The queue path is now the primary send, so a running turn holds the message.
    const steers: string[] = [];
    page.on("request", (incoming) => {
      if (incoming.method() === "POST" && incoming.url().endsWith("/steer"))
        steers.push(incoming.url());
    });
    await panel.getByTestId("chat-input").fill("Respond after 2500ms. Reply with exactly: SECOND.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel).toHaveAttribute("data-streaming", "true");
    await expect(panel.getByTestId("chat-input")).toBeEnabled();
    await panel.getByTestId("chat-input").fill("Reply with exactly: HELD.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending");
    await page.screenshot({ path: testInfo.outputPath(`queued-${width}.png`) });
    if (process.env.ORC_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/composer-queues-${width}.png`,
      });
    expect(steers).toHaveLength(0);
  });
}

for (const width of [390, 1440]) {
  test(`@sanity Supervisor follows up in the same chat at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    await panel.getByTestId("chat-input").fill("Reply with exactly: FIRST.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("chat-message-content").last()).toHaveText("FIRST");
    await expect(panel).toHaveAttribute("data-streaming", "false");
    await openChatSettings(page, "customize");
    const toggle = page.getByTestId("chat-supervisor");
    await expect(toggle).not.toBeChecked();
    const help = page.getByTestId("chat-supervisor-help");
    if (width === 390) await help.click();
    else await help.hover();
    await expect(page.getByTestId("chat-supervisor-help-content")).toContainText(
      "until done or stuck",
    );
    await page.keyboard.press("Escape");
    await toggle.focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("chat-supervisor-help-content")).toContainText(
      "until done or stuck",
    );
    await page.keyboard.press("Escape");
    const saved = page.waitForResponse(
      (r) => r.url().includes("/config") && r.request().method() !== "GET",
    );
    await toggle.check();
    expect((await saved).ok()).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`supervisor-${width}.png`) });
    await page.keyboard.press("Escape");
    await panel.getByTestId("chat-input").fill("Run the checkout tests.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("supervisor-decision").last()).toContainText("Accepted");
    await expect(panel.getByTestId("supervisor-decision")).toHaveCount(2);
    await expect(
      panel.getByTestId("chat-message-agent").filter({ hasText: "Supervisor" }).last(),
    ).toBeInViewport();
    await expect(
      panel
        .getByTestId("chat-message-content")
        .filter({ hasText: "Run the checkout tests and report" })
        .last(),
    ).not.toContainText("Supervisor");
    await page.screenshot({ path: testInfo.outputPath(`review-${width}.png`) });
    if (width === 1440) {
      await page.addInitScript(() => localStorage.setItem("orc_theme", "light"));
      await page.reload();
      await expect(panel.getByTestId("supervisor-decision").last()).toContainText("Accepted");
      await page.screenshot({ path: testInfo.outputPath("review-light.png") });
    }
    await openChatSettings(page, "customize");
    await expect(toggle).toBeChecked();
    await expect(page.getByTestId("supervisor-cost")).toContainText("3 model calls");
    if (width === 1440)
      await page.screenshot({ path: testInfo.outputPath("supervisor-light.png") });
  });
}

for (const width of [390, 1440]) {
  test(`Supervisor control preserves the draft, customizes and pauses at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const input = panel.getByTestId("chat-input");
    await input.fill("Run the checkout tests.");
    const send = panel.getByTestId("chat-send-button");
    const enable = panel.getByTestId("supervisor-enable");
    await expect(send).not.toHaveAttribute("aria-haspopup", "dialog");
    await page.screenshot({ path: testInfo.outputPath(`enable-${width}.png`) });
    const help = panel.getByTestId("supervisor-enable-help");
    if (width === 390) await help.click();
    else await help.hover();
    await expect(page.getByTestId("supervisor-enable-help-content")).toContainText("costs");
    await page.keyboard.press("Escape");
    await enable.click();
    await expect(input).toHaveValue("Run the checkout tests.");
    const badge = panel.getByTestId("supervisor-status");
    await expect(badge).toContainText("Supervisor on");
    await expect(badge).toContainText("Ready");
    await panel.getByTestId("supervisor-settings").click();
    await expect(page.getByTestId("supervisor-limit")).toHaveValue("0");
    await page.getByTestId("supervisor-limit").selectOption("2");
    await page.getByTestId("supervisor-instructions").fill("Verify the checkout total.");
    await page.screenshot({ path: testInfo.outputPath(`prompt-${width}.png`) });
    await page.getByTestId("supervisor-save").click();
    await expect(page.getByTestId("supervisor-save")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(badge).toContainText("0/2");
    await send.click();
    await expect(badge).toContainText("Complete");
    await expect(badge).toContainText("1/2");
    const id = new URL(page.url()).searchParams.get("chatThread");
    await page.route(`**/api/chat/threads/${id}{,?window=tail}`, async (route) => {
      const response = await route.fetch();
      const thread = await response.json();
      thread.supervision.work = {
        checkedAt: Date.now(),
        tasks: [{ id: "abc123", title: "Verify checkout", status: "doing", progress: 60 }],
        goals: [
          {
            id: "g",
            taskId: "abc123",
            objective: "Pass mobile checks",
            status: "active",
            iteration: 2,
            limit: 5,
            lastExit: 1,
          },
        ],
        pulls: [{ url: "https://github.com/demo/checkout/pull/42", state: "open", ci: "pending" }],
        issues: [],
      };
      await route.fulfill({ response, json: thread });
    });
    await page.reload();
    await expect(badge).toContainText("Supervisor on");
    await expect(badge).toContainText("1/2");
    await badge.click();
    await expect(panel.getByTestId("supervisor-details")).toContainText("All 12 passed");
    await expect(panel.getByTestId("supervisor-work")).toContainText("Pass mobile checks");
    await expect(panel.getByTestId("supervisor-work").getByRole("link").last()).toHaveAttribute(
      "href",
      "https://github.com/demo/checkout/pull/42",
    );
    await page.screenshot({ path: testInfo.outputPath(`state-${width}.png`) });
    const checks = panel.getByTestId("supervisor-checklist");
    await expect(checks).toContainText("1/1 met");
    await checks.locator("summary").click();
    await expect(checks).toContainText("All 12 passed");
    const history = panel.getByTestId("supervisor-history");
    await history.locator("summary").click();
    await expect(history).toContainText(
      "Run the checkout tests and report the pass and failure counts.",
    );
    await expect(history).toContainText("All 12 passed");
    await panel.getByTestId("supervisor-pause").click();
    await expect(badge).toHaveCount(0);
    await input.fill("A new request");
    await expect(enable).toBeVisible();
    await expect(input).toHaveValue("A new request");
  });
}

test("queued user input takes priority over Supervisor follow-ups @sanity", async ({
  page,
  request,
}) => {
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  const input = panel.getByTestId("chat-input");
  await input.fill("Process twelve batches. Respond after 1500ms.");
  await panel.getByTestId("supervisor-enable").click();
  await panel.getByTestId("chat-send-button").click();
  await expect(page).toHaveURL(/chatThread=/);
  const id = new URL(page.url()).searchParams.get("chatThread");
  const correction = "Stop processing batches. No more work.";
  await input.fill(correction);
  await input.press("Enter");
  await expect(panel.getByTestId("chat-message-queue")).toBeVisible();
  await expect
    .poll(async () => {
      const response = await request.get(`/api/chat/threads/${id}`, { headers });
      const thread = await response.json();
      return thread.messages
        .filter((m: { role: string }) => m.role === "user")
        .map((m: { content: string }) => m.content);
    })
    .toEqual(["Process twelve batches. Respond after 1500ms.", correction]);
});
