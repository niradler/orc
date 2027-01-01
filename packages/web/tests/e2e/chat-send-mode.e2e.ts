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
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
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
  test(`@sanity Goal follows up in the same chat at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    await panel.getByTestId("chat-input").fill("Reply with exactly: FIRST.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("chat-message-content").last()).toHaveText("FIRST");
    await expect(panel).toHaveAttribute("data-streaming", "false");
    await expect(panel.getByTestId("goal-enable")).toHaveCount(0);
    await expect(panel.getByTestId("goal-status")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("idle.png") });
    await panel.getByTestId("chat-input").fill("/goal Run the checkout tests.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("goal-decision").last()).toContainText("Goal complete");
    await expect(panel.getByTestId("goal-decision")).toHaveCount(2);
    await expect(
      panel.getByTestId("chat-message-agent").filter({ hasText: "Goal review" }).last(),
    ).toBeInViewport();
    await expect(
      panel
        .getByTestId("chat-message-content")
        .filter({ hasText: "Run the checkout tests and report" })
        .last(),
    ).not.toContainText(/Supervisor|Goal review/);
    await expect(panel).not.toContainText("Supervisor");
    await page.screenshot({ path: testInfo.outputPath(`review-${width}.png`) });
    if (width === 1440) {
      await page.addInitScript(() => localStorage.setItem("orc_theme", "light"));
      await page.reload();
      await expect(panel.getByTestId("goal-decision").last()).toContainText("Goal complete");
      await page.screenshot({ path: testInfo.outputPath("review-light.png") });
    }
    await panel.getByTestId("goal-receipt").click();
    await expect(page.getByTestId("goal-details")).toContainText("3 model calls");
    await page.keyboard.press("Escape");
    await panel.getByTestId("chat-input").fill("Reply with exactly: SECOND.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel.getByTestId("chat-message-content").last()).toHaveText("SECOND");
    await expect(panel.getByTestId("goal-decision")).toHaveCount(2);
    await expect(panel.getByTestId("goal-status")).toHaveCount(0);
    await openChatSettings(page, "customize");
    await expect(page.getByTestId("chat-send-mode")).toBeVisible();
    await page.keyboard.press("Escape");
    if (width === 1440) await page.screenshot({ path: testInfo.outputPath("goal-light.png") });
  });
}

for (const width of [390, 1440]) {
  test(`Goal can use the provider's own goal at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    await panel.getByTestId("chat-input").fill("/goal");
    await panel.getByTestId("chat-send-button").click();
    await page.getByTestId("goal-condition").fill("Run the checkout tests.");
    await expect(page.getByTestId("goal-driver-orc")).toBeChecked();
    await expect(page.getByTestId("goal-options")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`driver-orc-${width}.png`) });
    await page.getByTestId("goal-driver-provider").check({ force: true });
    await expect(page.getByTestId("goal-options")).toHaveCount(0);
    await expect(page.getByTestId("goal-agent-model-button")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`driver-provider-${width}.png`) });
    await page.getByTestId("goal-start").click();
    await expect(panel.getByTestId("goal-decision")).toHaveCount(1);
    await expect(panel.getByTestId("goal-decision")).toContainText("Goal complete");
    await panel.getByTestId("goal-receipt").click();
    await expect(page.getByTestId("goal-driver")).toContainText("goal");
    await expect(page.getByTestId("goal-details")).toContainText("All requested checks passed.");
    await expect(page.getByTestId("goal-budget")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`provider-complete-${width}.png`) });
  });
}

