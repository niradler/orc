import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { holdChatStream } from "./_chat-stream";
import {
  closeChatHistory,
  hideSession,
  openChatActions,
  openChatHistory,
  openChatSurface,
} from "./_chat-ui";
import { pauseBrowserClock } from "./_clock";
import { API_SECRET, leavePhoneChatViaNav } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
test.beforeEach(async ({ page, request }) => {
  await request.patch("/api/settings", {
    headers,
    data: { chat: ChatSettingsSchema.parse({ sendWhileRunning: "queue" }) },
  });
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
  }, API_SECRET);
  await page.goto("/tasks?chat=open");
});

async function send(panel: Locator, text: string) {
  await panel.getByTestId("chat-input").fill(text);
  await panel.getByTestId("chat-send-button").click();
}
async function expandQueue(panel: Locator) {
  const queue = panel.getByTestId("chat-message-queue");
  if ((await queue.getAttribute("open")) === null)
    await panel.getByTestId("chat-queue-toggle").click();
}
function posts(page: Page) {
  const values: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/chat/stream"))
      values.push(request.postDataJSON().messages[0].content);
  });
  return values;
}

test("keeps accepting messages while running and drains edited messages in order", async ({
  page,
}) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  const release = await holdChatStream(page);
  const pending = panel.getByTestId("chat-queued-message");
  try {
    await send(panel, "Respond after 2500ms. Reply with exactly: FIRST.");
    await expect(panel).toHaveAttribute("data-streaming", "true");
    await expect(panel.getByTestId("chat-input")).toBeEnabled();
    await send(panel, "Reply with exactly: ORIGINAL.");
    await send(panel, "Reply with exactly: THIRD.");
    await expect(pending).toHaveCount(2);
    await expect(panel.getByTestId("chat-pending-count")).toHaveText("2 pending");
    await expandQueue(panel);
    await pending.first().getByTestId("chat-queued-edit").click();
    await pending.first().getByTestId("chat-queued-input").fill("Reply with exactly: EDITED.");
  } finally {
    await release();
  }
  await expect(panel).toHaveAttribute("data-streaming", "false");
  expect(sent).toHaveLength(1); // editing reserves the pending entry even when the turn finishes
  await pending.first().getByTestId("chat-queued-save").click();
  await expect(pending).toHaveCount(0);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  expect(sent).toEqual([
    "Respond after 2500ms. Reply with exactly: FIRST.",
    "Reply with exactly: EDITED.",
    "Reply with exactly: THIRD.",
  ]);
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("THIRD");
});

test("force send stops the live run and prioritizes the selected message once", async ({
  page,
}) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 10000ms. Reply with exactly: INTERRUPTED.");
  await expect(page).toHaveURL(/chatThread=/);
  await send(panel, "Reply with exactly: LATER.");
  await send(panel, "Reply with exactly: NOW.");
  const cancelled = page.waitForResponse((response) =>
    /\/chat\/runs\/[^/]+\/cancel$/.test(response.url()),
  );
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-message").nth(1).getByTestId("chat-queued-force").click();
  expect((await cancelled).ok()).toBe(true);
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expect(panel).toHaveAttribute("data-streaming", "false");
  expect(sent.slice(1)).toEqual(["Reply with exactly: NOW.", "Reply with exactly: LATER."]);
});

async function holdQueueWrite(page: Page) {
  // Hold the write lock without changing the stored messages.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("orc-chat-queue");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("pending"))
            return reject(new Error("Missing queue store"));
          const tx = db.transaction("pending", "readwrite");
          const store = tx.objectStore("pending");
          let held = true;
          window.addEventListener(
            "finish-queue-write",
            () => {
              held = false;
            },
            { once: true },
          );
          tx.oncomplete = () => db.close();
          const wait = () => {
            if (held) store.count().onsuccess = wait;
          };
          wait();
          resolve();
        };
      }),
  );
}

