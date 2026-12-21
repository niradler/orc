import { stripVTControlCharacters } from "node:util";
import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect } from "@playwright/test";
import { openChatHistory } from "./_chat-ui";
import { API_SECRET, apiPost, gotoView } from "./_helpers";
import { test } from "./_terminal-fixture";

test("phone keyboard text reaches a real terminal without keydown", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  try {
    const terminal = await apiPost<{ id: string }>(request, "/terminals", {
      kind: "shell",
      host: null,
    });
    let output = "";
    const sent: string[] = [];
    page.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => {
        output += payload.toString();
      });
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") sent.push(payload.toString());
      });
    });
    await page.addInitScript(
      (secret) =>
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
      API_SECRET,
    );
    await page.goto(`/terminals/${terminal.id}?project=all`);
    const canvas = page.locator("canvas").first();
    await expect(canvas).toBeVisible();
    // replay-end and the window title can arrive before the shell accepts input.
    await expect.poll(() => stripVTControlCharacters(output)).toMatch(/[>$#%]\s*$/);
    // On a phone the selectable text lies over the canvas, so the tap lands on the surface.
    await page.getByTestId("terminal-surface").first().tap();
    const input = page.locator("textarea[aria-label='Terminal input']").first();
    await expect(input).toBeFocused();
    // Android/iOS software keyboards may supply only InputEvents (keyCode 229): the edit
    // is announced by beforeinput and then applied natively to the textarea.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.insertText", { text: "echo MOBILE" });
    await cdp.send("Input.insertText", { text: "X" });
    await input.evaluate((element: HTMLTextAreaElement) => {
      const native = (inputType: string, apply: () => void) => {
        const before = new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType,
        });
        if (!element.dispatchEvent(before)) return;
        apply();
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
      };
      native("deleteContentBackward", () => {
        element.value = element.value.slice(0, -1);
      });
    });
    await cdp.send("Input.insertText", { text: "_INPUT_OK" });
    await input.evaluate((element) =>
      element.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertLineBreak",
        }),
      ),
    );
    await expect.poll(() => sent.join("")).toContain("echo MOBILEX\x7f_INPUT_OK\r");
    await expect.poll(() => output).toContain("MOBILE_INPUT_OK");
    // Physical keys and IME commits each travel once.
    sent.length = 0;
    await input.press("a");
    await expect.poll(() => sent.join("")).toBe("a");
    await cdp.send("Input.imeSetComposition", {
      text: "שלום",
      selectionStart: 4,
      selectionEnd: 4,
    });
    await cdp.send("Input.insertText", { text: "שלום" });
    await expect.poll(() => sent.join("")).toBe("aשלום");
    await page.waitForTimeout(300);
    expect(sent.join("")).toBe("aשלום");
  } finally {
    await context.close();
  }
});