for (const width of [390, 1440]) {
  test(`Goal control preserves the draft, customizes and pauses at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const input = panel.getByTestId("chat-input");
    await input.fill("/goa");
    const option = page.getByTestId("chat-prompt-option").filter({ hasText: "Set an outcome" });
    await option.click();
    await expect(input).toHaveValue("/goal ");
    const send = panel.getByTestId("chat-send-button");
    await send.click();
    const badge = panel.getByTestId("goal-receipt");
    await page.getByTestId("goal-condition").fill("Run the checkout tests.");
    await page.screenshot({ path: testInfo.outputPath("new.png") });
    const help = page.getByTestId("goal-help");
    if (width === 390) await help.click();
    else await help.focus();
    await expect(page.getByTestId("goal-help-content")).toContainText("incur costs");
    await page.keyboard.press("Escape");
    await page.getByTestId("goal-agent-model-button").click();
    await page.screenshot({ path: testInfo.outputPath("picker.png") });
    await page.getByTestId("chat-picker-tab-agent").click();
    await page.getByTestId("goal-agent-option-codex").click();
    await expect(page.getByTestId("goal-model-option-custom")).toHaveCount(0);
    await page.getByTestId("goal-model-option-terra").click();
    await expect(page.getByTestId("goal-model-current")).toHaveText("Terra");
    await expect(page.getByTestId("goal-profile")).toHaveCount(0);
    await page.getByTestId("goal-options").click();
    await expect(page.getByTestId("goal-profile").locator("option:checked")).toHaveText(
      "Supervisor",
    );
    await expect(page.getByTestId("goal-limit")).toHaveValue("8");
    await expect(page.getByTestId("goal-stops")).toHaveValue("5");
    await page.screenshot({ path: testInfo.outputPath(`defaults-${width}.png`) });
    const limitsHelp = page.getByTestId("goal-limits-help");
    if (width === 390) await limitsHelp.click();
    else await limitsHelp.hover();
    await expect(page.getByTestId("goal-limits-help-content")).toContainText("automatic prompt");
    await page.keyboard.press("Escape");
    await page.getByTestId("goal-stops").selectOption("3");
    await page.getByTestId("goal-limit").selectOption("2");
    await page.getByTestId("goal-instructions").fill("Verify the checkout total.");
    await page.screenshot({ path: testInfo.outputPath(`prompt-${width}.png`) });
    await page.getByTestId("goal-start").click();
    await expect(badge).toContainText("Goal complete");
    await expect(badge).toContainText("1/1 met");
    const id = new URL(page.url()).searchParams.get("chatThread");
    await page.route(`**/api/chat/threads/${id}{,?window=tail*}`, async (route) => {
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
    await expect(badge).toContainText("Goal");
    await expect(badge).toContainText("1/1 met");
    await badge.click();
    await expect(page.getByTestId("goal-budget")).toContainText("1/3 stops · 1/2 messages");
    await expect(page.getByTestId("goal-details")).toContainText("All 12 passed");
    await page.getByTestId("goal-work").locator("summary").click();
    await expect(page.getByTestId("goal-work")).toContainText("Pass mobile checks");
    await expect(page.getByTestId("goal-work").getByRole("link").last()).toHaveAttribute(
      "href",
      "https://github.com/demo/checkout/pull/42",
    );
    await page.screenshot({ path: testInfo.outputPath(`state-${width}.png`) });
    const checks = page.getByTestId("goal-checklist");
    await expect(checks).toContainText("1/1 met");
    await expect(checks).toBeVisible();
    await expect(checks).toContainText("All 12 passed");
    const history = page.getByTestId("goal-history");
    await history.locator("summary").click();
    await expect(history).toContainText(
      "Run the checkout tests and report the pass and failure counts.",
    );
    await expect(history).toContainText("All 12 passed");
    await page.keyboard.press("Escape");
    await input.fill("A new request");
    await expect(input).toHaveValue("A new request");
  });
}

test("queued user input takes priority over Goal follow-ups @sanity", async ({ page, request }) => {
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  const input = panel.getByTestId("chat-input");
  await input.fill("/goal Process twelve batches. Respond after 1500ms.");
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

for (const width of [390, 1440]) {
  test(`Goal command, edit, reload and clear at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 760 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const input = panel.getByTestId("chat-input");
    await input.fill("/goal");
    await panel.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("goal-condition")).toBeVisible();
    await page.keyboard.press("Escape");
    await input.fill("/goal Run the checkout tests.");
    await panel.getByTestId("chat-send-button").click();
    const badge = panel.getByTestId("goal-receipt");
    await expect(badge).toContainText("Goal complete");
    await expect(panel.getByTestId("goal-decision")).toHaveCount(2);
    await page.reload();
    await expect(badge).toContainText("Goal complete");
    await input.fill("Keep this draft");
    await badge.click();
    await page.getByTestId("goal-settings").click();
    const condition = page.getByTestId("goal-condition");
    await expect(condition).toHaveValue("Run the checkout tests.");
    await condition.fill("Reply with exactly: UPDATED.");
    await page.getByTestId("goal-start").click();
    await expect(panel.getByTestId("chat-message-content").last().locator("p")).toHaveText(
      "UPDATED",
    );
    await expect(badge).toContainText("Goal complete");
    await expect(input).toHaveValue("Keep this draft");
    await badge.click();

    await expect(page.getByTestId("goal-details")).toContainText("UPDATED");
    await page.screenshot({ path: testInfo.outputPath(`goal-${width}.png`) });
    await page.getByTestId("goal-clear").click();
    await page.getByTestId("goal-delete").click();
    await expect(badge).toHaveCount(0);
    await expect(panel.getByTestId("goal-status")).toHaveCount(0);
    await expect(input).toHaveValue("Keep this draft");
  });
}