test("a pending entry is confirmed only after the browser commits the write", async ({ page }) => {
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Reply with exactly: READY.");
  await expect(panel.getByTestId("chat-message-content").last()).toHaveText("READY");
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await send(panel, "Respond after 10000ms. Reply with exactly: HOLD.");
  await expect(panel.getByTestId("chat-cancel-button")).toBeVisible();
  await holdQueueWrite(page);
  try {
    await send(panel, "Keep me after reload");
    await expect(panel.getByTestId("chat-queue-saving")).toBeVisible();
    await expect(panel.getByTestId("chat-pending-count")).toHaveCount(0);
    expect(
      await page.evaluate(
        () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
      ),
    ).toBe(true);
  } finally {
    await page.evaluate(() => window.dispatchEvent(new Event("finish-queue-write")));
  }
  await expect(panel.getByTestId("chat-pending-count")).toHaveText("1 pending");
  await page.reload();
  await expect(panel.getByTestId("chat-pending-count")).toContainText("Paused");
  await panel.getByTestId("chat-cancel-button").click();
  await expandQueue(panel);
  await expect(panel.getByTestId("chat-queued-message")).toHaveText(/Keep me after reload/);
});

test("a stopped queue survives browser reload and sends the original id only once", async ({
  page,
}) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 10000ms. Reply with exactly: HOLD.");
  await expect(page).toHaveURL(/chatThread=/);
  await send(panel, "Reply with exactly: SURVIVED.");
  await panel.getByTestId("chat-cancel-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-pending-count")).toContainText("Paused");
  await page.reload();
  await expect(panel.getByTestId("chat-pending-count")).toContainText("1 pending");
  await expect(panel.getByTestId("chat-pending-count")).toContainText("Paused");
  await expandQueue(panel);
  await expect(panel.getByTestId("chat-queued-message")).toContainText("SURVIVED");
  await panel.getByTestId("chat-queued-force").click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("SURVIVED");
  await page.reload();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("SURVIVED");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  expect(sent.filter((text) => text.includes("SURVIVED"))).toHaveLength(1);
});

test("a second tab cannot send a message removed in the first tab", async ({ page }) => {
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 10000ms. Reply with exactly: HOLD.");
  await expect(page).toHaveURL(/chatThread=/);
  await send(panel, "Cancelled elsewhere");
  const other = await page.context().newPage();
  const cancellations: string[] = [];
  other.on("request", (r) => {
    if (r.url().endsWith("/cancel")) cancellations.push(r.url());
  });
  const sent = posts(other);
  await other.goto(page.url());
  const stale = other.getByTestId("chat-panel");
  await expect(stale.getByTestId("chat-pending-count")).toContainText("Paused");
  await expect(stale).toHaveAttribute("data-streaming", "true");
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-remove").click();
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expandQueue(stale);
  await stale.getByTestId("chat-queued-force").click();
  await expect(stale.getByTestId("chat-error")).toContainText(/reload/i);
  expect(cancellations).toEqual([]);
  await expect(panel).toHaveAttribute("data-streaming", "true");
  await panel.getByTestId("chat-cancel-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await other.reload();
  await expect(stale.getByTestId("chat-message-content").first()).toContainText("HOLD");
  await expect(stale.getByTestId("chat-queued-message")).toHaveCount(0);
  expect(sent).toEqual([]);
});

for (const failure of ["blocked", "full"])
  test(`chat still sends when browser storage is ${failure}`, async ({ page }) => {
    if (failure === "full")
      await page.addInitScript(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          const result = put.apply(this, args);
          if (this.name === "pending") this.transaction.abort();
          return result;
        };
      });
    else
      await page.addInitScript(() =>
        Object.defineProperty(window, "indexedDB", {
          get() {
            throw new DOMException("blocked", "SecurityError");
          },
        }),
      );
    await page.reload();
    const panel = page.getByTestId("chat-panel");
    for (const text of ["FIRST", "SECOND", "THIRD"]) {
      await send(panel, `Reply with exactly: ${text}`);
      await expect(panel.getByTestId("chat-message-content").last()).toHaveText(text);
      await expect(panel).toHaveAttribute("data-streaming", "false");
    }
    await expect(panel.getByTestId("chat-error")).toContainText("storage unavailable");
  });

test("Stop holds pending messages until explicitly forced", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 10000ms. Reply with exactly: STOP.");
  await send(panel, "Reply with exactly: PENDING.");
  await panel.getByTestId("chat-cancel-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
  expect(sent).toHaveLength(1);
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-force").click();
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("PENDING");
  expect(sent).toHaveLength(2);
});

