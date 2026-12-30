import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import type { AgentCapabilities } from "@orcai/core/types";
import { expect, type Page, type Route, test } from "@playwright/test";
import { showSessionSection } from "./_chat-ui";
import { API_SECRET, gotoView } from "./_helpers";

const capabilities: AgentCapabilities = {
  version: 1,
  source: "adapter",
  resume: true,
  modelSelection: true,
  images: true,
  toolOutput: true,
  approvals: true,
  questions: true,
  livePermissions: true,
  interrupt: true,
  steering: true,
  mcp: true,
  fork: false,
  rollback: false,
};

/** The rendered transcript, top to bottom: role plus visible text of each message. */
async function transcript(page: Page): Promise<{ role: string; text: string }[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="chat-message"]')].map((element) => ({
      role: element.getAttribute("data-role") ?? "",
      text: (element.querySelector('[data-testid="chat-message-content"]')?.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    })),
  );
}

/**
 * A turn that streams prose, takes one human interjection (steer or question
 * answer) mid-turn, then keeps streaming. Mirrors the server contract: the
 * interjection is recorded as a user message, the prose streamed before it is
 * sealed as its own assistant segment, and an `interjection` event tells
 * attached clients to split their live stream at the same point.
 */
async function installInterjectionFixture(
  page: Page,
  thread: ChatThread,
  kind: "steer" | "question" | "late-answer",
) {
  await page.addInitScript(
    ({ thread, kind }) => {
      const original = window.fetch.bind(window);
      const encoder = new TextEncoder();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const emit = (event: unknown) =>
        stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      // The reload reads the stored transcript back through GET, like the real store.
      const stored = localStorage.getItem("interjection-fixture-thread");
      if (stored) Object.assign(thread, JSON.parse(stored));
      const persist = () =>
        localStorage.setItem("interjection-fixture-thread", JSON.stringify(thread));
      const runId = "30000000-0000-4000-8000-000000000002";
      const record = (
        message: {
          id: string;
          role: "user";
          content: string;
          timestamp: number;
        },
        announce = true,
      ) => {
        // The server freezes the prose streamed so far before the human message.
        thread.messages.push({
          id: "segment-1",
          role: "assistant",
          content: "Part one.",
          timestamp: Date.now(),
        });
        thread.messages.push(message);
        persist();
        if (announce) emit({ type: "interjection", message });
        emit({
          type: "thread",
          thread: { ...thread, messages: thread.messages.slice(-1) },
          runId,
        });
        emit({ type: "turn", turn: { startedAt: Date.now() - 1000 } });
      };
      const finishTurn = (reply: string) => {
        emit({ type: "text", text: reply });
        emit({ type: "session", runtimeId: thread.runtimeId });
        emit({ type: "done" });
        stream?.close();
        thread.messages.push({
          id: "reply",
          role: "assistant",
          content: reply,
          timestamp: Date.now(),
          turn: { startedAt: Date.now() - 1000, finishedAt: Date.now(), outcome: "completed" },
        });
        persist();
      };
      window.fetch = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.href,
        );
        if (url.pathname === "/api/chat/stream") {
          const sent = JSON.parse(String(init?.body));
          thread.messages = [
            {
              id: "first",
              role: "user",
              content: sent.messages.at(-1).content,
              timestamp: Date.now(),
            },
          ];
          persist();
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
                emit({ type: "thread", thread, runId });
                emit({ type: "capabilities", capabilities: thread.capabilities });
                emit({ type: "text", text: "Part one." });
                if (kind === "steer") {
                  emit({ type: "system_status", text: "Context compacted." });
                  emit({
                    type: "tool_use",
                    data: {
                      id: "read-after",
                      name: "read_file",
                      input: JSON.stringify({ path: "src/cart.ts" }),
                    },
                  });
                }
                if (kind !== "steer") {
                  emit({
                    type: "question_request",
                    data: {
                      requestId: "question-1",
                      questions: [
                        {
                          id: "color",
                          header: "Color",
                          question: "Choose a color",
                          options: [{ label: "Blue", description: "Use blue" }],
                        },
                      ],
                    },
                  });
                }
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (url.pathname.endsWith("/steer")) {
          const steering: { input: string; requestId: string } = JSON.parse(String(init?.body));
          record({
            id: steering.requestId,
            role: "user",
            content: steering.input,
            timestamp: Date.now(),
          });
          setTimeout(() => finishTurn(" Part two."), 300);
          return Response.json(thread);
        }
        if (url.pathname.endsWith("/answer")) {
          const message = {
            id: "answer-message",
            role: "user" as const,
            content: "Choose a color: Blue",
            timestamp: Date.now(),
          };
          if (kind === "late-answer") {
            // The client misses the interjection event (a reconnect raced it) and
            // the turn ends before the HTTP response lands: only the stored thread
            // can restore the order, so the response must not split the finished
            // transcript on its own.
            record(message, false);
            emit({ type: "request_resolved", requestId: "question-1" });
            finishTurn("Blue accepted.");
            await new Promise((resolve) => setTimeout(resolve, 400));
            return Response.json({ ok: true, message });
          }
          record(message);
          emit({ type: "request_resolved", requestId: "question-1" });
          setTimeout(() => finishTurn("Blue accepted."), 300);
          return Response.json({ ok: true, message });
        }
        if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
        if (url.pathname === `/api/chat/threads/${thread.id}/live`)
          return new Response(null, { status: 204 });
        if (url.pathname === `/api/chat/threads/${thread.id}/session`)
          return Response.json({ changed: false, running: false, queued: [] });
        return original(input, init);
      };
    },
    { thread, kind },
  );
}

