import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Locator, test } from "@playwright/test";
import { openChatHistory } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
test.beforeEach(async ({ page, request }) => {
  await request.patch("/api/settings", { headers, data: { chat: ChatSettingsSchema.parse({}) } });
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
  }, API_SECRET);
  await page.goto("/tasks?chat=open");
});

async function send(panel: Locator, text: string) {
  await panel.getByTestId("chat-input").fill(text);
  await panel.getByTestId("chat-send-button").click();
}

for (const status of [0, 503]) {
  test(`should restore a first send when its recovery lookup stalls after ${status || "network failure"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: status ? 390 : 1440, height: 900 });
    await page.clock.install();
    await page.reload();
    const panel = page.getByTestId("chat-panel");
    let lookups = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/chat/threads/by-message/**", async (route) => {
      lookups++;
      await held;
      await route.abort().catch(() => {});
    });
    await page.route("**/api/chat/stream", (route) =>
      status
        ? route.fulfill({ status, json: { error: "Preparing the agent" } })
        : route.abort("internetdisconnected"),
    );
    try {
      await send(panel, "Reply with exactly: STALLED.");
      await expect(panel.getByTestId("chat-reconnecting")).toBeVisible();
      await page.clock.fastForward(1_000);
      await expect.poll(() => lookups).toBe(1);
      await page.clock.fastForward((status ? 60_000 : 15_000) - 1_000);
      if (!status) {
        await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending · Not sent");
        await page.clock.fastForward(1_000);
        await expect(panel.getByTestId("chat-reconnecting")).toBeVisible();
        await page.clock.fastForward(15_000);
        await expect(panel.getByTestId("chat-pending-count")).toHaveText(
          "1 pending · Not sent · Paused",
        );
        await expect(panel.getByTestId("chat-error")).toHaveCount(0);
      } else await expect(panel.getByTestId("chat-error")).toContainText("back in the queue");
      const settled = lookups;
      await expect(panel).toHaveAttribute("data-streaming", "false");
      await expect(panel.getByTestId("chat-reconnecting")).toHaveCount(0);
      await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
      await expect(panel.getByTestId("chat-message-content")).toHaveCount(0);
      await page.clock.fastForward(60_000);
      expect(lookups).toBe(settled);
    } finally {
      release();
    }
  });
}

test("should recover the original first send when a queued retry finds its message already stored", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.clock.install();
  await page.reload();
  const panel = page.getByTestId("chat-panel");
  let hidden = true;
  let lookups = 0;
  let sends = 0;
  let retryStatus = 0;
  await page.route("**/api/chat/threads/by-message/**", (route) => {
    lookups++;
    return hidden ? route.fulfill({ status: 404, json: { error: "Not found" } }) : route.fallback();
  });
  await page.route("**/api/chat/stream", async (route) => {
    sends++;
    const response = await route.fetch();
    if (sends === 1) return route.abort("internetdisconnected");
    retryStatus = response.status();
    return route.fulfill({ response });
  });
  await send(panel, "Reply with exactly: ONLY ONCE.");
  await expect(panel.getByTestId("chat-reconnecting")).toBeVisible();
  for (const [index, delay] of [1_000, 2_000, 4_000].entries()) {
    await page.clock.fastForward(delay);
    await expect.poll(() => lookups).toBeGreaterThanOrEqual(index + 1);
  }
  await page.clock.fastForward(8_000);
  await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending · Not sent");
  hidden = false;
  await page.clock.fastForward(1_000);
  await expect.poll(() => retryStatus).toBe(409);
  await page.clock.fastForward(1_000);
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(2);
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("ONLY ONCE");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  expect(sends).toBe(2);
});

test("a send that never reaches the server waits as Not sent and goes out once it is back", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/chat?project=all&sessionList=show");
  await openChatHistory(page, "recents");
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Reply with exactly: FIRST.");
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("FIRST");

  let down = true;
  let sends = 0;
  await page.route(/\/api\/(chat|health)\b/, async (route) => {
    if (route.request().url().endsWith("/chat/stream")) sends++;
    return down ? route.abort("internetdisconnected") : route.fallback();
  });
  await send(panel, "Reply with exactly: RECOVERED.");

  await expect(panel.getByTestId("chat-reconnecting")).toContainText("not sent yet");
  const row = page.locator('[data-history-id][data-active="true"]');
  await expect(row).toHaveAttribute("data-state", "not-sent");
  await expect(panel.getByTestId("chat-activity-status")).toHaveCount(0);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  down = false;
  const pending = panel.getByTestId("chat-queued-message");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(4, { timeout: 30_000 });
  await expect(pending).toHaveCount(0);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("RECOVERED");
  expect(sends).toBe(2);
  await expect(row).not.toHaveAttribute("data-state", "not-sent");
});

test("a resend the server already answered counts as delivered", async ({ page }) => {
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Reply with exactly: FIRST.");
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "false");

  let sends = 0;
  let repeat: unknown;
  await page.route("**/api/chat/stream", async (route) => {
    sends++;
    if (sends === 1) return route.abort("internetdisconnected");
    // The first copy reaches the server only now, ahead of the resend.
    await route.fetch();
    let response = await route.fetch();
    await expect
      .poll(async () => {
        repeat = await response.json().catch(() => null);
        if ((repeat as { code?: string } | null)?.code !== "CHAT_MESSAGE_EXISTS")
          response = await route.fetch();
        return repeat;
      })
      .toMatchObject({ code: "CHAT_MESSAGE_EXISTS" });
    return route.fulfill({ response });
  });
  await send(panel, "Reply with exactly: DELIVERED.");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(4, { timeout: 30_000 });
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("DELIVERED");
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  expect(sends).toBe(2);
});

test("a first send that never reaches the server returns to the queue after a bounded lookup", async ({
  page,
}) => {
  // The recovery window is 15s of backoff; fake timers keep the test fast while
  // the by-message lookups still hit the real server.
  await page.clock.install();
  await page.reload();
  const panel = page.getByTestId("chat-panel");
  let lookups = 0;
  await page.route("**/api/chat/threads/by-message/**", (route) => {
    lookups++;
    return route.fallback();
  });
  await page.route("**/api/chat/stream", (route) => route.abort("internetdisconnected"));
  await send(panel, "Reply with exactly: ORPHAN.");
  await expect(panel.getByTestId("chat-reconnecting")).toBeVisible();
  // Backoff 1s, 2s, 4s, then the 15s window closes before the 8s wait completes.
  // A connectivity wake may add an extra lookup, so counts are lower bounds.
  await page.clock.fastForward(1_000);
  await expect.poll(() => lookups).toBeGreaterThanOrEqual(1);
  await page.clock.fastForward(2_000);
  await expect.poll(() => lookups).toBeGreaterThanOrEqual(2);
  await page.clock.fastForward(4_000);
  await expect.poll(() => lookups).toBeGreaterThanOrEqual(3);
  await page.clock.fastForward(8_000);

  // The server answers, so the message goes out once more before the queue pauses.
  await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending · Not sent");
  await page.clock.fastForward(1_000);
  await expect(panel.getByTestId("chat-reconnecting")).toBeVisible();
  await page.clock.fastForward(15_000);
  await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending · Not sent · Paused");
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-reconnecting")).toHaveCount(0);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  const pending = panel.getByTestId("chat-queued-message");
  await expect(pending).toHaveCount(1);
  if ((await panel.getByTestId("chat-message-queue").getAttribute("open")) === null)
    await panel.getByTestId("chat-queue-toggle").click();
  await expect(pending.getByTestId("chat-queued-content")).toContainText("ORPHAN");
  // No phantom bubble and no adopted thread: the send never landed.
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(0);
  await expect(page).not.toHaveURL(/chatThread=/);
  // Bounded: once the window closes, polling stops for good.
  const settled = lookups;
  expect(settled).toBeGreaterThanOrEqual(3);
  await page.clock.fastForward(30_000);
  expect(lookups).toBe(settled);
});

test("a first send whose response is lost adopts the thread the server created", async ({
  page,
}) => {
  const panel = page.getByTestId("chat-panel");
  await page.route("**/api/chat/stream", async (route) => {
    await route.fetch();
    return route.abort("internetdisconnected");
  });
  await send(panel, "Reply with exactly: ADOPTED.");
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(2);
  await expect(panel.getByTestId("chat-message-content").first()).toContainText("ADOPTED");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("ADOPTED");
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
});

test("a first send lost mid-turn adopts the thread and streams the running reply", async ({
  page,
}) => {
  const panel = page.getByTestId("chat-panel");
  let attaches = 0;
  await page.route("**/api/chat/threads/*/live", (route) => {
    attaches++;
    return route.fallback();
  });
  await page.route("**/api/chat/stream", async (route) => {
    // Forward in the background so the server starts the turn, then drop the
    // response before the page sees it.
    void route.fetch().catch(() => {});
    return route.abort("internetdisconnected");
  });
  await send(panel, "Reply with exactly: RUNNING. reply after 3000ms");
  await expect(page).toHaveURL(/chatThread=/);
  await expect(panel).toHaveAttribute("data-streaming", "true");
  await expect(panel.getByTestId("chat-message-content").first()).toContainText("RUNNING");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("RUNNING", {
    timeout: 15_000,
  });
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-message-content")).toHaveCount(2);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  expect(attaches).toBeGreaterThanOrEqual(1);
});
