import { readFile } from "node:fs/promises";
import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { openChatActions, settingsSection } from "./_chat-ui";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

const CAPTURE_DIR = process.env.ORC_CAPTURE_541_DIR ?? "";

function buildThread(now: number): ChatThread {
  return {
    id: HOME.chatA,
    title: "Refactor checkout rounding",
    config: ChatSettingsSchema.parse({
      agent: "claude",
      model: "claude-opus-4-1",
      permissionMode: "acceptEdits",
    }),
    cwd: "/home/demo/acme-shop",
    host: null,
    runtimeId: "6c1f0d8e-4a51-4a76-9b7f-2e1a3f5e9b21",
    sourceId: "live-demo-claude",
    backend: "claude-code",
    projectId: "proj-shop",
    updatedAt: now - 5 * 60_000,
    messages: [
      {
        id: `${HOME.chatA}-u1`,
        role: "user",
        content: "Audit the cart rounding logic.",
        timestamp: now - 32 * 60_000,
      },
      {
        id: `${HOME.chatA}-a1`,
        role: "assistant",
        content: "Found the floating-point drift in subtotal calculation.",
        timestamp: now - 28 * 60_000,
        model: "claude-sonnet-4-5",
        turn: {
          startedAt: now - 30 * 60_000,
          finishedAt: now - 28 * 60_000,
          durationMs: 120_000,
          outcome: "completed",
        },
      },
      {
        id: `${HOME.chatA}-u2`,
        role: "user",
        content: "Switch to Opus and write the fix plus tests.",
        timestamp: now - 18 * 60_000,
      },
      {
        id: `${HOME.chatA}-a2`,
        role: "assistant",
        content: "Applied the rounding fix and verified every cart test passes.",
        timestamp: now - 12 * 60_000,
        model: "claude-opus-4-1",
        turn: {
          startedAt: now - 16 * 60_000,
          finishedAt: now - 12 * 60_000,
          durationMs: 240_000,
          outcome: "completed",
        },
      },
    ],
  };
}

