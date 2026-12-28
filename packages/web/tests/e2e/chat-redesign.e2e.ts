import { ChatSettingsSchema } from "@orcai/core/chat";
import { DEFAULT_ENABLED_AGENTS } from "@orcai/core/coding-agents";
import { expect, test } from "@playwright/test";
import { chooseChatAgent, openChatSurface } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

let previousSettings: { agents?: string[]; chat?: unknown };

test.beforeEach(async ({ request }) => {
  const current = await request.get("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
  });
  expect(current.ok()).toBe(true);
  previousSettings = await current.json();
  const response = await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { agents: ["claude", "codex"], chat: ChatSettingsSchema.parse({}) },
  });
  expect(response.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  const response = await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: {
      agents: previousSettings.agents ?? [...DEFAULT_ENABLED_AGENTS],
      chat: ChatSettingsSchema.parse(previousSettings.chat ?? {}),
    },
  });
  expect(response.ok()).toBe(true);
});

async function saveClaudeDefault(page: import("@playwright/test").Page) {
  const response = await page.request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ agent: "claude" }) },
  });
  expect(response.ok()).toBe(true);
}

test("stopping a chunked response preserves partial text and a new send finishes independently", async ({
  page,
}, testInfo) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  await page.addInitScript(() => {
    // Proxy the real run, splicing a partial chunk (split mid UTF-8 character) after the
    // thread event so the stop below cancels a live server run, not just a local reader.
    const original = window.fetch.bind(window);
    let intercepted = false;
    window.fetch = async (input, init) => {
      if (!String(input).endsWith("/chat/stream") || intercepted) return original(input, init);
      intercepted = true;
      const response = await original(input, init);
      const encoder = new TextEncoder();
      const bytes = encoder.encode('data: {"type":"text","text":"Partial response ✓"}\n\n');
      const split = bytes.indexOf(0xe2) + 1;
      let seen = "";
      let spliced = false;
      let open = true;
      // A completed/cancelled turn now closes its reader at the explicit done marker.
      // Track that detach so the late-chunk helper only writes to a live stream.
      Object.assign(window, { cancelledChatDetached: false });
      init?.signal?.addEventListener(
        "abort",
        () => {
          open = false;
          Object.assign(window, { cancelledChatDetached: true });
        },
        { once: true },
      );
      const body = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          start(controller) {
            Object.assign(window, {
              releaseCancelledChat: () => {
                if (open)
                  controller.enqueue(
                    encoder.encode('data: {"type":"text","text":"STALE-LATE-CHUNK"}\n\n'),
                  );
              },
            });
          },
          transform(chunk, controller) {
            controller.enqueue(chunk);
            seen += new TextDecoder().decode(chunk);
            if (!spliced && seen.includes('"type":"thread"')) {
              spliced = true;
              controller.enqueue(bytes.slice(0, split));
              controller.enqueue(bytes.slice(split));
            }
          },
          flush() {
            open = false;
          },
        }),
      );
      return new Response(body, { headers: response.headers, status: response.status });
    };
  });
  await page.goto("/tasks");
  await openChatSurface(page);
  await page.getByTestId("chat-input").fill("Respond after 10000ms with a chunked response");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("chat-message-content").last()).toContainText("Partial response ✓");
  await page.getByTestId("chat-agent-model-button").click();
  await page.getByTestId("chat-picker-tab-agent").click();
  await expect(page.getByTestId("chat-agent-option-claude")).toBeDisabled();
  await page.getByTestId("chat-picker-back").click();
  await page.getByTestId("chat-picker-tab-model").click();
  await expect(
    page.getByTestId("chat-model-option-default").filter({ hasText: /^Agent default$/ }),
  ).toBeEnabled();
  await expect(page.getByTestId("chat-model-option-custom")).toBeEnabled();
  await expect(page.getByTestId("chat-effort-option-default")).toBeDisabled();
  await page.getByTestId("chat-agent-model-help").click();
  await expect(page.getByTestId("chat-agent-model-note")).toContainText(
    "Model changes apply to the next response",
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-activity-status")).toContainText(
    /Codex\s*Working for \d+:\d{2}/i,
  );
  await page.screenshot({ path: testInfo.outputPath("chat-loading-partial.png") });
  await page.getByTestId("chat-cancel-button").click();
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  expect(
    await page.evaluate(
      () => (window as unknown as { cancelledChatDetached: boolean }).cancelledChatDetached,
    ),
  ).toBe(true);
  await page.evaluate(() =>
    (window as unknown as { releaseCancelledChat: () => void }).releaseCancelledChat(),
  );
  await expect(page.locator('[data-testid="chat-message"][data-role="assistant"]')).toHaveCount(1);
  await expect(page.getByTestId("chat-messages")).not.toContainText("STALE-LATE-CHUNK");
  await page.getByTestId("chat-input").fill("Reply with exactly: NEXT-REQUEST-OK.");
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("chat-message-content").last()).toContainText("NEXT-REQUEST-OK");
  await expect(page.locator('[data-testid="chat-message"][data-role="assistant"]')).toHaveCount(2);
});