test("Goal shows the plan while working and a queued replacement owns the next turn", async ({
  page,
  request,
}) => {
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  const input = panel.getByTestId("chat-input");
  await input.fill("/goal Process twelve batches. Respond after 3000ms.");
  await panel.getByTestId("chat-send-button").click();
  await expect(page).toHaveURL(/chatThread=/);
  const id = new URL(page.url()).searchParams.get("chatThread");
  await expect(panel.getByTestId("goal-elapsed")).toBeVisible();
  await panel.getByTestId("goal-status").click();
  await expect(page.getByTestId("goal-checklist")).toContainText("0/1 met");
  await page.getByTestId("goal-settings").click();
  await page.getByTestId("goal-condition").fill("Reply with exactly: REPLACED.");
  await page.getByTestId("goal-start").click();
  await expect(panel.getByTestId("chat-message-queue")).toBeVisible();
  await expect(panel.getByTestId("goal-receipt")).toContainText("Goal complete");
  const snapshot = await (await request.get(`/api/chat/threads/${id}`, { headers })).json();
  expect(snapshot.supervision.request).toBe("Reply with exactly: REPLACED.");
  expect(snapshot.messages.filter((m: { role: string }) => m.role === "user")).toHaveLength(2);
  expect(snapshot.messages.at(-1).content).toBe("REPLACED");
});