function buildAnalytics(now: number) {
  return {
    messages: 6,
    userMessages: 3,
    assistantMessages: 3,
    turns: 3,
    toolCalls: 6,
    toolFailures: 1,
    attachments: 0,
    startedAt: now - 32 * 60_000,
    lastActivityAt: now - 5 * 60_000,
    outcomes: { completed: 3, stopped: 0, interrupted: 0, failed: 0, running: 0 },
    durations: { averageMs: 140_000, medianMs: 120_000, p95Ms: 240_000, totalMs: 420_000 },
    toolTotal: 2,
    skills: [{ name: "orc-sdlc", loads: 1 }],
    tools: [
      { name: "Read", calls: 4, failures: 0 },
      { name: "Bash", calls: 2, failures: 1 },
    ],
    turnTimeline: [
      {
        index: 1,
        startedAt: now - 30 * 60_000,
        durationMs: 120_000,
        outcome: "completed",
        toolCalls: 2,
        toolFailures: 0,
        responseChars: 180,
        model: "claude-sonnet-4-5",
        usage: {
          input: 12_000,
          output: 4_500,
          cacheRead: 64_000,
          cacheWrite: 3_000,
          reasoning: 500,
          total: 84_000,
        },
        costUsd: 0.14145,
        usageSource: "recorded",
      },
      {
        index: 2,
        startedAt: now - 16 * 60_000,
        durationMs: 240_000,
        outcome: "completed",
        toolCalls: 3,
        toolFailures: 1,
        responseChars: 240,
        model: "claude-opus-4-1",
        usage: {
          input: 10_000,
          output: 6_000,
          cacheRead: 80_000,
          cacheWrite: 2_000,
          reasoning: 1_000,
          total: 99_000,
        },
        costUsd: 0.8325,
        usageSource: "recorded",
      },
      {
        index: 3,
        startedAt: now - 8 * 60_000,
        durationMs: 60_000,
        outcome: "completed",
        toolCalls: 1,
        toolFailures: 0,
        responseChars: 95,
        model: "acme/custom-local-v1",
        usage: {
          input: 4_000,
          output: 1_200,
          cacheRead: 12_000,
          cacheWrite: 0,
          reasoning: 0,
          total: 17_200,
        },
        costUsd: null,
        usageSource: "recorded",
      },
    ],
    turnTimelineTruncated: false,
    usage: {
      totals: {
        input: 26_000,
        output: 11_700,
        cacheRead: 156_000,
        cacheWrite: 5_000,
        reasoning: 1_500,
        total: 200_200,
      },
      attributed: {
        input: 26_000,
        output: 11_700,
        cacheRead: 156_000,
        cacheWrite: 5_000,
        reasoning: 1_500,
        total: 200_200,
      },
      unattributed: null,
      unattributedRequests: 0,
      cacheHitRate: 156_000 / (26_000 + 156_000 + 5_000),
      cacheSavingsUsd: 1.2435,
      totalCostUsd: 0.97395,
      costComplete: false,
      usageSource: "recorded",
      byModel: [
        {
          model: "claude-opus-4-1",
          turns: 1,
          requests: 3,
          usage: {
            input: 10_000,
            output: 6_000,
            cacheRead: 80_000,
            cacheWrite: 2_000,
            reasoning: 1_000,
            total: 99_000,
          },
          costUsd: 0.8325,
          cacheHitRate: 80_000 / 92_000,
          cacheSavingsUsd: 1.0725,
          usageSource: "recorded",
        },
        {
          model: "claude-sonnet-4-5",
          turns: 1,
          requests: 2,
          usage: {
            input: 12_000,
            output: 4_500,
            cacheRead: 64_000,
            cacheWrite: 3_000,
            reasoning: 500,
            total: 84_000,
          },
          costUsd: 0.14145,
          cacheHitRate: 64_000 / 79_000,
          cacheSavingsUsd: 0.171,
          usageSource: "recorded",
        },
        {
          model: "acme/custom-local-v1",
          turns: 1,
          requests: 1,
          usage: {
            input: 4_000,
            output: 1_200,
            cacheRead: 12_000,
            cacheWrite: 0,
            reasoning: 0,
            total: 17_200,
          },
          costUsd: null,
          cacheHitRate: 12_000 / 16_000,
          cacheSavingsUsd: null,
          usageSource: "recorded",
        },
      ],
    },
    context: {
      backend: "claude",
      model: "claude-opus-4-1",
      supported: true,
      reason: null,
      usage: {
        latest: {
          input_tokens: 48_000,
          cached_input_tokens: 40_000,
          cache_write_tokens: 2_000,
          recorded_at: new Date(now - 5 * 60_000).toISOString(),
          may_be_cold_after: null,
          context_tokens: 48_000,
          context_window: 200_000,
        },
        totals: {
          input_tokens: 187_000,
          cached_input_tokens: 156_000,
          cache_write_tokens: 5_000,
        },
        output_tokens: 13_200,
        requests: 6,
        compactions: [],
        timeline: [
          {
            request: 1,
            recorded_at: new Date(now - 30 * 60_000).toISOString(),
            context_tokens: 24_000,
            cached_input_tokens: 18_000,
            output_tokens: 2_000,
          },
          {
            request: 2,
            recorded_at: new Date(now - 16 * 60_000).toISOString(),
            context_tokens: 48_000,
            cached_input_tokens: 40_000,
            output_tokens: 4_000,
          },
        ],
      },
    },
    contextBreakdown: {
      contextTokens: 48_000,
      estimatedTokens: 46_500,
      totalTokens: 48_000,
      estimated: false,
      warning: null,
      categories: [
        {
          id: "baseline",
          label: "System & tools",
          tokens: 16_000,
          share: 16_000 / 48_000,
          count: 1,
          items: [],
          itemTotal: 0,
        },
        {
          id: "files",
          label: "Files",
          tokens: 12_400,
          share: 12_400 / 48_000,
          count: 4,
          items: [
            { label: "src/cart/total.ts", tokens: 9_200, count: 3 },
            { label: "src/cart/rounding.test.ts", tokens: 3_200, count: 1 },
          ],
          itemTotal: 2,
        },
        {
          id: "shell",
          label: "Shell",
          tokens: 8_600,
          share: 8_600 / 48_000,
          count: 3,
          items: [
            { label: "bun test src/cart", tokens: 6_100, count: 2 },
            { label: "git status", tokens: 2_500, count: 1 },
          ],
          itemTotal: 2,
        },
        {
          id: "skills",
          label: "Skills",
          tokens: 5_400,
          share: 5_400 / 48_000,
          count: 1,
          items: [{ label: "orc-sdlc", tokens: 5_400, count: 1 }],
          itemTotal: 1,
        },
        {
          id: "messages",
          label: "Messages",
          tokens: 4_000,
          share: 4_000 / 48_000,
          count: 6,
          items: [
            {
              label: "User: Switch to Opus and write the fix plus tests.",
              tokens: 2_400,
              count: 3,
            },
          ],
          itemTotal: 6,
        },
        {
          id: "reasoning",
          label: "Reasoning",
          tokens: 1_600,
          share: 1_600 / 48_000,
          count: 2,
          items: [{ label: "Checked the rounding boundary", tokens: 1_600, count: 1 }],
          itemTotal: 1,
        },
      ],
    },
  };
}