for (const width of [1440, 390]) {
  test(`Sessions defaults to chat resume and preserves server ownership errors at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const session = {
      id: "resume-chat-fixture",
      session_id: "native-fixture",
      agent: "codex",
      name: "Earlier coding work",
      cwd: "/fixture",
      status: "stopped",
      project_id: null,
      last_activity_at: Date.now(),
      tokens_used: null,
      tokens_estimated: false,
    };
    const thread = {
      id: "00000000-0000-4000-8000-000000000111",
      title: session.name,
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      cwd: session.cwd,
      host: null,
      backend: "codex-cli",
      runtimeId: session.session_id,
      sourceId: session.id,
      messages: [
        {
          id: "earlier",
          role: "assistant",
          content: "Native history restored",
          timestamp: Date.now(),
          agent: "codex",
        },
      ],
      updatedAt: Date.now(),
    };
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({ json: { sessions: [session] } }),
    );
    await page.route("**/api/sessions/archive?**", (route) =>
      route.fulfill({ json: { sessions: [], has_more: false } }),
    );
    let reject = true;
    await page.route(`**/api/chat/threads/${thread.id}/live`, (route) =>
      route.fulfill({ status: 204 }),
    );
    await page.route(`**/api/chat/threads/${thread.id}{,?window=tail}`, (route) =>
      route.fulfill({ json: thread }),
    );
    await page.route("**/api/chat/threads{,?window=tail}", (route) => {
      if (route.request().method() !== "POST") return route.continue();
      expect(route.request().postDataJSON()).toEqual({ sourceSessionId: session.id });
      if (reject) {
        reject = false;
        return route.fulfill({ status: 409, json: { error: "Session is still active" } });
      }
      return route.fulfill({ json: thread });
    });
    await gotoView(page, "sessions");
    const row = page.locator(
      '[data-testid="chat-history-row"][data-history-id="native:resume-chat-fixture"]',
    );
    await row.getByTestId("chat-resume-live").click();
    await expect(page.getByTestId("chat-session-error")).toContainText("Session is still active");
    await expect(page.getByTestId("chat-open-terminal")).toHaveCount(0);
    await row.getByTestId("chat-resume-live").click();
    await expect(page.getByTestId("chat-panel").filter({ visible: true })).toBeVisible();
    await expect(page.getByTestId("chat-message-content").filter({ visible: true })).toContainText(
      "Native history restored",
    );
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeEnabled();
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    await expect(page).toHaveURL(/\/chat/);
    await page.screenshot({ path: testInfo.outputPath(`chat-resume-${width}.png`) });
  });
}

for (const width of [1280, 390])
  test(`stale status does not disable supported native agents and Cursor is read-only at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const sessions = ["codex", "claude", "gemini", "cursor-agent", "cursor"].map(
      (agent, index) => ({
        id: agent,
        agent,
        session_id: `native-${agent}`,
        name: agent,
        cwd: "/fixture",
        status: "idle",
        project_id: null,
        last_activity_at: Date.now() - index * 1000,
        tokens_used: null,
      }),
    );
    await page.route("**/api/sessions/live?**", (route) => route.fulfill({ json: { sessions } }));
    await page.route("**/api/sessions/live/*", (route) => {
      const id = new URL(route.request().url()).pathname.split("/").at(-1);
      const match = sessions.find((session) => session.id === id);
      return match ? route.fulfill({ json: match }) : route.fallback();
    });
    await page.route("**/api/sessions/live/*/transcript?**", (route) =>
      route.fulfill({ json: { total: 0, offset: 0, matches: [], turns: [] } }),
    );
    await gotoView(page, "sessions");
    for (const agent of ["codex", "claude", "gemini"]) {
      const row = page.locator(
        `[data-testid="chat-history-row"][data-history-id="native:${agent}"]`,
      );
      await expect(row.getByTestId("chat-resume-live")).toBeEnabled();
    }
    const cursor = page.locator(
      '[data-testid="chat-history-row"][data-history-id="native:cursor-agent"]',
    );
    await cursor.getByTestId("chat-resume-live").click();
    const view = page.getByTestId("session-view");
    await expect(view.getByTestId("session-read-only-reason")).toContainText(
      "separate session stores",
    );
    await expect(view.getByTestId("open-chat-resume")).toHaveCount(0);
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toHaveCount(0);
    await expect(page.locator('h2[title$="/ cursor-agent"]').filter({ visible: true })).toHaveCount(
      1,
    );
    await expect(page.getByTestId("chat-header-state").filter({ visible: true })).toHaveAttribute(
      "data-state",
      "idle",
    );
    await expect(page.getByTestId("chat-header-actions").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("chat-options-button").filter({ visible: true })).toHaveCount(0);
    await expect(view).toBeVisible();
    await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
    const hidden = page.waitForRequest(
      (request) =>
        request.method() === "PATCH" && request.url().endsWith("/api/sessions/live/cursor-agent"),
    );
    await page
      .getByTestId("session-inspector-session")
      .filter({ visible: true })
      .getByTestId("hide-session")
      .click();
    expect((await hidden).postDataJSON()).toEqual({ hidden: true });
  });

test("the side chat opens a Cursor session read-only on the chat page", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const cursor = {
    id: "cursor-agent",
    agent: "cursor-agent",
    session_id: "native-cursor-agent",
    name: "cursor side panel",
    cwd: "/fixture",
    status: "idle",
    project_id: null,
    last_activity_at: Date.now(),
    tokens_used: null,
  };
  await page.route("**/api/sessions/live?**", (route) =>
    route.fulfill({ json: { sessions: [cursor] } }),
  );
  await page.route("**/api/sessions/live/cursor-agent", (route) => route.fulfill({ json: cursor }));
  await page.route("**/api/sessions/live/*/transcript?**", (route) =>
    route.fulfill({ json: { total: 0, offset: 0, matches: [], turns: [] } }),
  );
  await gotoView(page, "tasks");
  const url = new URL(page.url());
  url.searchParams.set("chat", "open");
  await page.goto(url.toString());
  await openChatHistory(page);
  await page
    .locator('[data-testid="chat-history-row"][data-history-id="native:cursor-agent"]')
    .getByTestId("chat-resume-live")
    .click();
  await expect(page).toHaveURL(/\/chat\?(.*&)?sessionView=cursor-agent/);
  await expect(page.getByTestId("session-view")).toBeVisible();
  await expect(page.getByTestId("chat-input").filter({ visible: true })).toHaveCount(0);
});
