import { join } from "node:path";
import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, type Page, type Route, test } from "@playwright/test";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

async function capture(page: Page, name: string) {
  const directory = process.env.ORC_SCREENSHOT_DIR;
  if (directory)
    await page.screenshot({ path: join(directory, `${name}.png`), animations: "disabled" });
}

for (const width of [1440, 390]) {
  test.describe(`idle compaction at ${width}px`, () => {
    test.use({ hasTouch: width === 390 });
    test("@sanity saves settings and displays the chat timeline", async ({ page }) => {
      const id = crypto.randomUUID();
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript((secret) => {
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      }, API_SECRET);
      await page.goto("/settings?settingsSection=agents&agentsTab=chat");
      const form = page.getByTestId("idle-compaction-settings");
      const mode = page.getByTestId("idle-compaction-mode");
      await expect(form).toBeVisible();
      const previous = await mode.inputValue();
      if (previous === "off") {
        await form.scrollIntoViewIfNeeded();
        await capture(page, `idle-compaction-off-${width}`);
      }
      try {
        await mode.selectOption("observe");
        await page.getByTestId("idle-compaction-save").click();
        await expect(page.getByTestId("idle-compaction-saved")).toBeVisible();
        await page.reload();
        await expect(mode).toHaveValue("observe");
        await page.getByTestId("idle-compaction-advanced").click();
        await expect(page.getByTestId("idle-compaction-lead_seconds")).toHaveValue("45");
        await form.scrollIntoViewIfNeeded();
        await capture(page, `idle-compaction-settings-${width}`);
        if (width === 1440) {
          await toggleThemeInPlace(page);
          await capture(page, "idle-compaction-settings-desktop-alt");
        }
        const help = page.getByTestId("idle-compaction-help");
        if (width === 390) await help.tap();
        else {
          await help.scrollIntoViewIfNeeded();
          // Radix closes the tooltip when the scroll event from bringing its trigger into view fires.
          await help.evaluate(
            (button) =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                  (button as HTMLElement).focus({ preventScroll: true });
                  resolve();
                });
              }),
          );
        }
        await expect(page.getByTestId("idle-compaction-help-content")).toBeVisible();
        await capture(page, `idle-compaction-help-${width}`);
      } finally {
        await page.getByTestId("idle-compaction-mode").selectOption(previous);
        await page.getByTestId("idle-compaction-save").click();
        await expect(page.getByTestId("idle-compaction-saved")).toBeVisible();
      }

      const now = Date.now();
      const runId = crypto.randomUUID();
      const sourceId = width === 390 ? crypto.randomUUID() : null;
      let finished = false;
      const thread: ChatThread = {
        id,
        title: "Build pipeline investigation",
        config: ChatSettingsSchema.parse({ agent: "claude" }),
        cwd: "/demo/build-pipeline",
        host: null,
        runtimeId: crypto.randomUUID(),
        sourceId,
        backend: "claude",
        updatedAt: now,
        turn: { runId, startedAt: now - 2000, status: "completed", automation: "idle_compaction" },
        messages: [
          {
            id: "prompt",
            role: "user",
            timestamp: now - 4000,
            content: "Find the slowest stage in the demo build.",
          },
          {
            id: "answer",
            role: "assistant",
            timestamp: now - 3000,
            content:
              "The integration-test stage is the slowest. The next step is to inspect the database setup.",
          },
          {
            id: "compact",
            role: "user",
            timestamp: now - 2000,
            content: "/compact",
            automation: "idle_compaction",
          },
          {
            id: "compacted",
            role: "assistant",
            timestamp: now - 1000,
            content: "",
            turn: {
              startedAt: now - 2000,
              finishedAt: now - 1000,
              outcome: "completed",
              idleCompaction: sourceId ? {} : { preTokens: 256_000, postTokens: 116_000 },
            },
          },
          {
            id: "followup",
            role: "user",
            timestamp: now,
            content: "Continue with the database setup.",
          },
        ],
      };
      await page.route("**/api/chat/models?**", (route) =>
        route.fulfill({ json: { models: [], warning: null } }),
      );
      if (sourceId) {
        await page.route(`**/api/sessions/live/${sourceId}/cache`, (route) =>
          route.fulfill({
            json: {
              latest: null,
              totals: null,
              output_tokens: null,
              requests: null,
              timeline: null,
              compactions: finished
                ? [
                    {
                      recorded_at: new Date(now - 1500).toISOString(),
                      pre_tokens: 256_000,
                      post_tokens: 116_000,
                      trigger: "manual",
                    },
                  ]
                : [],
            },
          }),
        );
      }
      await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
        route.fulfill({
          json: { threads: [{ id, title: thread.title, updatedAt: now, running: false }] },
        }),
      );
      const resourceStreams: Route[] = [];
      await page.route("**/api/events", (route) => {
        resourceStreams.push(route);
      });
      await page.route(`**/api/chat/threads/${id}{,?window=tail*}`, (route) =>
        route.fulfill({
          json: finished
            ? thread
            : { ...thread, turn: undefined, messages: thread.messages.slice(0, 2) },
        }),
      );
      await page.route(`**/api/chat/threads/${id}/session`, (route) =>
        route.fulfill({
          json: {
            changed: false,
            running: false,
            live: null,
            queued: [],
            ...(finished ? { idleCompactionRunId: runId } : {}),
          },
        }),
      );
      await page.route(`**/api/chat/threads/${id}/live`, (route) => route.fulfill({ status: 204 }));
      await page.goto(`/tasks?chat=full&chatThread=${id}`);
      const status = page.getByTestId("chat-idle-compaction-status");
      await expect(page.getByTestId("chat-message").first()).toBeVisible();
      await expect(status).toHaveCount(0);
      await expect.poll(() => resourceStreams.length).toBeGreaterThan(0);
      finished = true;
      await resourceStreams[0]?.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: 'event: change\ndata: {"resources":["sessions","usage"]}\n\n',
      });
      await expect(status).toContainText("Context compacted automatically");
      await expect(status).toContainText("256k → 116k tokens");
      await expect(page.getByTestId("chat-turn-divider-compaction")).toHaveCount(0);
      await expect(page.getByTestId("chat-message").filter({ hasText: "/compact" })).toHaveCount(0);
      await status.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await capture(page, `idle-compaction-chat-${width}`);
      if (width === 1440) {
        await toggleThemeInPlace(page);
        await capture(page, "idle-compaction-chat-desktop-alt");
      }
    });
  });
}