for (const viewport of [
  { width: 1440, height: 900, label: "desktop" },
  { width: 390, height: 844, label: "phone" },
]) {
  test(`session analytics per-turn usage, model split and unpriced help at ${viewport.label}`, async ({
    page,
  }) => {
    const now = Date.now();
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      localStorage.setItem("orc_theme", "dark");
    });
    await mockSessionHome(page, now);
    await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (route) =>
      route.fulfill({ json: buildThread(now) }),
    );
    await page.route(`**/api/chat/threads/${HOME.chatA}/analytics`, (route) =>
      route.fulfill({ json: buildAnalytics(now) }),
    );

    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    const dividerLink = page.getByTestId("chat-turn-divider-model-link");
    await expect(dividerLink).toBeVisible();
    await expect(dividerLink).toContainText("claude-opus-4-1");
    await dividerLink.click();

    const dialog = page.getByTestId("chat-analytics-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("chat-analytics-total-tokens")).toContainText("200k");
    await expect(dialog.getByTestId("chat-analytics-cache-hit-rate")).toContainText("83.4%");
    await expect(dialog.getByTestId("chat-analytics-cache-savings")).toContainText("$1.24");
    await expect(dialog.getByTestId("chat-analytics-total-cost")).toContainText("$0.97+");

    const breakdown = dialog.getByTestId("chat-context-breakdown");
    await expect(breakdown).toBeVisible();
    await expect(breakdown).toContainText("Latest context 48k tokens");
    await expect(breakdown.getByTestId("chat-context-map")).toBeVisible();
    await expect(breakdown).toContainText("System & tools");
    await expect(breakdown).toContainText("Files");
    await expect(breakdown).toContainText("Shell");
    await expect(breakdown).toContainText("Skills");
    await expect(breakdown).toContainText("12k");
    const filesRow = breakdown.locator(
      '[data-testid="chat-context-category"][data-category="files"]',
    );
    await filesRow.locator("summary").click();
    await expect(filesRow).toContainText("src/cart/total.ts");
    await expect(filesRow).toContainText("x3");
    if (CAPTURE_DIR) {
      await breakdown.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-breakdown.png`,
        animations: "disabled",
      });
    }

    const skillTable = dialog.getByTestId("chat-skill-table");
    await skillTable.scrollIntoViewIfNeeded();
    await expect(skillTable).toContainText("orc-sdlc");
    await expect(skillTable).toContainText("5k");

    const tokenMap = dialog.getByTestId("chat-token-map");
    await expect(tokenMap).toBeVisible();
    await expect(tokenMap).toContainText("Cache read");
    await expect(tokenMap).toContainText("Input");
    await expect(tokenMap).toContainText("77.9%");

    const modelSplit = dialog.getByTestId("chat-analytics-model-split");
    await modelSplit.scrollIntoViewIfNeeded();
    await expect(modelSplit).toBeVisible();
    await expect(modelSplit).toContainText("claude-opus-4-1");
    await expect(modelSplit).toContainText("claude-sonnet-4-5");
    await expect(modelSplit).toContainText("acme/custom-local-v1");
    const highlightedRow = modelSplit.locator('[data-highlighted="true"]:visible');
    await expect(highlightedRow).toHaveCount(1);
    await expect(highlightedRow).toContainText("claude-opus-4-1");
    await expect(highlightedRow).toHaveClass(/bg-surface-highest/);

    const tokensChart = dialog.getByTestId("chat-turn-tokens-chart");
    await tokensChart.scrollIntoViewIfNeeded();
    await expect(tokensChart).toBeVisible();
    await expect(tokensChart).toContainText("Input");
    await expect(tokensChart).toContainText("Output");
    await expect(tokensChart).toContainText("Cache read");
    await expect(tokensChart).toContainText("Cache write");

    await dialog.getByTestId("chat-turn-mode-duration").click();
    await expect(dialog.getByTestId("chat-turn-duration-chart")).toBeVisible();
    await dialog.getByTestId("chat-turn-mode-cache").click();
    await expect(dialog.getByTestId("chat-turn-cache-chart")).toBeVisible();
    await expect(dialog.getByTestId("chat-turn-cache-chart")).toContainText("83.4% cache hit");
    await dialog.getByTestId("chat-turn-mode-tokens").click();
    await expect(tokensChart).toBeVisible();

    await dialog.getByTestId("chat-turn-details").locator("summary").click();
    if (viewport.width >= 640) {
      const table = dialog.getByTestId("chat-turn-table");
      await expect(table).toBeVisible();
      await expect(table.getByTestId("chat-turn-row")).toHaveCount(3);
      await expect(table.getByTestId("chat-turn-row").nth(2)).toContainText("-");
      const unpricedHelp = table.getByTestId("chat-turn-unpriced-3");
      await unpricedHelp.hover();
      await expect(page.getByTestId("chat-turn-unpriced-3-content")).toContainText(
        "No price configured for this model. Add one in Settings -> Usage.",
      );
      await page.mouse.move(0, 0);
    } else {
      const mobileList = dialog.getByTestId("chat-turn-list-mobile");
      await expect(mobileList).toBeVisible();
      await expect(mobileList.getByTestId("chat-turn-row-mobile")).toHaveCount(3);
      await expect(mobileList.getByTestId("chat-turn-row-mobile").nth(2)).toContainText("-");
      const unpricedHelp = mobileList.getByTestId("chat-turn-unpriced-mobile-3");
      await unpricedHelp.hover();
      await expect(page.getByTestId("chat-turn-unpriced-mobile-3-content")).toContainText(
        "No price configured for this model. Add one in Settings -> Usage.",
      );
      await page.mouse.move(0, 0);
    }

    const overflow = await dialog.evaluate((node) => ({
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

    const downloadPromise = page.waitForEvent("download");
    await dialog.getByTestId("chat-analytics-download").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`session-analytics-${HOME.chatA}.json`);
    const downloadPath = await download.path();
    if (!downloadPath) throw new Error("Analytics download did not save a file");
    const exported = JSON.parse(await readFile(downloadPath, "utf8"));
    expect(exported.messages).toBe(6);
    expect(exported.usage.totals.total).toBe(200_200);
    expect(exported.contextBreakdown.categories[0].id).toBe("baseline");

    await dialog.getByTestId("chat-analytics-raw-toggle").click();
    const raw = dialog.getByTestId("chat-analytics-raw");
    await expect(raw).toBeVisible();
    await expect(raw).toContainText('"messages": 6');
    await expect(raw).toContainText('"contextBreakdown"');
    await expect(raw).toContainText('"turnTimeline"');
    await dialog.getByTestId("chat-analytics-raw-toggle").click();
    await expect(dialog.getByTestId("chat-analytics-total-tokens")).toContainText("200k");

    if (CAPTURE_DIR) {
      await dialog.evaluate((node) => {
        node.scrollTop = 0;
      });
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}.png`,
        animations: "disabled",
      });
      await tokensChart.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-turns.png`,
        animations: "disabled",
      });
      await dialog.getByTestId("chat-analytics-model-split").scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-models.png`,
        animations: "disabled",
      });
      await dialog.locator("#chat-analytics-context-heading").scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-context.png`,
        animations: "disabled",
      });
      await dialog.getByTestId("chat-analytics-tools-heading").scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-tools.png`,
        animations: "disabled",
      });
      await dialog.getByTestId("chat-turn-mode-cache").click();
      await dialog.getByTestId("chat-turn-cache-chart").scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-cache.png`,
        animations: "disabled",
      });
      await dialog.getByTestId("chat-turn-mode-tokens").click();
      await dialog.getByTestId("chat-analytics-raw-toggle").click();
      await expect(dialog.getByTestId("chat-analytics-raw")).toBeVisible();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-raw.png`,
        animations: "disabled",
      });
      await dialog.getByTestId("chat-analytics-raw-toggle").click();
    }

    await toggleThemeInPlace(page);
    const lightOverflow = await dialog.evaluate((node) => ({
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    }));
    expect(lightOverflow.scrollWidth).toBeLessThanOrEqual(lightOverflow.clientWidth + 1);
    if (CAPTURE_DIR) {
      await dialog.evaluate((node) => {
        node.scrollTop = 0;
      });
      await page.waitForTimeout(150);
      await page.screenshot({
        path: `${CAPTURE_DIR}/orc-541-${viewport.label}-light.png`,
        animations: "disabled",
      });
    }
  });
}

