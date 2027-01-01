import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";

const ID = "70000000-0000-4000-8000-000000000001";

for (const width of [1440, 390]) {
  test(`@sanity a large chat shows its text before its tool activity at ${width}px`, async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const full: ChatThread = {
      id: ID,
      title: "Round cart totals to cents",
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      cwd: "/home/demo/acme-shop",
      host: null,
      runtimeId: null,
      sourceId: null,
      backend: "codex-cli",
      updatedAt: now,
      messages: [
        { id: "ask", role: "user", content: "Why do the totals drift?", timestamp: now - 2_000 },
        {
          id: "answer",
          role: "assistant",
          content: "The subtotal is rounded too late.",
          timestamp: now - 1_000,
          activity: [
            {
              type: "tool",
              id: "read",
              name: "Read",
              input: JSON.stringify({ file_path: "/home/demo/acme-shop/cart.ts" }),
              result: "export const total = 1;",
            },
          ],
        },
      ],
    };
    const text: ChatThread = {
      ...full,
      messages: full.messages.map(({ activity: _, ...message }) => message),
      activityDeferred: true,
    };
    const release = Promise.withResolvers<void>();
    let fullReads = 0;
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    }, API_SECRET);
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [{ id: "demo", label: "Demo" }], warning: null } }),
    );
    await page.route(`**/api/chat/threads/${ID}/live`, (route) => route.fulfill({ status: 204 }));
    await page.route(`**/api/chat/threads/${ID}{,?window=tail*}`, async (route) => {
      if (new URL(route.request().url()).searchParams.get("activity") === "defer")
        return route.fulfill({ json: text });
      fullReads++;
      if (fullReads === 1) return route.fulfill({ status: 503, json: { error: "busy" } });
      await release.promise;
      return route.fulfill({ json: full });
    });

    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/chat?chatThread=${ID}`);
    const messages = page.getByTestId("chat-message").filter({ visible: true });
    await expect(messages).toHaveCount(2);
    await expect(messages.last()).toContainText("The subtotal is rounded too late.");
    const loading = page.getByTestId("chat-activity-loading").filter({ visible: true });
    await expect(loading).toHaveText("Loading tool activity…");
    await expect(messages.last().getByText("Worked")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`text-first-${width}.png`) });

    await expect.poll(() => fullReads).toBeGreaterThan(1);
    release.resolve();
    await expect(loading).toHaveCount(0);
    await messages.last().getByText("Worked · 1 tool").click();
    await expect(messages.last().getByTestId("chat-tool")).toContainText("cart.ts");
    await expect(messages).toHaveCount(2);
    await expect(messages.last()).toContainText("The subtotal is rounded too late.");
    await page.screenshot({ path: testInfo.outputPath(`activity-loaded-${width}.png`) });
  });
}

for (const status of [429, 403]) {
  test(`@sanity tool activity answered with ${status} ${status === 429 ? "is asked for again" : "stops loading and says so"}`, async ({
    page,
  }) => {
    const now = Date.now();
    const full: ChatThread = {
      id: ID,
      title: "Round cart totals to cents",
      config: ChatSettingsSchema.parse({ agent: "codex" }),
      cwd: "/home/demo/acme-shop",
      host: null,
      runtimeId: null,
      sourceId: null,
      backend: "codex-cli",
      updatedAt: now,
      messages: [
        {
          id: "answer",
          role: "assistant",
          content: "The subtotal is rounded too late.",
          timestamp: now,
          activity: [{ type: "tool", id: "read", name: "Read", input: "{}", result: "ok" }],
        },
      ],
    };
    let refused = false;
    await page.addInitScript((secret) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    }, API_SECRET);
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [{ id: "demo", label: "Demo" }], warning: null } }),
    );
    await page.route(`**/api/chat/threads/${ID}/live`, (route) => route.fulfill({ status: 204 }));
    await page.route(`**/api/chat/threads/${ID}{,?window=tail*}`, (route) => {
      if (new URL(route.request().url()).searchParams.get("activity") === "defer")
        return route.fulfill({
          json: {
            ...full,
            activityDeferred: true,
            messages: full.messages.map(({ activity: _, ...message }) => message),
          },
        });
      if (refused && status === 429) return route.fulfill({ json: full });
      refused = true;
      return route.fulfill({ status, json: { error: "Refused by the demo server." } });
    });

    await page.goto(`/chat?chatThread=${ID}`);
    const answer = page.getByTestId("chat-message").filter({ visible: true });
    await expect(answer).toContainText("The subtotal is rounded too late.");
    await expect.poll(() => refused).toBe(true);
    const error = page.getByTestId("chat-error").filter({ visible: true });
    if (status === 429) {
      await expect(answer.getByText("Worked · 1 tool")).toBeVisible();
      await expect(error).toHaveCount(0);
    } else {
      await expect(error).toContainText("Tool activity could not be loaded.");
    }
    await expect(page.getByTestId("chat-activity-loading").filter({ visible: true })).toHaveCount(
      0,
    );
  });
}
