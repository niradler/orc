import { type ChatCapabilities, ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const capabilities: ChatCapabilities = {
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
  fork: true,
  rollback: false,
  approvalFeedback: true,
  permissionModes: ["default", "plan", "acceptEdits", "bypassPermissions"],
};
const plan = Array.from(
  { length: 30 },
  (_, index) => `${index + 1}. Move checkout step ${index + 1} to the single page.`,
).join("\n");

async function openChat(page: Page) {
  const { chats } = await mockSessionHome(page);
  const chat = chats[0];
  if (!chat?.messages[1]) throw new Error("Demo chat is missing");
  Object.assign(chat, { capabilities });
  chat.messages[1].content = `${plan}\n\nSee [the cart total](src/cart/total.ts).`;
  await page.request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ agent: "claude", sendWhileRunning: "queue" }) },
  });
  await page.route("**/api/chat/capabilities?**", (route) => {
    const url = new URL(route.request().url());
    url.searchParams.delete("threadId");
    return route.continue({ url: url.href });
  });
  await page.addInitScript(
    ({ thread, capabilities }) => {
      const original = window.fetch.bind(window);
      const encoder = new TextEncoder();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const emit = (event: unknown) =>
        stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      const bodies: unknown[] = [];
      Object.assign(window, { sessionOnlyTest: { emit, bodies } });
      window.fetch = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.href,
        );
        if (url.pathname.endsWith("/permission") || url.pathname.endsWith("/answer")) {
          const body = JSON.parse(String(init?.body));
          bodies.push(body);
          emit({ type: "request_resolved", requestId: body.requestId });
          return Response.json({ ok: true });
        }
        if (url.pathname !== "/api/chat/stream") return original(input, init);
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
              const sent = { id: "sent", role: "user", content: "Start.", timestamp: Date.now() };
              emit({
                type: "thread",
                thread: { ...thread, messages: [...thread.messages, sent] },
                runId: "50000000-0000-4000-8000-0000000000aa",
              });
              emit({ type: "capabilities", capabilities });
              emit({ type: "turn", turn: { startedAt: Date.now() } });
              emit({ type: "text", text: "Reading the cart. " });
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      };
    },
    { thread: chat, capabilities },
  );
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
  await expect(page.getByTestId("chat-messages")).toContainText("checkout step 30");
}

const emit = (page: Page, event: unknown) =>
  page.evaluate(
    (value) =>
      (
        window as unknown as { sessionOnlyTest: { emit(event: unknown): void } }
      ).sessionOnlyTest.emit(value),
    event,
  );
const bodies = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { sessionOnlyTest: { bodies: Record<string, unknown>[] } })
        .sessionOnlyTest.bodies,
  );
const scrollTop = (page: Page) =>
  page.getByTestId("chat-messages").evaluate((node) => Math.round(node.scrollTop));
const enter = (page: Page) => page.getByTestId("chat-session-only-button").tap();
const leave = (page: Page) => page.getByTestId("chat-session-only-leave").tap();

async function selectStep(page: Page) {
  await page.getByText("checkout step 29 to").evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
}

async function expectFullScreen(page: Page) {
  for (const hidden of ["chat-header", "chat-input"])
    await expect(page.getByTestId(hidden)).toBeHidden();
  await expect(page.locator(".workspace-header")).toBeHidden();
  await expect
    .poll(() =>
      page.getByTestId("chat-messages").evaluate((node) => {
        const box = node.getBoundingClientRect();
        return [Math.round(box.top), Math.round(innerHeight - box.bottom), Math.round(box.left)];
      }),
    )
    .toEqual([0, 0, 0]);
}