test("model pricing override editor in Settings -> Usage saves custom rates", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript((secret) => {
    localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
    localStorage.setItem("orc_theme", "dark");
  }, API_SECRET);
  let savedPricing: Record<string, unknown> = {};
  await page.route("**/api/usage/report?*", (route) =>
    route.fulfill({
      json: {
        days: 30,
        since: new Date().toISOString(),
        granularity: "day",
        filters: { agent: null, model: null },
        totals: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          other_tokens: 0,
          total_tokens: 0,
          requests: 0,
          sessions: 0,
          estimated_requests: 0,
        },
        agents: [],
        models: [],
        buckets: [],
        coverage: {
          indexed_sessions: 0,
          unindexed_sessions: 0,
          unindexed_tokens: 0,
          unknown_sessions: 0,
          unsupported_sessions: 0,
          estimated_sessions: 0,
        },
      },
    }),
  );
  await page.route("**/api/usage/quotas", (route) => route.fulfill({ json: { accounts: [] } }));
  await page.route(/\/api\/settings$/, async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as { model_pricing?: Record<string, unknown> };
      savedPricing = body.model_pricing ?? {};
      await route.fulfill({ json: { model_pricing: savedPricing } });
      return;
    }
    await route.fulfill({ json: { model_pricing: savedPricing } });
  });

  await page.goto("/settings");
  await settingsSection(page, "usage");
  const pricing = page.getByTestId("usage-model-pricing");
  await pricing.locator("summary").first().click();
  await page.getByTestId("usage-pricing-add").click();
  await page.getByTestId("usage-pricing-model-input").fill("acme/custom-local-v1");
  await page.getByTestId("usage-pricing-input-rate").fill("2");
  await page.getByTestId("usage-pricing-output-rate").fill("8");
  await page.getByTestId("usage-pricing-cache-read-rate").fill("0.2");
  await page.getByTestId("usage-pricing-cache-write-rate").fill("2.5");
  await page.getByTestId("usage-pricing-save").click();

  const row = page.getByTestId("usage-pricing-override-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("acme/custom-local-v1");
  await expect(row).toContainText("In $2");

  await page.getByTestId("usage-pricing-add").click();
  await page.getByTestId("usage-pricing-model-input").fill("__proto__");
  await page.getByTestId("usage-pricing-input-rate").fill("1");
  await page.getByTestId("usage-pricing-output-rate").fill("2");
  await page.getByTestId("usage-pricing-save").click();
  await expect(page.getByTestId("usage-pricing-error")).toContainText("reserved");

  const section = page.getByTestId("settings-usage");
  expect(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
});