test("queued messages stay with their background conversation across refresh", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "BACKGROUND. Respond after 2500ms. Reply with exactly: BACKGROUND.");
  await expect(page).toHaveURL(/chatThread=/);
  await send(panel, "Reply with exactly: QUEUED.");
  await openChatActions(page);
  await page.getByTestId("chat-refresh-button").click();
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
  await panel.getByTestId("chat-clear-button").click();
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await send(panel, "Reply with exactly: OTHER.");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("OTHER");
  await openChatHistory(page);
  await expect(
    page.getByTestId("chat-session-list").getByTestId("chat-tab").filter({ hasText: "BACKGROUND" }),
  ).toHaveAttribute("data-state", "done");
  await page
    .getByTestId("chat-session-list")
    .getByTestId("chat-tab")
    .filter({ hasText: "BACKGROUND" })
    .getByTestId("chat-session-select")
    .click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("QUEUED");
  expect(sent).toHaveLength(3);
});

for (const saved of [false, true]) {
  test(`forcing before a run is named waits for cancellation in a ${saved ? "saved" : "new"} chat`, async ({
    page,
  }) => {
    const panel = page.getByTestId("chat-panel");
    if (saved) {
      await send(panel, "Reply with exactly: READY.");
      await expect(panel.getByTestId("chat-message-content").last()).toHaveText("READY");
      await expect(panel).toHaveAttribute("data-streaming", "false");
    }
    const sent = posts(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    await page.route("**/api/chat/stream", async (route) => {
      if (first) {
        first = false;
        await held;
      }
      await route.continue();
    });
    const streamed = page.waitForRequest(
      (request) => request.method() === "POST" && request.url().endsWith("/api/chat/stream"),
    );
    await send(panel, "Respond after 10000ms. Reply with exactly: DELAYED.");
    await streamed;
    await send(panel, "Reply with exactly: FORCED.");
    await expandQueue(panel);
    if (saved) await holdQueueWrite(page);
    await panel.getByTestId("chat-queued-force").click();
    expect(sent).toHaveLength(1);
    const cancelled = page.waitForRequest((request) =>
      /\/chat\/runs\/[^/]+\/cancel$/.test(request.url()),
    );
    const named = page.waitForResponse("**/api/chat/stream");
    release();
    await named;
    if (saved) {
      await expect(panel.getByTestId("chat-queue-saving")).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event("finish-queue-write")));
    }
    await cancelled;
    await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
    await expect(panel.getByTestId("chat-message-content").last()).toContainText("FORCED");
    expect(sent).toHaveLength(2);
  });
}

test("a failed stop leaves the queue pending and displays the error", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 3000ms. Reply with exactly: RUNNING.");
  await expect(page).toHaveURL(/chatThread=/);
  await send(panel, "Reply with exactly: PENDING.");
  await page.route("**/api/chat/runs/*/cancel", (route) =>
    route.fulfill({ status: 503, json: { error: "Unable to stop" } }),
  );
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-force").click();
  await expect(panel.getByTestId("chat-error")).toContainText("Unable to stop");
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
  expect(sent).toHaveLength(1);
});

test("queued editing rejects blank text and cancelling retains the original", async ({ page }) => {
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 2000ms. Reply with exactly: FIRST.");
  await send(panel, "Reply with exactly: ORIGINAL.");
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-edit").click();
  await panel.getByTestId("chat-queued-input").fill("   ");
  await expect(panel.getByTestId("chat-queued-save")).toBeDisabled();
  await expect(panel.getByTestId("chat-queued-force")).toHaveCount(0);
  await panel.getByTestId("chat-queued-edit-cancel").click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("ORIGINAL");
});

test("mobile composer queues messages without overflowing", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 2000ms. Reply with exactly: MOBILE.");
  await send(panel, "x".repeat(200));
  await expect(panel.getByTestId("chat-queue-toggle")).toBeVisible();
  await expect(panel.getByTestId("chat-queued-content")).not.toBeVisible();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("desktop Enter queues, Shift+Enter inserts a newline, and whitespace does not send", async ({
  page,
}) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Respond after 3000ms. Reply with exactly: FIRST.");
  const input = panel.getByTestId("chat-input");
  await input.fill("line one");
  await input.press("Shift+Enter");
  await input.press("x");
  await expect(input).toHaveValue("line one\nx");
  await input.press("Enter");
  await expect(panel.getByTestId("chat-queued-content")).toHaveText("line one\nx");
  await expect(input).toHaveValue("");
  await input.fill("   ");
  await expect(panel.getByTestId("chat-send-button")).toBeDisabled();
  await input.press("Enter");
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
  expect(sent).toHaveLength(1);
});

