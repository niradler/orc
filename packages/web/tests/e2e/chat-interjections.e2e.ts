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
  if (!(await page.getByTestId("chat-queued-message").isVisible()))
    await page.getByTestId("chat-queue-toggle").click();
  await page.getByTestId("chat-queued-remove").click();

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

interface SteerOrderWindow {
  steerOrder: {
    log: string[];
    requests: string[];
    requestedAt: number[];
    respond: "accept" | "refuse" | "cut" | "hold" | "unconfirmed" | "drop" | "lost";
    release: () => void;
    ready: () => void;
    ask: () => void;
    permit: () => void;
    finish: () => void;
  };
}

/** A turn whose readiness, steer answers and end are driven by the test. */
async function openSteerOrder(
  page: Page,
  {
    early = false,
    goal = false,
    width = 1440,
  }: { early?: boolean; goal?: boolean; width?: number } = {},
) {
  const thread = fixtureThread(crypto.randomUUID(), "Checkout validation");
  thread.config.supervisor = goal;
  const other = fixtureThread(crypto.randomUUID(), "Release notes");
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(
    ({ thread, other, early, secret }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      if (!localStorage.getItem("orc_chat_tabs"))
        localStorage.setItem(
          "orc_chat_tabs",
          JSON.stringify({ threads: [thread.id, other.id], active: thread.id }),
        );
      const stored = localStorage.getItem("steer-order-thread");
      if (stored) Object.assign(thread, JSON.parse(stored));
      const original = window.fetch.bind(window);
      const encoder = new TextEncoder();
      const runId = "30000000-0000-4000-8000-000000000009";
      const capabilities = thread.capabilities;
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      let release = () => {};
      const emit = (event: unknown) =>
        stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      const record = (message: ChatThread["messages"][number]) => {
        thread.messages.push(message);
        localStorage.setItem("steer-order-thread", JSON.stringify(thread));
      };
      const fixture: SteerOrderWindow["steerOrder"] = {
        log: [],
        requests: [],
        requestedAt: [],
        respond: "accept",
        release: () => release(),
        ready: () => {
          emit({ type: "capabilities", capabilities });
          emit({ type: "text", text: "Checking the form." });
        },
        ask: () =>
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
          }),
        permit: () =>
          emit({
            type: "permission_request",
            data: { requestId: "permission-1", tool: "command", command: "bun test checkout" },
          }),
        finish: () => {
          const ended = stream;
          emit({ type: "session", runtimeId: thread.runtimeId });
          emit({ type: "done" });
          stream = undefined;
          ended?.close();
        },
      };
      Reflect.set(window, "steerOrder", fixture);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.pathname === "/api/chat/stream") {
          const sent = JSON.parse(String(init?.body));
          const content = sent.messages.at(-1).content;
          fixture.log.push(`turn: ${content}`);
          record({ id: sent.clientMessageId, role: "user", content, timestamp: Date.now() });
          const waiting = early && !stored && fixture.log.length === 1;
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
                emit({
                  type: "thread",
                  thread: waiting ? { ...thread, capabilities: undefined } : thread,
                  runId,
                });
                if (!waiting) fixture.ready();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (url.pathname === `/api/chat/runs/${runId}/steer`) {
          const { input: content, requestId } = JSON.parse(String(init?.body));
          const conflict = (code: string) =>
            Response.json({ error: "Not delivered", code }, { status: 409 });
          fixture.requests.push(`${content} ${requestId}`);
          fixture.requestedAt.push(performance.now());
          const respond = fixture.respond;
          const message = {
            id: requestId,
            role: "user" as const,
            content,
            timestamp: Date.now(),
          };
          if (respond === "hold") {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            fixture.respond = "accept";
          }
          if (respond === "cut") {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            fixture.respond = "accept";
            throw new TypeError("Failed to fetch");
          }
          if (respond === "hold" || respond === "refuse") {
            emit({ type: "interjection", message });
            fixture.log.push(`refused: ${content}`);
            return conflict("CONFLICT");
          }
          if (respond === "unconfirmed") {
            fixture.log.push(`unconfirmed: ${content}`);
            return conflict("STEER_UNCONFIRMED");
          }
          fixture.log.push(`steered: ${content}`);
          record(message);
          if (respond === "drop" || respond === "lost") throw new TypeError("Failed to fetch");
          emit({ type: "interjection", message });
          return Response.json(thread);
        }
        if (url.pathname === `/api/chat/runs/${runId}/cancel`) {
          fixture.finish();
          return Response.json({ ok: true });
        }
        if (url.pathname === `/api/chat/runs/${runId}/yield`) {
          fixture.log.push("yielded");
          return Response.json({ ok: true });
        }
        if (url.pathname === `/api/chat/runs/${runId}/permission`) {
          fixture.log.push("allowed");
          emit({ type: "request_resolved", requestId: "permission-1" });
          return Response.json({ ok: true });
        }
        if (url.pathname === `/api/chat/runs/${runId}/answer`) {
          const message = {
            id: "answer-message",
            role: "user" as const,
            content: "Choose a color: Blue",
            timestamp: Date.now(),
          };
          fixture.log.push("answered");
          record(message);
          emit({ type: "interjection", message });
          emit({ type: "request_resolved", requestId: "question-1" });
          return Response.json({ ok: true, message });
        }
        for (const entry of [thread, other]) {
          if (url.pathname === `/api/chat/threads/${entry.id}` && fixture.respond === "lost")
            return Response.json({ error: "Unavailable" }, { status: 503 });
          if (url.pathname === `/api/chat/threads/${entry.id}`) return Response.json(entry);
          if (url.pathname === `/api/chat/threads/${entry.id}/live`)
            return new Response(null, { status: 204 });
          if (url.pathname === `/api/chat/threads/${entry.id}/session`)
            return Response.json({ changed: false, running: false, queued: [] });
        }
        return original(input, init);
      };
    },
    { thread, other, early, secret: API_SECRET },
  );
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.goto(`/chat?chatThread=${thread.id}`);
  const input = page.getByTestId("chat-input").filter({ visible: true });
  const send = async (text: string) => {
    await input.fill(text);
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(input).toHaveValue("");
  };
  const act = (action: "ready" | "release" | "ask" | "permit" | "finish") =>
    page.evaluate((name) => (window as unknown as SteerOrderWindow).steerOrder[name](), action);
  const respond = (value: SteerOrderWindow["steerOrder"]["respond"]) =>
    page.evaluate((next) => {
      (window as unknown as SteerOrderWindow).steerOrder.respond = next;
    }, value);
  const log = () => page.evaluate(() => (window as unknown as SteerOrderWindow).steerOrder.log);
  const requests = () =>
    page.evaluate(() => (window as unknown as SteerOrderWindow).steerOrder.requests);
  const requestedAt = () =>
    page.evaluate(() => (window as unknown as SteerOrderWindow).steerOrder.requestedAt);
  const reached = async () => (await log()).filter((entry) => /^(steered|turn): /.test(entry));
  const queued = page.getByTestId("chat-queued-content").filter({ visible: true });
  const expand = async () => {
    const queue = page.getByTestId("chat-message-queue").filter({ visible: true });
    await expect(queue).toBeVisible();
    if ((await queue.getAttribute("open")) === null)
      await page.getByTestId("chat-queue-toggle").filter({ visible: true }).click();
  };
  await send("Fix the checkout form");
  await expect.poll(log).toEqual(["turn: Fix the checkout form"]);
  const text = page.getByTestId("chat-message-content").filter({ hasText: "Checking the form." });
  if (!early) await expect(text).toBeVisible();
  return { thread, other, send, act, respond, log, requests, requestedAt, reached, queued, expand };
}

