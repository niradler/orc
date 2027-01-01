import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import {
  closeChatHistory,
  hideSession,
  openChatActions,
  openChatHistory,
  sessionViewAction,
} from "./_chat-ui";
import { API_SECRET } from "./_helpers";

declare global {
  interface Window {
    reconnectTest: {
      state: {
        posts: number;
        attaches: number;
        cancels: number;
        reads: number;
        finished: boolean;
        denied: boolean;
        unavailable: boolean;
        readFailures: number;
      };
      drop(error: boolean): void;
      finish(connected?: boolean): void;
    };
  }
}

test.beforeEach(async ({ page }) => {
  await page.clock.install();
  const thread: ChatThread = {
    id: "10000000-0000-4000-8000-000000000011",
    title: "Reconnect fixture",
    config: ChatSettingsSchema.parse({ agent: "codex" }),
    backend: "codex-cli",
    runtimeId: "reconnect-native",
    sourceId: null,
    cwd: "/fixture",
    host: null,
    messages: [{ id: "user", role: "user", content: "Long run", timestamp: Date.now() }],
    updatedAt: Date.now(),
  };
  await page.addInitScript(
    ({ thread, secret }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      const original = window.fetch.bind(window);
      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const state = {
        posts: 0,
        attaches: 0,
        cancels: 0,
        reads: 0,
        finished: false,
        denied: false,
        unavailable: false,
        readFailures: 0,
      };
      const emit = (event: unknown) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      Object.assign(window, {
        reconnectTest: {
          state,
          drop(error: boolean) {
            if (error) controller.error(new TypeError("Network connection lost"));
            else controller.close();
          },
          finish(connected = true) {
            state.finished = true;
            thread.messages.push({
              id: state.finished && thread.messages.length > 1 ? "follow-up" : "reply",
              role: "assistant",
              content: thread.messages.length > 1 ? "Follow-up" : "First Second",
              timestamp: Date.now(),
            });
            if (connected) {
              emit({ type: "text", text: "Second" });
              emit({ type: "done" });
              controller.close();
            }
          },
        },
      });
      window.fetch = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.href,
        );
        if (state.denied && url.pathname === "/api/settings")
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (url.pathname.endsWith("/cancel")) {
          state.cancels++;
          return Response.json({ ok: true });
        }
        if (url.pathname === `/api/chat/threads/${thread.id}`) {
          state.reads++;
          if (sessionStorage.getItem("daemon-restarting"))
            return Response.json({ error: "Restarting" }, { status: 503 });
          if (state.readFailures > 0) {
            state.readFailures--;
            return Response.json({ error: "Restarting" }, { status: 503 });
          }
          return Response.json(thread);
        }
        if (
          url.pathname === "/api/chat/stream" ||
          url.pathname === `/api/chat/threads/${thread.id}/live`
        ) {
          if (url.pathname.endsWith("/live")) {
            state.attaches++;
            if (state.denied) return Response.json({ error: "Unauthorized" }, { status: 401 });
            if (state.unavailable)
              return Response.json({ error: "Temporarily unavailable" }, { status: 503 });
            if (state.finished) return new Response(null, { status: 204 });
          } else {
            state.posts++;
            if (sessionStorage.getItem("history-full"))
              return Response.json(
                { error: "This chat reached its history size limit. Start a new chat." },
                { status: 400 },
              );
          }
          return new Response(
            new ReadableStream({
              start(next) {
                controller = next;
                init?.signal?.addEventListener(
                  "abort",
                  () => next.error(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
                if (sessionStorage.getItem("hold-first-id") && state.attaches === 1) return;
                emit({ type: "thread", thread, runId: "10000000-0000-4000-8000-000000000012" });
                emit({ type: "text", text: "First " });
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        return original(input, init);
      };
    },
    { thread, secret: API_SECRET },
  );
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.goto("/?chat=open");
  await page.getByTestId("chat-input").fill("Long run");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("chat-message-content").last()).toContainText("First");
});

test("a saved chat at the history limit does not suggest reconnecting", async ({ page }) => {
  await page.route("**/api/chat/capabilities?**", (route) =>
    route.fulfill({ json: { capabilities: { permissionModes: [] } } }),
  );
  await page.evaluate(() => {
    window.reconnectTest.finish();
    sessionStorage.setItem("history-full", "1");
  });
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await page.getByTestId("chat-input").fill("Continue this work");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("chat-error")).toHaveText(
    "This chat reached its history size limit. Start a new chat.",
  );
  await expect(page.getByTestId("chat-queued-message")).toContainText("Continue this work");
  expect(await page.evaluate(() => window.reconnectTest.state)).toMatchObject({
    posts: 2,
    attaches: 0,
  });
});

for (const error of [false, true]) {
  test(`reattaches after ${error ? "network error" : "premature EOF"} without duplicating the reply or run`, async ({
    page,
  }) => {
    await page.evaluate((error) => window.reconnectTest.drop(error), error);
    await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
    await page.evaluate(() => window.reconnectTest.finish());
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
    expect(await page.evaluate(() => window.reconnectTest.state.posts)).toBe(1);
    expect(await page.evaluate(() => window.reconnectTest.state.cancels)).toBe(0);
    await expect(page.getByTestId("chat-message-content")).toHaveCount(2);
  });
}

test("Stop survives reconnect before and after a live attachment gets its run ID", async ({
  page,
}) => {
  await page.evaluate(() => sessionStorage.setItem("hold-first-id", "true"));
  await openChatActions(page);
  await page.getByTestId("chat-refresh-button").click();
  const stop = page.getByTestId("chat-cancel-button");
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await stop.click();
  await expect(stop).toBeDisabled();
  expect(await page.evaluate(() => window.reconnectTest.state.cancels)).toBe(0);
  for (const count of [2, 3]) {
    await page.evaluate(() => window.reconnectTest.drop(true));
    await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(count);
    await expect(page.getByTestId("chat-message-content").last()).toContainText("First");
    await expect(stop).toBeDisabled();
    expect(await page.evaluate(() => window.reconnectTest.state.cancels)).toBe(1);
  }
});

test("refresh follows the same live turn and reloads a completed conversation at mobile width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const refresh = page.getByTestId("chat-refresh-button");
  await openChatActions(page);
  await refresh.click();
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await page.evaluate(() => window.reconnectTest.finish());
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await openChatActions(page);
  await refresh.click();
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(2);
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
  await expect(page.getByTestId("chat-message-content")).toHaveCount(2);
  expect(await page.evaluate(() => window.reconnectTest.state.posts)).toBe(1);
  expect(await page.evaluate(() => window.reconnectTest.state.cancels)).toBe(0);
});

test("reloads saved history when the run finishes during a disconnection", async ({ page }) => {
  await page.evaluate(() => {
    window.reconnectTest.drop(false);
    window.reconnectTest.finish(false);
  });
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.reads)).toBeGreaterThan(0);
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
  await expect(page.getByTestId("chat-message-content")).toHaveCount(2);
});