for (const width of [390, 1440]) {
  test(`Goal command during an ordinary reply queues an explicit assignment at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const release = await holdChatStream(page);
    try {
      await panel.getByTestId("chat-input").fill("Reply with exactly: FIRST.");
      await panel.getByTestId("chat-send-button").click();
      await expect(page).toHaveURL(/chatThread=/);
      await panel.getByTestId("chat-input").fill("/goal");
      await panel.getByTestId("chat-send-button").click();
      await page.screenshot({ path: testInfo.outputPath("during-reply.png") });
      await expect(page.getByTestId("goal-start")).toHaveText("Queue goal", { timeout: 2000 });
      await page.getByTestId("goal-condition").fill("Run the checkout tests.");
      await page.getByTestId("goal-start").click();
      await expect(panel.getByTestId("chat-message-queue")).toContainText(
        "Run the checkout tests.",
      );
      await expect(panel.getByTestId("goal-status")).toHaveCount(0);
    } finally {
      await release();
    }
    await expect(panel.getByTestId("goal-receipt")).toContainText("Goal complete");
    await panel.getByTestId("goal-receipt").click();
    await page.getByTestId("goal-history").locator("summary").click();
    await expect(page.getByTestId("goal-details")).toContainText(
      "Run the checkout tests and report",
    );
    await page.screenshot({ path: testInfo.outputPath("follow-up.png") });
  });
}

for (const width of [390, 1440]) {
  test(`Goal exposes a blocker and keeps controls reachable at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    await panel.getByTestId("chat-input").fill("/goal Blocked checkout.");
    await panel.getByTestId("chat-send-button").click();
    const status = panel.getByTestId("goal-status");
    await expect(status).toContainText("Needs input");
    const id = new URL(page.url()).searchParams.get("chatThread");
    let preview = true;
    await page.route(`**/api/chat/threads/${id}{,?window=tail*}`, async (route) => {
      const response = await route.fetch();
      const thread = await response.json();
      if (preview) {
        thread.supervision.startedAt = Date.now() - 411000;
        thread.supervision.endedAt = Date.now();
        thread.supervision.request =
          "Verify checkout totals and test refunds on desktop and mobile.";
        thread.supervision.remaining = "Choose a test account for the mobile refund.";
        thread.supervision.checklist = [
          {
            requirement: "Verify checkout totals",
            status: "met",
            evidence: "Desktop and mobile matched.",
          },
          {
            requirement: "Test desktop refunds",
            status: "met",
            evidence: "The full amount was returned.",
          },
          {
            requirement: "Test mobile refunds",
            status: "blocked",
            evidence: thread.supervision.remaining,
          },
        ];
        const [user, worker, review, answer] = thread.messages;
        user.content = thread.supervision.request;
        worker.content =
          "Checkout totals match on both devices. The desktop refund test passed. I can run the mobile case next.";
        review.content =
          "Mobile refunds are still untested. Run that case and check the balance after the refund.";
        answer.content = "Which account should I use for the mobile refund test?";
        return route.fulfill({ response, json: thread });
      }
      thread.supervision.request = `Verify checkout totals and test refunds on desktop and mobile. ${"Check that refunded balances return to zero. ".repeat(32)}`;
      await route.fulfill({ response, json: thread });
    });
    await page.reload();
    await expect(status).toContainText("2/3 met");
    await expect(status).toContainText("6m 51s");
    await page.screenshot({ path: testInfo.outputPath("progress.png") });
    await status.click();
    await expect(page.getByTestId("goal-checklist")).toContainText("Test mobile refunds");
    await page.screenshot({ path: testInfo.outputPath("plan.png") });
    await page.keyboard.press("Escape");
    preview = false;
    await page.reload();
    await expect(panel.getByTestId("goal-summary")).toContainText("requires a user decision");
    await page.screenshot({ path: testInfo.outputPath("blocked.png") });
    await status.click();
    await page.screenshot({ path: testInfo.outputPath("sheet.png") });
    await expect(page.getByTestId("goal-details")).toContainText("Why it stopped");

    await expect(page.getByTestId("goal-checklist")).toBeInViewport();
    await page.getByTestId("goal-more").click();
    const scroll = page.getByTestId("goal-details");
    expect(
      await scroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop > 0 && el.scrollWidth <= el.clientWidth;
      }),
    ).toBe(true);
    await expect(page.getByTestId("goal-clear")).toBeInViewport();
    await expect(page.getByTestId("goal-pause")).toBeInViewport();
    await page.getByTestId("goal-settings").click();
    await expect(page.getByTestId("goal-model")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("editor.png") });
    await page.keyboard.press("Escape");
    await status.click();
    await page.getByTestId("goal-pause").click();
    await expect(status).toContainText("Paused");
    await status.click();
    await expect(page.getByTestId("goal-resume")).toBeEnabled();
    await page.getByTestId("goal-resume").click();
    await expect(status).toContainText("Needs input");
  });
}