function fixtureThread(id: string, title: string): ChatThread {
  return {
    id,
    title,
    config: ChatSettingsSchema.parse({ agent: "codex", model: "" }),
    backend: "codex-cli",
    capabilities,
    runtimeId: "native-interjection",
    sourceId: null,
    cwd: "/fixture",
    host: null,
    messages: [],
    updatedAt: Date.now(),
  };
}

test("simultaneous replies keep their text across tab switches without rewriting drafts", async ({
  page,
}) => {
  const first = fixtureThread(crypto.randomUUID(), "First stream");
  first.config.supervisor = true;
  const second = fixtureThread(crypto.randomUUID(), "Second stream");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    ({ first, second, secret }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      localStorage.setItem(
        "orc_chat_tabs",
        JSON.stringify({ threads: [first.id, second.id], active: first.id }),
      );
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        for (const thread of [first, second]) {
          if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
          if (url.pathname === `/api/chat/threads/${thread.id}/live`)
            return new Response(null, { status: 204 });
        }
        if (url.pathname !== "/api/chat/stream") return original(input, init);
        const { threadId } = JSON.parse(String(init?.body));
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              const text = (value: string) =>
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify({ type: "text", text: value })}\n\n`),
                );
              const thread = threadId === first.id ? first : second;
              const event = { type: "thread", thread, runId: thread.id };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              text("Ready.");
              window.addEventListener("stream-chunk", () => {
                text(threadId === first.id ? " First" : " Second");
                text(" chunk.");
              });
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      };
    },
    { first, second, secret: API_SECRET },
  );
  await page.goto(`/chat?chatThread=${first.id}`);
  const select = async (title: string) => {
    await showSessionSection(page, "recents");
    await page.getByTestId("chat-session-select").filter({ hasText: title }).click();
  };
  const input = page.getByTestId("chat-input").filter({ visible: true });
  const rows = page.getByTestId("chat-message-content");
  for (const thread of [first, second]) {
    await select(thread.title);
    await input.fill(`Start ${thread.title}`);
    await input.press("Enter");
    await expect(rows.last()).toContainText("Ready.");
  }
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "orc_chat_tabs") sessionStorage.setItem("tabs-written", "true");
      set.call(this, key, value);
    };
    window.dispatchEvent(new Event("stream-chunk"));
  });
  await expect(rows.last()).toContainText("Ready. Second chunk.");
  expect(await page.evaluate(() => sessionStorage.getItem("tabs-written"))).toBeNull();
  await select(first.title);
  await expect(rows.last()).toContainText("Ready. First chunk.");

  // Delay each response until the composer has moved on.
  const steer = async (text: string) => {
    const pending = Promise.withResolvers<Route>();
    await page.route("**/api/chat/runs/*/steer", (route) => pending.resolve(route), { times: 1 });
    await input.fill(text);
    await input.press("Enter");
    return pending.promise;
  };
  const refused = await steer("Send this without files");
  await page.getByTestId("chat-file-input").setInputFiles({
    name: "next.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("next draft"),
  });
  const yielded = page.waitForResponse(`**/api/chat/runs/${first.id}/yield`);
  await refused.fulfill({ status: 409, json: { error: "Queue instead" } });
  expect((await yielded).ok()).toBe(true);
  await expect(page.getByTestId("chat-queued-message")).toHaveCount(1);
  await expect(page.getByTestId("chat-attachments")).toContainText("next.txt");
  await page.getByTestId("chat-remove-attachment").click();

  const failed = await steer("Retry in the first tab");
  await select(second.title);
  await failed.fulfill({ status: 500, json: { error: "Not delivered" } });
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem("orc_chat_tabs") ?? "{}").threadDrafts),
    )
    .toEqual({ [first.id]: "Retry in the first tab" });
  await select(first.title);
  await expect(input).toHaveValue("Retry in the first tab");
  await select(second.title);
  await expect(input).toHaveValue("");
});

test("Enter steers a live Goal chat when the worker supports it", async ({ page, request }) => {
  await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ agent: "codex", model: "" }) },
  });
  const thread = fixtureThread(crypto.randomUUID(), "Steer with Goal");
  thread.config.supervisor = true;
  thread.supervision = {
    request: "Implement the change",
    questions: [],
    status: "monitoring",
    calls: 1,
    costUsd: 0,
    unpriced: false,
  };
  await installInterjectionFixture(page, thread, "steer");
  await gotoView(page, "tasks");
  await page.goto("/tasks?chat=open");
  const panel = page.getByTestId("chat-panel").filter({ visible: true });
  const input = panel.getByTestId("chat-input");
  await input.fill("/goal Implement the change");
  await panel.getByTestId("chat-send-button").click();
  await expect(
    panel.getByTestId("chat-message-content").filter({ hasText: "Part one." }),
  ).toBeVisible();
  await expect(panel.getByTestId("goal-status")).toBeVisible();
  await input.fill("Focus on tests");
  await input.press("Enter");
  await expect
    .poll(async () => (await transcript(page)).map((entry) => entry.text).join(" | "))
    .toContain("Part one. | Focus on tests");
  await expect(panel.getByTestId("chat-message-queue")).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`a steered message keeps its place in the stream at ${width}px @sanity`, async ({
    page,
    request,
  }, testInfo) => {
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { chat: ChatSettingsSchema.parse({ agent: "codex", model: "" }) },
    });
    const thread = fixtureThread("30000000-0000-4000-8000-000000000001", "Steer order");
    await installInterjectionFixture(page, thread, "steer");
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "tasks");
    await page.goto("/tasks?chat=open");
    const input = page.getByTestId("chat-input").filter({ visible: true });
    await input.fill("Implement the change");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
    await expect(
      page.getByTestId("chat-message-content").filter({ hasText: "Part one." }),
    ).toBeVisible();
    const liveAnswer = page.getByTestId("chat-message-content").filter({ hasText: "Part one." });
    await expect(liveAnswer.getByTestId("chat-turn-divider-compaction")).toHaveCount(1);
    const latest = liveAnswer.getByTestId("chat-turn-fold");
    await expect(latest).toHaveAttribute("data-live", "true");
    const summary = latest.getByTestId("chat-turn-fold-summary");
    await summary.click();
    await expect(latest.getByTestId("chat-tool")).toContainText("src/cart.ts");
    await summary.click();
    expect(
      await liveAnswer.evaluate((el) => {
        const divider = el.querySelector('[data-testid="chat-turn-divider-compaction"]');
        const fold = el.querySelector('[data-testid="chat-turn-fold"]');
        return !!(
          divider &&
          fold &&
          divider.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING
        );
      }),
    ).toBe(true);
    await input.fill("Focus on tests");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    // While the turn keeps streaming, the steer sits after the prose it followed.
    await expect
      .poll(async () => (await transcript(page)).map((entry) => entry.text).join(" | "))
      .toContain("Part one. | Focus on tests");
    await page.screenshot({ path: testInfo.outputPath(`steer-order-live-${width}.png`) });
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    const finished = await transcript(page);
    expect(finished.map((entry) => `${entry.role}: ${entry.text}`)).toEqual([
      "user: Implement the change",
      "assistant: Part one.",
      "user: Focus on tests",
      "assistant: Part two.",
    ]);
    await page.screenshot({ path: testInfo.outputPath(`steer-order-finished-${width}.png`) });
    // A reload reads the stored transcript: the same order survives.
    await page.reload();
    await expect
      .poll(async () => (await transcript(page)).map((entry) => entry.text).join(" | "))
      .toBe("Implement the change | Part one. | Focus on tests | Part two.");
  });

  test(`a question answer stays visible in the chat at ${width}px @sanity`, async ({
    page,
    request,
  }, testInfo) => {
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { chat: ChatSettingsSchema.parse({ agent: "codex", model: "" }) },
    });
    const thread = fixtureThread("30000000-0000-4000-8000-000000000003", "Answer visible");
    await installInterjectionFixture(page, thread, "question");
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "tasks");
    await page.goto("/tasks?chat=open");
    const input = page.getByTestId("chat-input").filter({ visible: true });
    await input.fill("Pick a color");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeVisible();
    await page.getByTestId("chat-question-answer").filter({ visible: true }).first().fill("Blue");
    await page.getByTestId("chat-question-submit").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question")).toHaveCount(0);
    // The answer is part of the conversation, not a form that vanished.
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    const finished = await transcript(page);
    expect(finished.map((entry) => `${entry.role}: ${entry.text}`)).toEqual([
      "user: Pick a color",
      "assistant: Part one.",
      "user: Choose a color: Blue",
      "assistant: Blue accepted.",
    ]);
    await page.screenshot({ path: testInfo.outputPath(`answer-visible-${width}.png`) });
    await page.reload();
    await expect
      .poll(async () => (await transcript(page)).map((entry) => entry.text).join(" | "))
      .toBe("Pick a color | Part one. | Choose a color: Blue | Blue accepted.");
  });
}

test("a late answer response reconciles from the stored transcript @sanity", async ({
  page,
  request,
}) => {
  await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ agent: "codex", model: "" }) },
  });
  const thread = fixtureThread("30000000-0000-4000-8000-000000000005", "Late answer");
  await installInterjectionFixture(page, thread, "late-answer");
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoView(page, "tasks");
  await page.goto("/tasks?chat=open");
  const input = page.getByTestId("chat-input").filter({ visible: true });
  await input.fill("Pick a color");
  await page.getByTestId("chat-send-button").filter({ visible: true }).click();
  await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeVisible();
  await page.getByTestId("chat-question-answer").filter({ visible: true }).first().fill("Blue");
  await page.getByTestId("chat-question-submit").filter({ visible: true }).click();
  await expect(page.getByTestId("chat-question")).toHaveCount(0);
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  // The HTTP response lands after the turn ended and its split event was missed:
  // the stored order must win over appending the answer below the finished reply.
  await expect
    .poll(async () => (await transcript(page)).map((entry) => `${entry.role}: ${entry.text}`))
    .toEqual([
      "user: Pick a color",
      "assistant: Part one.",
      "user: Choose a color: Blue",
      "assistant: Blue accepted.",
    ]);
  await expect(page.getByTestId("chat-error")).toHaveCount(0);
});