const START = "turn: Fix the checkout form";

for (const width of [390, 1440]) {
  test(`messages sent while a turn starts steer in order at ${width}px @sanity`, async ({
    page,
  }) => {
    const chat = await openSteerOrder(page, { early: true, width });
    await chat.send("Keep the error text short");
    await chat.send("Then run the tests");
    await chat.expand();
    await expect(chat.queued).toHaveText(["Keep the error text short", "Then run the tests"]);
    await expect(page.getByTestId("chat-queued-steering").filter({ visible: true })).toHaveText([
      "Sending when the agent is ready",
      "Sending when the agent is ready",
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    if (process.env.ORC_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/steer-waiting-${width}.png`,
      });
    expect(await chat.reached()).toEqual([START]);
    await chat.act("ready");
    await expect
      .poll(chat.reached)
      .toEqual([START, "steered: Keep the error text short", "steered: Then run the tests"]);
    await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);
  });
}

test("a refused steer is retried in the same turn ahead of later messages @sanity", async ({
  page,
}) => {
  const chat = await openSteerOrder(page);
  await chat.respond("refuse");
  await chat.send("first");
  await chat.expand();
  await expect(chat.queued).toHaveText(["first"]);
  await expect.poll(async () => (await chat.requests()).length).toBe(3);
  const [one = 0, two = 0, three = 0] = await chat.requestedAt();
  expect(two - one).toBeGreaterThan(900);
  expect(three - two).toBeGreaterThan(1900);
  await chat.respond("accept");
  await chat.send("second");
  await expect.poll(chat.reached).toEqual([START, "steered: first", "steered: second"]);
  await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);
});

test("a waiting steer being edited holds back itself and later messages", async ({ page }) => {
  const chat = await openSteerOrder(page, { early: true });
  await chat.send("first");
  await chat.expand();
  await page.getByTestId("chat-queued-edit").filter({ visible: true }).click();
  await chat.act("ready");
  await expect(
    page.getByTestId("chat-message-content").filter({ hasText: "Checking the form." }),
  ).toBeVisible();
  await chat.send("second");
  await expect(chat.queued).toHaveText(["second"]);
  expect(await chat.requests()).toEqual([]);
  await page.getByTestId("chat-queued-input").filter({ visible: true }).fill("first, edited");
  await page.getByTestId("chat-queued-save").filter({ visible: true }).click();
  await expect.poll(chat.reached).toEqual([START, "steered: first, edited", "steered: second"]);
});

test("a steer refused by a Goal chat opens the next turn", async ({ page }) => {
  const chat = await openSteerOrder(page, { goal: true });
  await chat.respond("refuse");
  await chat.send("first");
  await expect.poll(chat.log).toEqual([START, "refused: first", "yielded"]);
  await chat.expand();
  await expect(chat.queued).toHaveText(["first"]);
  await expect(page.getByTestId("chat-queued-steering")).toHaveCount(0);
  await expect(page.getByTestId("chat-message-content").filter({ hasText: "first" })).toHaveCount(
    0,
  );
  await chat.respond("accept");
  await chat.act("finish");
  await expect.poll(chat.reached).toEqual([START, "turn: first"]);
  expect(await chat.requests()).toHaveLength(1);
});

test("a message sent while another steer is in flight waits for it @sanity", async ({ page }) => {
  const chat = await openSteerOrder(page);
  await chat.respond("hold");
  await chat.send("first");
  await expect.poll(async () => (await chat.requests()).length).toBe(1);
  await chat.send("second");
  await chat.expand();
  await expect(chat.queued).toHaveText(["second"]);
  expect(await chat.requests()).toHaveLength(1);
  await chat.act("release");
  await expect.poll(chat.reached).toEqual([START, "steered: first", "steered: second"]);
});

for (const width of [390, 1440]) {
  test(`a message sent during a permission prompt steers after it at ${width}px`, async ({
    page,
  }) => {
    const chat = await openSteerOrder(page, { width });
    await chat.act("permit");
    await expect(page.getByTestId("chat-permission").filter({ visible: true })).toBeVisible();
    await chat.send("Keep the error text short");
    await chat.expand();
    await expect(chat.queued).toHaveText(["Keep the error text short"]);
    await expect(page.getByTestId("chat-queued-steering").filter({ visible: true })).toHaveText(
      "Sending after you answer",
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    if (process.env.ORC_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/steer-answer-${width}.png`,
      });
    expect(await chat.reached()).toEqual([START]);
    await page.getByTestId("chat-permission-allow").filter({ visible: true }).click();
    await expect.poll(chat.log).toEqual([START, "allowed", "steered: Keep the error text short"]);
  });
}

test("a message sent during a question in a Goal chat steers after the answer", async ({
  page,
}) => {
  const chat = await openSteerOrder(page, { goal: true });
  await chat.act("ask");
  await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeVisible();
  await chat.send("first");
  await chat.expand();
  await expect(chat.queued).toHaveText(["first"]);
  await expect(page.getByTestId("chat-queued-steering").filter({ visible: true })).toHaveText(
    "Sending after you answer",
  );
  expect(await chat.reached()).toEqual([START]);
  await page.getByTestId("chat-question-answer").filter({ visible: true }).first().fill("Blue");
  await page.getByTestId("chat-question-submit").filter({ visible: true }).click();
  await expect.poll(chat.log).toEqual([START, "answered", "steered: first"]);
});

test("a message queued on purpose waits for the turn to end", async ({ page }) => {
  const chat = await openSteerOrder(page);
  await page.getByTestId("chat-input").filter({ visible: true }).fill("after this turn");
  await page.getByTestId("chat-queue-button").filter({ visible: true }).click();
  await chat.expand();
  await expect(chat.queued).toHaveText(["after this turn"]);
  await expect(page.getByTestId("chat-queued-steering")).toHaveCount(0);
  await chat.send("now");
  await expect.poll(chat.reached).toEqual([START, "steered: now"]);
  await expect(chat.queued).toHaveText(["after this turn"]);
  await chat.act("finish");
  await expect.poll(chat.reached).toEqual([START, "steered: now", "turn: after this turn"]);
});

test("waiting steers keep their order across a tab switch, Stop and reload", async ({ page }) => {
  const chat = await openSteerOrder(page, { early: true });
  await chat.send("first");
  await chat.send("second");
  await chat.expand();
  await expect(chat.queued).toHaveText(["first", "second"]);
  for (const title of [chat.other.title, chat.thread.title]) {
    await showSessionSection(page, "recents");
    await page.getByTestId("chat-session-select").filter({ hasText: title }).click();
    if (title === chat.other.title) await expect(chat.queued).toHaveCount(0);
  }
  await chat.expand();
  await expect(chat.queued).toHaveText(["first", "second"]);
  await page.getByTestId("chat-cancel-button").filter({ visible: true }).click();
  await expect(page.getByTestId("chat-cancel-button").filter({ visible: true })).toHaveCount(0);
  await expect(chat.queued).toHaveText(["first", "second"]);
  await expect(page.getByTestId("chat-queued-steering")).toHaveCount(0);
  await page.reload();
  await chat.expand();
  await expect(chat.queued).toHaveText(["first", "second"]);
  expect(await chat.reached()).toEqual([]);
  await chat.send("third");
  await expect.poll(chat.reached).toEqual(["turn: first", "steered: second"]);
  await chat.act("finish");
  await expect.poll(chat.reached).toEqual(["turn: first", "steered: second", "turn: third"]);
});

test("a steer cut off by a lost connection keeps its place ahead of later messages @sanity", async ({
  page,
}) => {
  const chat = await openSteerOrder(page);
  await chat.respond("cut");
  await chat.send("first");
  await expect.poll(chat.requests).toHaveLength(1);
  await chat.send("second");
  await chat.act("release");
  await chat.expand();
  await expect(chat.queued).toHaveText(["first", "second"]);
  await chat.send("third");
  await expect
    .poll(chat.reached)
    .toEqual([START, "steered: first", "steered: second", "steered: third"]);
  const ids = (await chat.requests()).filter((entry) => entry.startsWith("first "));
  expect(new Set(ids).size).toBe(1);
});

test("a waiting steer that may have arrived is never sent again", async ({ page }) => {
  const chat = await openSteerOrder(page, { early: true });
  await chat.respond("unconfirmed");
  await chat.send("first");
  await chat.act("ready");
  await expect(page.getByTestId("chat-error").filter({ visible: true })).toBeVisible();
  await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);
  await chat.respond("accept");
  await chat.send("second");
  await chat.act("finish");
  await expect.poll(chat.reached).toEqual([START, "steered: second"]);
  expect((await chat.requests()).filter((entry) => entry.startsWith("first "))).toHaveLength(1);
});

test("a waiting steer whose response was lost is not repeated in the next turn", async ({
  page,
}) => {
  const chat = await openSteerOrder(page, { early: true });
  await chat.respond("drop");
  await chat.send("first");
  await chat.send("second");
  await chat.act("ready");
  await expect.poll(chat.reached).toContain("steered: first");
  await chat.respond("accept");
  await expect.poll(chat.reached).toEqual([START, "steered: first", "steered: second"]);
  expect((await chat.requests()).filter((entry) => entry.startsWith("first "))).toHaveLength(1);
});

test("a waiting steer with an unknown outcome is settled by the stored conversation", async ({
  page,
}) => {
  const chat = await openSteerOrder(page, { early: true });
  await chat.respond("lost");
  await chat.send("first");
  await chat.act("ready");
  await expect(page.getByTestId("chat-error").filter({ visible: true })).toBeVisible();
  await chat.expand();
  await expect(chat.queued).toHaveText(["first"]);
  await chat.respond("accept");
  await chat.act("finish");
  await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);
  await chat.send("second");
  await expect.poll(chat.reached).toEqual([START, "steered: first", "turn: second"]);
});