test("a rejected turn pauses the rest of the queue without retrying POST", async ({ page }) => {
  const sent = posts(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/chat/stream", async (route) => {
    await held;
    await route.fulfill({ status: 400, json: { error: "Rejected turn" } });
  });
  const panel = page.getByTestId("chat-panel");
  await send(panel, "FIRST");
  await send(panel, "KEEP PENDING");
  release();
  await expect(panel.getByTestId("chat-error")).toContainText("Rejected turn");
  await expect(panel).toHaveAttribute("data-streaming", "false");
  // The rejected first send returns to the queue head ahead of the pending one.
  await expect(panel.getByTestId("chat-queued-content")).toHaveText(["FIRST", "KEEP PENDING"]);
  expect(sent).toHaveLength(1);
});

test("closing a conversation cannot dispatch its pending message", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  const release = await holdChatStream(page);
  try {
    await send(panel, "Reply with exactly: FIRST.");
    await expect(page).toHaveURL(/chatThread=/);
    await send(panel, "NEVER SENT");
    await expect(panel.getByTestId("chat-queued-message")).toHaveCount(1);
    await openChatHistory(page);
    await hideSession(page, page.getByTestId("chat-session-list").getByTestId("chat-tab"));
    await closeChatHistory(page);
  } finally {
    await release();
  }
  await send(panel, "Respond after 2500ms. Reply with exactly: OTHER.");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("OTHER");
  expect(sent).toHaveLength(2);
  expect(sent).not.toContain("NEVER SENT");
});

test("should retain mobile drafts and pending edits when hiding and reopening chat", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  await panel.getByTestId("chat-input").fill("Unsent mobile draft");
  // The phone chat page has no close button: navigation moves to another page.
  await leavePhoneChatViaNav(page, "tasks");
  await openChatSurface(page);
  await expect(panel.getByTestId("chat-input")).toHaveValue("Unsent mobile draft");
  const release = await holdChatStream(page);
  try {
    await send(panel, "Respond after 1500ms. Reply with exactly: FIRST.");
    await send(panel, "ORIGINAL");
    await expandQueue(panel);
    await panel.getByTestId("chat-queued-edit").click();
    await panel.getByTestId("chat-queued-input").fill("Saved after reopening");
    await leavePhoneChatViaNav(page, "tasks");
    await openChatSurface(page);
    await expect(panel.getByTestId("chat-queued-input")).toHaveValue("Saved after reopening");
    await panel.getByTestId("chat-queued-save").click();
  } finally {
    await release();
  }
  await expect(panel.getByTestId("chat-message-content").last()).toContainText(
    "Saved after reopening",
  );
});

test("should keep the composer draft when switching to fullscreen and back", async ({ page }) => {
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  await panel.getByTestId("chat-input").fill("Unsent desktop draft");
  await panel.getByTestId("chat-fullscreen-button").click();
  await expect(panel.getByTestId("chat-input")).toHaveValue("Unsent desktop draft");
  await page.goBack();
  await expect(panel.getByTestId("chat-input")).toHaveValue("");
  await page.goForward();
  await expect(panel.getByTestId("chat-input")).toHaveValue("Unsent desktop draft");
});