test("a silent stream reconnects after missed heartbeats", async ({ page }) => {
  await page.clock.fastForward(65_001);
  await page.clock.runFor(1_100);
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await page.evaluate(() => window.reconnectTest.finish());
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
});

test("closing a session keeps background reconnect and history without cancelling its agent", async ({
  page,
}) => {
  await page.evaluate(() => window.reconnectTest.drop(false));
  await expect(page.getByTestId("chat-reconnecting")).toBeVisible();
  await openChatHistory(page);
  await hideSession(page, page.getByTestId("chat-session-list").getByTestId("chat-tab"));
  await closeChatHistory(page);
  await page.clock.fastForward(10_000);
  expect(await page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await page.getByTestId("chat-sessions-button").filter({ visible: true }).click();
  await expect(page.getByTestId("chat-sessions-dialog")).toBeVisible();
  await sessionViewAction(page, "chat-session-hidden");
  await page
    .getByTestId("chat-session-list")
    .getByTestId("chat-session-select")
    .filter({ hasText: "Reconnect fixture" })
    .click();
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
  expect(await page.evaluate(() => window.reconnectTest.state.cancels)).toBe(0);
});

test("an unauthorized reattach stops retrying and requests login", async ({ page }) => {
  await page.evaluate(() => {
    window.reconnectTest.state.denied = true;
    window.reconnectTest.drop(false);
  });
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await page.clock.fastForward(10_000);
  expect(await page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await expect(page.getByTestId("api-login")).toBeVisible();
});

test("keeps reattaching through a long outage and recovers when the network returns", async ({
  page,
}) => {
  await page.evaluate(() => {
    window.reconnectTest.state.unavailable = true;
    window.reconnectTest.drop(false);
  });
  await page.clock.runFor(31_000);
  await expect
    .poll(() => page.evaluate(() => window.reconnectTest.state.attaches))
    .toBeGreaterThan(3);
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
  await expect(page.getByTestId("chat-reconnecting")).toBeVisible();
  const before = await page.evaluate(() => window.reconnectTest.state.attaches);
  await page.evaluate(() => {
    window.reconnectTest.state.unavailable = false;
    window.dispatchEvent(new Event("online"));
  });
  await expect
    .poll(() => page.evaluate(() => window.reconnectTest.state.attaches))
    .toBe(before + 1);
  await page.evaluate(() => window.reconnectTest.finish());
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
  await expect(page.getByTestId("chat-message-content")).toHaveCount(2);
});

test("focus after sleep replaces silent chat and event streams and restores a missed reply", async ({
  page,
}) => {
  let connections = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/events") connections++;
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.fastForward(30_000);
  expect(await page.evaluate(() => window.reconnectTest.state.attaches)).toBe(0);
  await page.evaluate(() => {
    window.reconnectTest.finish(false);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByTestId("chat-reconnecting")).toBeVisible();
  await page.clock.runFor(1200);
  await expect.poll(() => connections).toBe(1);
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
  expect(await page.evaluate(() => window.reconnectTest.state)).toMatchObject({
    posts: 1,
    attaches: 1,
    cancels: 0,
  });
});

test("online replaces a half-open live attachment without repeating the send", async ({ page }) => {
  await page.evaluate(() => window.reconnectTest.drop(false));
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => page.evaluate(() => window.reconnectTest.state.attaches)).toBe(2);
  await page.evaluate(() => window.reconnectTest.finish());
  await expect(page.getByTestId("chat-message-content").last()).toHaveText("First Second");
  expect(await page.evaluate(() => window.reconnectTest.state.posts)).toBe(1);
});

test("an entire background reply missed between streams reloads from the saved thread", async ({
  page,
}) => {
  await page.evaluate(() => window.reconnectTest.finish());
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  const id = "10000000-0000-4000-8000-000000000011";
  const backgroundRunId = crypto.randomUUID();
  await page.route(`**/api/chat/threads/${id}/session`, (route) =>
    route.fulfill({
      json: { running: false, changed: false, live: null, queued: [], backgroundRunId },
    }),
  );
  await page.evaluate(() => {
    window.reconnectTest.finish(false);
    window.reconnectTest.state.readFailures = 1;
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.getByTestId("chat-message-content").last()).toContainText("Follow-up");
  expect(await page.evaluate(() => window.reconnectTest.state.posts)).toBe(1);
});

test("saved conversations retain their drafts across a daemon outage at startup", async ({
  page,
}) => {
  const id = "10000000-0000-4000-8000-000000000011";
  const deleted = crypto.randomUUID();
  await page.route(`**/api/chat/threads/${deleted}{,?window=tail*}`, (route) =>
    route.fulfill({ status: 404, json: { error: "Deleted" } }),
  );
  await page.addInitScript(
    ({ id, deleted }) => {
      localStorage.setItem(
        "orc_chat_tabs",
        JSON.stringify({
          threads: [id, deleted],
          active: id,
          threadDrafts: { [id]: "Keep my draft" },
        }),
      );
      sessionStorage.setItem("daemon-restarting", "1");
    },
    { id, deleted },
  );
  await page.goto("/?chat=open");
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("orc_chat_tabs") ?? "{}")))
    .toMatchObject({ threads: [id], active: id, threadDrafts: { [id]: "Keep my draft" } });
  await page.evaluate(() => {
    sessionStorage.removeItem("daemon-restarting");
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.getByTestId("chat-input")).toHaveValue("Keep my draft");
  await expect(page.getByTestId("chat-message-content").last()).toContainText("First");
  expect(await page.evaluate(() => window.reconnectTest.state.posts)).toBe(0);
});