test("model-change divider with CLI alias highlights the resolved API model row", async ({
  page,
}) => {
  const now = Date.now();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockSessionHome(page, now);
  const aliasThread = buildThread(now);
  aliasThread.messages = aliasThread.messages.map((message, index) =>
    index === 3 ? { ...message, model: "opus[1m]" } : message,
  );
  await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (route) =>
    route.fulfill({ json: aliasThread }),
  );
  await page.route(`**/api/chat/threads/${HOME.chatA}/analytics`, (route) =>
    route.fulfill({ json: buildAnalytics(now) }),
  );
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
  const dividerLink = page.getByTestId("chat-turn-divider-model-link");
  await expect(dividerLink).toContainText("opus[1m]");
  await dividerLink.click();
  const modelSplit = page
    .getByTestId("chat-analytics-dialog")
    .getByTestId("chat-analytics-model-split");
  const highlighted = modelSplit.locator('[data-highlighted="true"]:visible');
  await expect(highlighted).toHaveCount(1);
  await expect(highlighted).toContainText("claude-opus-4-1");
  await expect(highlighted).toHaveClass(/bg-surface-highest/);
});

test("analytics behind an expired sign-in proxy says so and offers a reload", async ({ page }) => {
  const now = Date.now();
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockSessionHome(page, now);
  await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (route) =>
    route.fulfill({ json: buildThread(now) }),
  );
  await page.route(`**/api/chat/threads/${HOME.chatA}/analytics`, (route) =>
    route.fulfill({
      status: 302,
      headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/orc" },
      body: "",
    }),
  );
  await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
  await openChatActions(page, "chat-analytics-button");
  await page.getByTestId("chat-analytics-button").first().click();
  const dialog = page.getByTestId("chat-analytics-dialog");
  await expect(dialog.getByTestId("chat-analytics-error")).toHaveText(
    "The sign-in to the proxy in front of ORC expired. Reload the page to sign in again.",
  );
  await expect(dialog.getByTestId("chat-analytics-retry")).toHaveText("Reload page");
});