for (const width of [390, 1440]) {
  test(`should remove pending and edited messages without dispatching them at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    const sent = posts(page);
    const release = await holdChatStream(page);
    const pending = panel.getByTestId("chat-queued-message");
    try {
      await send(panel, "Respond after 3000ms. Reply with exactly: FIRST.");
      await send(panel, "REMOVE FIRST");
      await send(panel, "REMOVE WHILE EDITING");
      await send(panel, "Reply with exactly: KEEP ONE.");
      await send(panel, "Reply with exactly: KEEP TWO.");
      await expandQueue(panel);
      await pending.first().getByTestId("chat-queued-remove").click();
      await expect(pending).toHaveCount(3);
      await pending.first().getByTestId("chat-queued-edit").click();
      await panel.getByTestId("chat-queued-input").fill("UNSAVED REMOVED EDIT");
      await pending.first().getByTestId("chat-queued-remove").click();
      await expect(panel.getByTestId("chat-queued-input")).toHaveCount(0);
      await expect(panel.getByTestId("chat-pending-count")).toHaveText("2 pending");
    } finally {
      await release();
    }
    await expect(panel).toHaveAttribute("data-streaming", "false");
    await expect(pending).toHaveCount(0);
    expect(sent).toEqual([
      "Respond after 3000ms. Reply with exactly: FIRST.",
      "Reply with exactly: KEEP ONE.",
      "Reply with exactly: KEEP TWO.",
    ]);
  });

  test(`should keep the queue compact and collapsed by default at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.getByTestId("chat-panel").filter({ visible: true });
    await send(panel, "Respond after 10000ms. Reply with exactly: FIRST.");
    await send(panel, "A long pending message ".repeat(20));
    await send(panel, "Second pending message");
    const queue = panel.getByTestId("chat-message-queue");
    const toggle = panel.getByTestId("chat-queue-toggle");
    await expect(toggle).toHaveText("2 pending");
    await expect(panel.getByTestId("chat-working-timer")).toBeVisible();
    await expect(panel.getByTestId("chat-header-state")).toHaveCount(0);
    await expect(queue).not.toHaveAttribute("open");
    expect((await queue.boundingBox())?.height).toBeLessThanOrEqual(46);
    await page.screenshot({ path: testInfo.outputPath("pending-collapsed.png") });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(queue).toHaveAttribute("open");
    const rows = panel.getByTestId("chat-queued-message");
    await expect(rows.first().getByTestId("chat-queued-edit")).toBeVisible();
    // Force send stops the turn, so it must not read as another move-up arrow.
    await expect(rows.first().getByTestId("chat-queued-force")).toHaveAttribute(
      "aria-label",
      "Send now, stopping this response",
    );
    expect((await rows.first().boundingBox())?.height).toBeLessThanOrEqual(46);
    expect(await queue.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    if (width < 640) {
      for (const action of ["up", "down", "edit", "force", "remove"]) {
        const box = await rows.first().getByTestId(`chat-queued-${action}`).boundingBox();
        expect(box?.width).toBeGreaterThanOrEqual(44);
        expect(box?.height).toBeGreaterThanOrEqual(44);
      }
    }
    await page.screenshot({ path: testInfo.outputPath("pending-expanded.png") });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(queue).not.toHaveAttribute("open");
    await send(panel, "Third pending message");
    await expect(toggle).toHaveText("3 pending");
    await expect(queue).not.toHaveAttribute("open");
    await panel.getByTestId("chat-cancel-button").click();
  });
}

test("reordering pending messages changes the order they are sent", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  const release = await holdChatStream(page);
  const pending = panel.getByTestId("chat-queued-message");
  try {
    await send(panel, "Respond after 2500ms. Reply with exactly: FIRST.");
    await expect(panel).toHaveAttribute("data-streaming", "true");
    await send(panel, "Reply with exactly: AAA.");
    await send(panel, "Reply with exactly: BBB.");
    await expandQueue(panel);
    await expect(pending).toHaveCount(2);
    await expect(pending.first().getByTestId("chat-queued-up")).toBeDisabled();
    await expect(pending.nth(1).getByTestId("chat-queued-down")).toBeDisabled();
    await pending.nth(1).getByTestId("chat-queued-up").click();
    await expect(pending.first().getByTestId("chat-queued-content")).toHaveText(
      "Reply with exactly: BBB.",
    );
  } finally {
    await release();
  }
  await expect(pending).toHaveCount(0);
  // The last row leaves the queue before Playwright observes its outgoing POST.
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("AAA");
  await expect(panel).toHaveAttribute("data-streaming", "false");
  expect(sent).toEqual([
    "Respond after 2500ms. Reply with exactly: FIRST.",
    "Reply with exactly: BBB.",
    "Reply with exactly: AAA.",
  ]);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
});

