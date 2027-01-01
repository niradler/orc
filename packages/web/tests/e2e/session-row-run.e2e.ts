import { expect, test } from "@playwright/test";
import { openChatHistory } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

for (const width of [1440, 390]) {
  test(`a live session row discloses its model and keeps elevated access visible at ${width}px`, async ({
    page,
  }) => {
    const now = Date.now();
    const row = (id: string, name: string, extra: object) => ({
      id,
      session_id: `runtime-${id}`,
      name,
      agent: "claude",
      status: "stopped",
      cwd: "/fixture/run",
      host: null,
      project_id: null,
      task: null,
      created_at: new Date(now - 60_000).toISOString(),
      last_activity_at: new Date(now - 60_000).toISOString(),
      ...extra,
    });
    const sessions = [
      row("with-run", "Session with model", {
        model: "claude-opus-5-5",
        permission_mode: "acceptEdits",
      }),
      row("long-run", "Session with a long model name", {
        model: "gpt-6.1-terra-with-a-very-long-provider-specific-model-identifier",
        permission_mode: "never/danger-full-access",
      }),
      row("without-run", "Session without model", { model: null, permission_mode: null }),
      row("child", "Explore subagent", { parent_id: "with-run", model: "claude-haiku-5" }),
    ];
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    }, API_SECRET);
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
      route.fulfill({ json: { threads: [] } }),
    );
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({ json: { sessions, has_more: false } }),
    );
    await page.route("**/api/sessions/archive?**", (route) =>
      route.fulfill({ json: { sessions: [], has_more: false } }),
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tasks?chat=full");
    await openChatHistory(page);
    const list = page.getByTestId("chat-session-list");
    const withRun = list.locator('[data-history-id="native:with-run"]');
    await expect(withRun).not.toContainText("Opus 5.5");
    await expect(withRun.getByTestId("chat-session-mode")).toHaveCount(0);
    const longRun = list.locator('[data-history-id="native:long-run"]');
    const elevated = longRun.getByTestId("chat-session-mode");
    await expect(elevated).toBeVisible();
    await expect(elevated).toHaveAttribute("aria-label", "Full access");
    await expect(elevated).toHaveAttribute("data-mode", "never/danger-full-access");
    await longRun.getByTestId("chat-session-details").click();
    const longDetails = page.getByTestId("session-history-details");
    await expect(longDetails).toContainText("GPT-6.1 Terra");
    await expect(longDetails).toContainText("Full access");
    expect(await longDetails.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(longDetails).toBeHidden();
    await expect(
      list.locator('[data-history-id="native:without-run"]').getByTestId("chat-session-mode"),
    ).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    const rowButton = withRun.getByTestId("chat-resume-live");
    const chip = rowButton.getByTestId("chat-session-subagent-count");
    await expect(chip).toHaveText("1");
    await expect(chip).toHaveAttribute("aria-label", "1 subagent");
    await expect(
      list
        .locator('[data-history-id="native:without-run"]')
        .getByTestId("chat-session-subagent-count"),
    ).toHaveCount(0);
    if (width < 640)
      expect((await rowButton.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await rowButton.hover();
    await expect(page.getByTestId("session-history-details")).toHaveCount(0);
    const hint = withRun.getByTestId("chat-session-details");
    await hint.hover();
    await hint.click();
    await page.mouse.move(0, 0);
    const details = page.getByTestId("session-history-details");
    await expect(details).toBeVisible();
    await expect(details).toContainText("Created");
    await expect(details).toContainText("/fixture/run");
    await expect(details).toContainText("Opus 5.5");
    await expect(details).toContainText("Allow edits");
    await expect(details).not.toContainText("Host");
    await expect(details).not.toContainText("Not recorded");
    const detailsBounds = await details.boundingBox();
    expect(detailsBounds?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((detailsBounds?.x ?? 0) + (detailsBounds?.width ?? width + 1)).toBeLessThanOrEqual(
      width,
    );
    if (process.env.ORC_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/session-row-run-${width}.png`,
      });
    const active = await withRun.getAttribute("data-active");
    await details.click();
    await expect(details).toBeVisible();
    await expect(withRun).toHaveAttribute("data-active", active ?? "false");
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await rowButton.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(hint).toBeFocused();
    await expect(page.getByTestId("session-history-details")).toBeVisible();
    await page.keyboard.press("Escape");
    if (width === 390) {
      for (const id of ["chat-session-actions", "chat-session-details"]) {
        const box = await withRun.getByTestId(id).boundingBox();
        expect(box?.width).toBeGreaterThanOrEqual(44);
        expect(box?.height).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width, height: 360 });
    }
    await rowButton.click({ button: "right" });
    await expect(page.getByTestId("session-history-details")).toBeVisible();
    await expect(withRun).toHaveAttribute("data-active", active ?? "false");
    const send = page.getByTestId("session-send-to-host");
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport();
    await page.getByTestId("rename-session").click();
    await expect(page.getByTestId("session-rename-input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-rename-input")).toBeHidden();
    expect(
      await rowButton.evaluate((el) => el.querySelectorAll("[aria-label^='About']").length),
    ).toBe(0);
  });
}