for (const size of [
  { width: 390, height: 844 },
  { width: 320, height: 568 },
])
  test(`session only keeps the work and answers prompts at ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size);
    await openChat(page);
    const input = page.getByTestId("chat-input");
    const messages = page.getByTestId("chat-messages");
    await input.fill("Start.");
    await page.getByTestId("chat-send-button").tap();
    await expect(messages).toContainText("Reading the cart.");
    await input.fill("Then test refunds.");
    await page.getByTestId("chat-send-button").tap();
    await expect(page.getByTestId("chat-pending-count")).toHaveText("1 pending");
    const draft = "Also check gift cards, partial refunds and the saved address flow\nfor guests";
    await input.fill(draft);
    const composerHeight = await input.evaluate((node) => node.clientHeight);

    await enter(page);
    await expectFullScreen(page);
    await expect(page.getByTestId("chat-message-queue")).toBeHidden();
    await expect(page.getByTestId("chat-activity-status")).toBeHidden();
    const exit = page.getByRole("button", { name: "Show controls" });
    await expect(exit).toBeFocused();
    const box = await exit.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);

    await emit(page, { type: "text", text: "Converted the totals to cents." });
    await expect(messages).toContainText("Converted the totals to cents.");
    await expect(messages).toHaveAttribute("data-pinned", "true");

    await emit(page, {
      type: "permission_request",
      data: { requestId: "approve", tool: "Bash", command: "bun test src/cart" },
    });
    const prompt = page.getByTestId("chat-permission");
    await expect(prompt).toBeInViewport({ ratio: 1 });
    const buttons = await prompt.locator("button").evaluateAll((all) =>
      all.map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          top: Math.round(rect.top),
          right: rect.right,
          height: rect.height,
          width: rect.width,
          clipped: button.scrollWidth > button.clientWidth,
        };
      }),
    );
    expect(buttons).toHaveLength(5);
    expect(new Set(buttons.map((button) => button.top)).size).toBe(1);
    for (const button of buttons) {
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeGreaterThanOrEqual(44);
      expect(button.right).toBeLessThanOrEqual(size.width);
      expect(button.clipped).toBe(false);
    }
    await prompt.getByRole("button", { name: "Allow once" }).tap();
    await expect(prompt).toBeHidden();
    await expectFullScreen(page);

    await emit(page, {
      type: "question_request",
      data: {
        requestId: "ask",
        questions: [
          {
            id: "flag",
            header: "Flag",
            question: "Which flag name?",
            options: [
              { label: "checkout_v2", description: "Short" },
              { label: "single_page_checkout", description: "Clear" },
            ],
          },
        ],
      },
    });
    const question = page.getByTestId("chat-pending-requests");
    await question.getByText("checkout_v2").tap();
    await question.getByTestId("chat-question-submit").tap();
    await expect(question).toBeHidden();
    expect((await bodies(page)).map((body) => body.requestId)).toEqual(["approve", "ask"]);

    await leave(page);
    await expect(page.getByTestId("chat-session-only-button")).toBeFocused();
    await expect(messages).toHaveAttribute("data-pinned", "true");
    await emit(page, { type: "text", text: "\n\nAll done here." });
    await expect(page.getByText("All done here.")).toBeInViewport();
    await expect(input).toHaveValue(draft);
    expect(await input.evaluate((node) => node.clientHeight)).toBe(composerHeight);
    await expect(page.getByTestId("chat-pending-count")).toHaveText("1 pending");
    await expect(page.getByTestId("chat-activity-status")).toBeVisible();
    await expect(page).not.toHaveURL(/sessionOnly/);
  });

test("session only keeps the reading position, even close to the end", async ({ page }) => {
  await openChat(page);
  const messages = page.getByTestId("chat-messages");
  await page.getByTestId("chat-input").fill("One\nTwo\nThree\nFour");
  await expect(messages).toHaveAttribute("data-pinned", "true");
  for (const fromEnd of [60, 400]) {
    await messages.evaluate((node, distance) => {
      node.scrollTop = node.scrollHeight - node.clientHeight - distance - 200;
      node.scrollTop += 200;
    }, fromEnd);
    await messages.evaluate((node) => {
      node.scrollTop -= 2;
    });
    await expect(messages).toHaveAttribute("data-pinned", "false");
    const before = await scrollTop(page);
    await enter(page);
    await expectFullScreen(page);
    await expect(messages).toHaveAttribute("data-pinned", "false");
    await leave(page);
    await expect(page.getByTestId("chat-header")).toBeVisible();
    expect(await scrollTop(page)).toBe(before);
    await expect(messages).toHaveAttribute("data-pinned", "false");
  }
});

test("text arriving while the view changes size keeps following the end", async ({ page }) => {
  await openChat(page);
  const messages = page.getByTestId("chat-messages");
  await expect(messages).toHaveAttribute("data-pinned", "true");
  await messages.evaluate(async (node) => {
    const top = node.scrollTop;
    node.style.minHeight = `${node.clientHeight + 200}px`;
    if (node.scrollTop >= top) throw new Error("The taller view did not move the offset");
    const line = document.createElement("div");
    line.style.height = "300px";
    node.firstElementChild?.append(line);
    node.dispatchEvent(new Event("scroll"));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await expect(messages).toHaveAttribute("data-pinned", "true");
  await expect
    .poll(() => messages.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight))
    .toBeLessThanOrEqual(4);
});

test("Back and the keyboard leave session only, and it ends with the session", async ({ page }) => {
  await openChat(page);
  await enter(page);
  await expectFullScreen(page);
  await page.goBack();
  await expect(page.getByTestId("chat-header")).toBeVisible();
  await expect(page.getByTestId("chat-session-only-leave")).toHaveCount(0);

  await page.getByTestId("chat-session-only-button").press("Enter");
  await expectFullScreen(page);
  await page.reload();
  await expectFullScreen(page);
  await page.getByRole("button", { name: "Show controls" }).press("Enter");
  await expect(page.getByTestId("chat-header")).toBeVisible();

  await enter(page);
  await expectFullScreen(page);
  await page.evaluate((id) => {
    const url = new URL(location.href);
    url.searchParams.set("chatThread", id);
    history.pushState({ idx: history.state.idx + 1, key: "other" }, "", url);
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, HOME.chatB);
  await expect(page.getByTestId("chat-messages")).toContainText("Three billing bugs are open.");
  await expect(page.getByTestId("chat-header")).toBeVisible();
  await expect(page).not.toHaveURL(/sessionOnly/);
});

test("asking about selected text brings the composer back", async ({ page }) => {
  await openChat(page);
  await enter(page);
  await expectFullScreen(page);
  await selectStep(page);
  await page.getByTestId("chat-selection-ask").click();
  await expect(page.getByTestId("chat-input")).toBeFocused();
  await expect(page.getByTestId("chat-input")).toHaveValue(/checkout step 29/);
  await expect(page.getByTestId("chat-header")).toBeVisible();
});

test("a file opened in session only does not bring the view back after leaving", async ({
  page,
}) => {
  await openChat(page);
  await page.route("**/api/terminals/*/files/resolve?**", (route) =>
    route.fulfill({ json: { path: "src/cart/total.ts", directory: false } }),
  );
  await enter(page);
  await expectFullScreen(page);
  await page.getByTestId("chat-file-link").tap();
  await expect(page.getByTestId("session-inspector")).toBeVisible();
  await page.getByTestId("mobile-close-inspector").tap();
  await expect(page.getByTestId("chat-session-only-leave")).toBeFocused();
  await leave(page);
  await expect(page.getByTestId("chat-header")).toBeVisible();
  await expect(page).not.toHaveURL(/sessionOnly|inspector/);
  await expect(page.getByTestId("chat-messages")).toContainText("checkout step 30");
});

test("saving selected text is confirmed inside session only", async ({ page }) => {
  await openChat(page);
  await enter(page);
  await selectStep(page);
  await page.getByTestId("chat-selection-save").click();
  await page.getByTestId("scratchpad-form-submit").click();
  await expect(page.getByTestId("chat-selection-saved")).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("chat-input")).toBeHidden();
});

test("permission buttons stay readable with the largest text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await openChat(page);
  await page.getByTestId("chat-input").fill("Start.");
  await page.getByTestId("chat-send-button").tap();
  await enter(page);
  await page.evaluate(() => {
    document.documentElement.dataset.fontSize = "x-large";
  });
  await emit(page, {
    type: "permission_request",
    data: { requestId: "large", tool: "Bash", command: "bun test src/cart" },
  });
  const prompt = page.getByTestId("chat-permission");
  await expect(prompt.getByRole("button")).toHaveCount(5);
  await expect(prompt).toBeInViewport({ ratio: 1 });
  expect(
    await prompt.getByRole("button").evaluateAll((nodes) =>
      nodes.every((node) => {
        const box = node.getBoundingClientRect();
        return node.scrollWidth <= node.clientWidth && box.left >= 0 && box.right <= innerWidth;
      }),
    ),
  ).toBe(true);
});

test("desktop has no session only view", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openChat(page);
  await expect(page.getByTestId("chat-session-only-button")).toHaveCount(0);
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}&sessionOnly=${HOME.chatA}`);
  await expect(page.getByTestId("chat-messages")).toContainText("checkout step 30");
  await expect(page.getByTestId("chat-header")).toBeVisible();
  await expect(page.getByTestId("chat-input")).toBeVisible();
});