test("a busy session keeps later messages queued and sends them in order", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  await send(panel, "Reply with exactly: READY.");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("READY");
  let attaches = 0;
  page.on("request", (request) => {
    if (/\/api\/chat\/threads\/[^/]+\/live$/.test(request.url())) attaches++;
  });
  let rejected = false;
  let sessionRunning = false;
  await page.route("**/api/chat/stream", async (route) => {
    const content = route.request().postDataJSON()?.messages?.[0]?.content ?? "";
    if (!rejected && content.includes("SECOND")) {
      rejected = true;
      sessionRunning = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "This session is already responding." }),
      });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/chat/threads/*/session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ changed: false, running: sessionRunning, queued: [] }),
    });
  });
  await send(panel, "Reply with exactly: SECOND.");
  await send(panel, "Reply with exactly: THIRD.");
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-pending-count")).toHaveText("2 pending");
  await page.waitForTimeout(1500);
  expect(attaches).toBeLessThanOrEqual(1);
  expect(sent.filter((item) => item.includes("SECOND") || item.includes("THIRD"))).toEqual([
    "Reply with exactly: SECOND.",
  ]);
  sessionRunning = false;
  await expect(panel.getByTestId("chat-queued-message")).toHaveCount(0);
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  expect(sent.filter((item) => item.includes("SECOND") || item.includes("THIRD"))).toEqual([
    "Reply with exactly: SECOND.",
    "Reply with exactly: SECOND.",
    "Reply with exactly: THIRD.",
  ]);
});

for (const width of [1440, 390]) {
  test(`should send again after removing the last busy-held message at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const sent = posts(page);
    const panel = page.getByTestId("chat-panel");
    await pauseBrowserClock(page);
    let busyAttempts = 0;
    await page.route("**/api/chat/stream", async (route) => {
      if (route.request().postDataJSON()?.messages?.[0]?.content === "REMOVE BUSY") {
        busyAttempts++;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: "All chat workers are busy. Try again when a response finishes.",
          }),
        });
        return;
      }
      await route.continue();
    });
    await send(panel, "REMOVE BUSY");
    await expect(panel).toHaveAttribute("data-streaming", "false");
    await expandQueue(panel);
    await page.clock.runFor(1000);
    await expect.poll(() => busyAttempts).toBe(2);
    await expect(panel).toHaveAttribute("data-streaming", "false");
    await expect(panel.getByTestId("chat-message-queue")).toHaveAttribute("open", "");
    await panel.getByTestId("chat-queued-remove").click();
    await expect(panel.getByTestId("chat-message-queue")).toHaveCount(0);
    // Let the previous hold's poll observe the emptied queue before submitting again.
    await page.clock.runFor(1500);
    await send(panel, "Reply with exactly: RECOVERED.");
    await expect(panel.getByTestId("chat-message-content").last()).toContainText("RECOVERED");
    expect(sent).toEqual(["REMOVE BUSY", "REMOVE BUSY", "Reply with exactly: RECOVERED."]);
    await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  });
}

test("a full worker pool retries the queued message without an error", async ({ page }) => {
  const sent = posts(page);
  const panel = page.getByTestId("chat-panel");
  let blocked = true;
  await page.route("**/api/chat/stream", async (route) => {
    const content = route.request().postDataJSON()?.messages?.[0]?.content ?? "";
    if (blocked && content.includes("BUSY")) {
      blocked = false;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "All chat workers are busy. Try again when a response finishes.",
        }),
      });
      return;
    }
    await route.continue();
  });
  await send(panel, "Reply with exactly: BUSY.");
  await send(panel, "Reply with exactly: NEXT.");
  await expect(panel.getByTestId("chat-error")).toHaveCount(0);
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("NEXT");
  expect(sent.filter((item) => item.includes("BUSY") || item.includes("NEXT"))).toEqual([
    "Reply with exactly: BUSY.",
    "Reply with exactly: BUSY.",
    "Reply with exactly: NEXT.",
  ]);
});

test("should hide an emptied paused queue and accept a new message", async ({ page }) => {
  const panel = page.getByTestId("chat-panel");
  const sent = posts(page);
  await send(panel, "Respond after 10000ms. Reply with exactly: FIRST.");
  await send(panel, "REMOVE ME");
  await panel.getByTestId("chat-cancel-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await expandQueue(panel);
  await panel.getByTestId("chat-queued-remove").click();
  await expect(panel.getByTestId("chat-message-queue")).toHaveCount(0);
  expect(sent).toHaveLength(1);
  await send(panel, "Reply with exactly: NEW.");
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("NEW");
  expect(sent).toHaveLength(2);
});