test("clearing a pending chat cannot append stale output and preferences survive reload", async ({
  page,
}) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst: () => void = () => {};
  const firstFinished = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  let requests = 0;
  const requestedAgents: string[] = [];
  await page.route("**/api/chat/stream", async (route) => {
    requestedAgents.push(route.request().postDataJSON().agent);
    const first = ++requests === 1;
    if (first) await firstGate;
    await route
      .fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ type: "text", text: first ? "stale response" : "fresh response" })}\n\ndata: {"type":"done"}\n\n`,
      })
      .catch(() => {});
    if (first) finishFirst();
  });
  await page.goto("/tasks");
  await openChatSurface(page);
  const panel = page.getByTestId("chat-panel");
  await expect(panel.getByTestId("chat-agent-model-button")).toHaveAccessibleName(/Codex/);
  await panel.getByTestId("chat-input").fill("First request");
  await panel.getByTestId("chat-send-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "true");
  await expect.poll(() => requests).toBe(1);
  await panel.getByTestId("chat-clear-button").click();
  await expect(panel).toHaveAttribute("data-streaming", "false");
  await chooseChatAgent(page, "claude");
  await panel.getByTestId("chat-input").fill("Second request");
  await panel.getByTestId("chat-send-button").click();
  await expect(panel.getByTestId("chat-message-content").last()).toContainText("fresh response");
  releaseFirst();
  await firstFinished;
  await expect(panel.getByTestId("chat-message")).toHaveCount(2);
  await expect(panel).not.toContainText("stale response");
  expect(requestedAgents).toEqual(["codex", "claude"]);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = page.getByTestId("session-home");
  await expect(mobile.getByTestId("chat-message-content").last()).toContainText("fresh response");
  // The phone chat page has no close button: Back returns to the page that opened it.
  await page.goBack();
  await openChatSurface(page);
  await expect(mobile.getByTestId("chat-message")).toHaveCount(2);
  await saveClaudeDefault(page);
  await page.reload();
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await expect(
    page.getByTestId("session-home").getByTestId("chat-agent-model-button"),
  ).toHaveAccessibleName(/Claude Code/);
});

for (const theme of ["dark", "light"] as const) {
  for (const width of [1440, 390, 320]) {
    test(`chat page keeps agent meaning, keyboard composition and errors usable ${theme}/${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.request.patch("/api/settings", {
        headers: { Authorization: `Bearer ${API_SECRET}` },
        data: { theme },
      });
      await page.addInitScript(
        ({ secret, theme }) => {
          localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
          localStorage.setItem("orc_theme", theme);
        },
        { secret: API_SECRET, theme },
      );
      let count = 0;
      await page.route("**/api/chat/stream", async (route) => {
        count++;
        if (count === 3) {
          // The real API answers an unavailable agent with 400; a 5xx would
          // enter the new-chat recovery window instead of failing the send.
          await route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Selected agent is unavailable. Check its connection and try again.",
            }),
          });
          return;
        }
        const agent = route.request().postDataJSON().agent;
        await route.fulfill({
          status: 200,
          contentType: "text/event-stream",
          body: `data: ${JSON.stringify({ type: "text", text: `Response from ${agent}` })}\n\ndata: {"type":"done"}\n\n`,
        });
      });
      await page.goto("/tasks");
      await openChatSurface(page);
      const panel = page.getByTestId("chat-panel");
      const picker = panel.getByTestId("chat-agent-model-button");
      await expect(panel.getByTestId("chat-agent-model-button")).toHaveAccessibleName(/Codex/);
      expect((await picker.boundingBox())?.y).toBeGreaterThan(
        (await panel.getByTestId("chat-input").boundingBox())?.y ?? 0,
      );
      await page.screenshot({ path: testInfo.outputPath(`chat-${theme}-${width}-empty.png`) });
      const input = panel.getByTestId("chat-input");
      await input.fill("First line");
      await input.press("Shift+Enter");
      await input.press("A");
      await expect(input).toHaveValue("First line\nA");
      await panel.getByTestId("chat-send-button").click();
      await expect(panel.getByTestId("chat-message-content").last()).toContainText(
        "Response from codex",
      );
      await expect(
        panel.locator('[data-role="assistant"]').first().getByTestId("chat-message-agent"),
      ).toHaveText("codex");
      await panel.getByTestId("chat-clear-button").click();
      await chooseChatAgent(page, "claude");
      await input.fill("Second request");
      await input.press("Enter");
      await expect(panel.getByTestId("chat-message-content").last()).toContainText(
        "Response from claude",
      );
      await expect(
        panel.locator('[data-role="assistant"]').last().getByTestId("chat-message-agent"),
      ).toHaveText("claude");
      await page.screenshot({ path: testInfo.outputPath(`chat-${theme}-${width}-populated.png`) });
      await input.fill("Error request");
      await panel.getByTestId("chat-send-button").click();
      await expect(panel.getByTestId("chat-error")).toContainText("Selected agent is unavailable");
      await expect(input).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath(`chat-${theme}-${width}-error.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
        false,
      );
      await saveClaudeDefault(page);
      await page.reload();
      await expect(page.getByTestId("chat-panel")).toBeVisible();
      await expect(
        page.getByTestId("chat-agent-model-button").filter({ visible: true }),
      ).toHaveAccessibleName(/Claude Code/);
    });
  }
}
