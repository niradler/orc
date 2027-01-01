import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { openChatSettings, showSessionSection } from "./_chat-ui";
import { repoRoot } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

// Docs screenshots for the chat session surfaces. Set ORC_CAPTURE_CHAT_SCREENS=1
// to refresh docs/public/screens.
const CAPTURE = process.env.ORC_CAPTURE_CHAT_SCREENS === "1";
test.skip(!CAPTURE, "docs capture");

/** The session page reads the same payload as the chat analytics route. */
function analyticsFixture(now: number) {
  return {
    messages: 4,
    userMessages: 2,
    assistantMessages: 2,
    turns: 2,
    toolCalls: 5,
    toolFailures: 1,
    attachments: 0,
    startedAt: now - 32 * 60_000,
    lastActivityAt: now - 12 * 60_000,
    outcomes: { completed: 2, stopped: 0, failed: 0, running: 0 },
    durations: { averageMs: 171_000, medianMs: 171_000, p95Ms: 224_000, totalMs: 342_000 },
    toolTotal: 3,
    skills: [
      { name: "nir-collab", loads: 2 },
      { name: "orc-track", loads: 1 },
    ],
    tools: [
      { name: "Bash", calls: 3, failures: 1 },
      { name: "Read", calls: 1, failures: 0 },
      { name: "Edit", calls: 1, failures: 0 },
    ],
    turnTimeline: [
      {
        index: 1,
        startedAt: now - 30 * 60_000,
        durationMs: 118_000,
        outcome: "completed",
        toolCalls: 2,
        toolFailures: 0,
        responseChars: 220,
        model: "claude-sonnet-4-5",
        usage: {
          input: 12_400,
          output: 6_240,
          cacheRead: 68_100,
          cacheWrite: 3_072,
          reasoning: 1_200,
          total: 91_012,
        },
        costUsd: 0.1808,
        usageSource: "recorded",
      },
      {
        index: 2,
        startedAt: now - 16 * 60_000,
        durationMs: 224_000,
        outcome: "completed",
        toolCalls: 3,
        toolFailures: 1,
        responseChars: 118,
        model: "claude-opus-4-1",
        usage: {
          input: 8_580,
          output: 9_820,
          cacheRead: 74_200,
          cacheWrite: 2_048,
          reasoning: 1_500,
          total: 96_148,
        },
        costUsd: 1.1274,
        usageSource: "recorded",
      },
    ],
    turnTimelineTruncated: false,
    usage: {
      totals: {
        input: 20_980,
        output: 16_060,
        cacheRead: 142_300,
        cacheWrite: 5_120,
        reasoning: 2_700,
        total: 187_160,
      },
      attributed: {
        input: 20_980,
        output: 16_060,
        cacheRead: 142_300,
        cacheWrite: 5_120,
        reasoning: 2_700,
        total: 187_160,
      },
      unattributed: null,
      unattributedRequests: 0,
      cacheHitRate: 142_300 / (20_980 + 142_300 + 5_120),
      cacheSavingsUsd: 1.1757,
      totalCostUsd: 1.3082,
      costComplete: true,
      usageSource: "recorded",
      byModel: [
        {
          model: "claude-opus-4-1",
          turns: 1,
          requests: 6,
          usage: {
            input: 8_580,
            output: 9_820,
            cacheRead: 74_200,
            cacheWrite: 2_048,
            reasoning: 1_500,
            total: 96_148,
          },
          costUsd: 1.1274,
          cacheHitRate: 74_200 / (8_580 + 74_200 + 2_048),
          cacheSavingsUsd: 0.994,
          usageSource: "recorded",
        },
        {
          model: "claude-sonnet-4-5",
          turns: 1,
          requests: 6,
          usage: {
            input: 12_400,
            output: 6_240,
            cacheRead: 68_100,
            cacheWrite: 3_072,
            reasoning: 1_200,
            total: 91_012,
          },
          costUsd: 0.1808,
          cacheHitRate: 68_100 / (12_400 + 68_100 + 3_072),
          cacheSavingsUsd: 0.1817,
          usageSource: "recorded",
        },
      ],
    },
    context: {
      backend: "claude",
      model: "claude-sonnet-4-5",
      supported: true,
      reason: null,
      usage: {
        latest: {
          input_tokens: 48_210,
          cached_input_tokens: 41_120,
          cache_write_tokens: 2_048,
          recorded_at: new Date(now - 12 * 60_000).toISOString(),
          may_be_cold_after: null,
        },
        totals: {
          input_tokens: 168_400,
          cached_input_tokens: 142_300,
          cache_write_tokens: 5_120,
        },
        output_tokens: 18_760,
        requests: 12,
        compactions: [
          {
            recorded_at: new Date(now - 20 * 60_000).toISOString(),
            pre_tokens: 122_000,
            post_tokens: 48_000,
          },
        ],
        timeline: [
          16_000, 21_000, 26_000, 32_000, 39_000, 46_000, 122_000, 48_000, 48_100, 48_150, 48_200,
          48_210,
        ].map((context, index) => ({
          request: index + 1,
          recorded_at: new Date(now - (32 - index * 2) * 60_000).toISOString(),
          context_tokens: context,
          cached_input_tokens: Math.round(context * 0.85),
          output_tokens: 900 + index * 100,
        })),
      },
    },
    contextBreakdown: {
      contextTokens: 48_210,
      estimatedTokens: 44_000,
      totalTokens: 48_210,
      estimated: false,
      warning: null,
      categories: [
        {
          id: "baseline",
          label: "System & tools",
          tokens: 15_000,
          share: 15_000 / 48_210,
          count: 1,
          items: [],
          itemTotal: 0,
        },
        {
          id: "files",
          label: "Files",
          tokens: 13_210,
          share: 13_210 / 48_210,
          count: 4,
          items: [{ label: "src/cart/total.ts", tokens: 9_400, count: 3 }],
          itemTotal: 2,
        },
        {
          id: "shell",
          label: "Shell",
          tokens: 8_000,
          share: 8_000 / 48_210,
          count: 3,
          items: [{ label: "bun test src/cart", tokens: 5_400, count: 2 }],
          itemTotal: 2,
        },
        {
          id: "skills",
          label: "Skills",
          tokens: 6_900,
          share: 6_900 / 48_210,
          count: 3,
          items: [
            { label: "nir-collab", tokens: 4_600, count: 2 },
            { label: "orc-track", tokens: 2_300, count: 1 },
          ],
          itemTotal: 2,
        },
        {
          id: "messages",
          label: "Messages",
          tokens: 3_400,
          share: 3_400 / 48_210,
          count: 4,
          items: [
            { label: "User: Cart totals show fractions of a cent.", tokens: 1_900, count: 2 },
          ],
          itemTotal: 4,
        },
        {
          id: "reasoning",
          label: "Reasoning",
          tokens: 1_700,
          share: 1_700 / 48_210,
          count: 2,
          items: [{ label: "Checked the rounding boundary", tokens: 1_700, count: 1 }],
          itemTotal: 1,
        },
      ],
    },
  };
}

for (const width of [1440, 390]) {
  test(`chat session UI screenshots at ${width}px`, async ({ page }, testInfo) => {
    const now = Date.now();
    const suffix = width === 1440 ? "desktop" : "phone";
    const shot = async (name: string) => {
      await page.screenshot({
        path: `${repoRoot()}/docs/public/screens/${name}-${suffix}.png`,
        animations: "disabled",
      });
    };
    const thread: ChatThread = {
      id: HOME.chatA,
      title: "Round cart totals to cents",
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
      capabilities: {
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
        rollback: true,
      },
      updatedAt: now - 12 * 60_000,
      messages: [
        {
          id: `${HOME.chatA}-q1`,
          role: "user",
          content: "Cart totals show fractions of a cent. Please round them to cents.",
          timestamp: now - 32 * 60_000,
        },
        {
          id: `${HOME.chatA}-a1`,
          role: "assistant",
          content:
            "I found the rounding in `src/cart/total.ts`. The subtotal is multiplied before the discount, so the last digit drifts.\n\nI will round once at the money boundary and add a regression test.",
          timestamp: now - 28 * 60_000,
          model: "claude-sonnet-4-5",
          turn: {
            startedAt: now - 30 * 60_000,
            finishedAt: now - 28 * 60_000,
            durationMs: 118_000,
            outcome: "completed",
          },
          activity: [
            { type: "tool", id: "t1", name: "Read", input: "src/cart/total.ts" },
            {
              type: "tool",
              id: "t2",
              name: "Edit",
              input: "src/cart/total.ts",
              result: "Updated 2 lines",
            },
          ],
        },
        {
          id: `${HOME.chatA}-q2`,
          role: "user",
          content: "Run the cart tests before you finish.",
          timestamp: now - 18 * 60_000,
        },
        {
          id: `${HOME.chatA}-a2`,
          role: "assistant",
          content:
            "The cart suite passes with the rounding change. Two snapshots needed updating for the new cent formatting.",
          timestamp: now - 12 * 60_000,
          model: "claude-opus-4-1",
          turn: {
            startedAt: now - 16 * 60_000,
            finishedAt: now - 12 * 60_000,
            durationMs: 224_000,
            outcome: "completed",
          },
          activity: [
            { type: "tool", id: "t3", name: "Bash", input: "bun test src/cart" },
            {
              type: "tool",
              id: "t4",
              name: "Bash",
              input: "bun test src/cart --update-snapshots",
              result: "2 snapshots updated",
            },
            {
              type: "tool",
              id: "t5",
              name: "Bash",
              input: "bun test src/cart",
              isError: true,
              result: "One formatting assertion still fails",
            },
          ],
        },
      ],
    };
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      localStorage.setItem("orc_theme", "dark");
      // A little more room than the default shows full session titles in docs shots.
      localStorage.setItem("orc_chat_history_width", "320");
    });
    await mockSessionHome(page, now);
    if (CAPTURE)
      await page.route("**/api/chat/models?**", (route) =>
        route.fulfill({
          json: {
            models: [
              { id: "claude-opus-4-1", label: "Claude Opus 4.1" },
              { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
            ],
            warning: null,
          },
        }),
      );
    await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (route) =>
      route.fulfill({ json: thread }),
    );
    await page.route("**/api/git/worktrees?**", (route) =>
      route.fulfill({
        json: {
          root: "/home/demo/acme-shop",
          worktrees: [
            {
              path: "/home/demo/acme-shop",
              branch: "fix/cart-rounding",
              head: null,
              main: true,
              dirty: true,
              detached: false,
              locked: false,
              prunable: false,
            },
          ],
        },
      }),
    );
    await page.route("**/api/git/branches?**", (route) =>
      route.fulfill({
        json: {
          root: "/home/demo/acme-shop",
          current: "fix/cart-rounding",
          default_branch: "main",
          local: ["main", "fix/cart-rounding"],
          remote: ["origin/main"],
        },
      }),
    );
    await page.route("**/api/sessions/live/live-demo-claude/cache", (route) =>
      route.fulfill({
        json: {
          latest: {
            input_tokens: 48_210,
            cached_input_tokens: 41_120,
            cache_write_tokens: 2_048,
            recorded_at: new Date(now - 12 * 60_000).toISOString(),
            may_be_cold_after: null,
          },
          totals: {
            input_tokens: 168_400,
            cached_input_tokens: 142_300,
            cache_write_tokens: 5_120,
          },
          output_tokens: 18_760,
          requests: 12,
          compactions: [
            {
              recorded_at: new Date(now - 20 * 60_000).toISOString(),
              pre_tokens: 88_400,
              post_tokens: 12_200,
              trigger: "auto",
            },
          ],
          timeline: null,
        },
      }),
    );
    const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
    const project = (id: string, name: string, scope: string) => ({
      id,
      name,
      description: null,
      status: "active",
      scope,
      git_remote_url: null,
      github_sync: null,
      github_sync_state: null,
      tags: null,
      obsidian_path: null,
      max_workers: null,
      upload_directory: null,
      workspace: {
        setup_script: null,
        dev_script: null,
        setup_timeout_secs: 0,
        port_base: null,
        port_count: 0,
        env: [],
      },
      created_at: iso(240),
      updated_at: iso(240),
    });
    await page.route(/\/api\/projects(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          projects: [
            project("proj-shop", "Acme Shop", "/home/demo/acme-shop"),
            project("proj-billing", "Billing API", "/home/demo/billing-api"),
          ],
          offset: 0,
          limit: 50,
          next_offset: null,
        },
      }),
    );
    const liveSession = (
      id: string,
      sessionId: string,
      name: string,
      agent: string,
      cwd: string,
      projectId: string,
      status: string,
      minutesAgo: number,
    ) => ({
      id,
      session_id: sessionId,
      name,
      agent,
      status,
      waiting_for_human: false,
      cwd,
      host: null,
      project_id: projectId,
      task_id: null,
      task: null,
      handoff: null,
      summary: null,
      tokens_used: 21_000,
      tokens_estimated: false,
      created_at: iso(minutesAgo + 20),
      last_activity_at: iso(minutesAgo),
    });
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({
        json: {
          sessions: [
            liveSession(
              HOME.claudeLive,
              "60000000-0000-4000-8000-000000000001",
              "Fix the cart total rounding",
              "claude",
              "/home/demo/acme-shop",
              "proj-shop",
              "running",
              1,
            ),
            liveSession(
              HOME.codexLive,
              "60000000-0000-4000-8000-000000000002",
              "Upgrade the payments SDK",
              "codex",
              "/home/demo/billing-api",
              "proj-billing",
              "running",
              6,
            ),
          ],
          total: 2,
          has_more: false,
        },
      }),
    );

    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    await expect(page.getByTestId("chat-message-content").last()).toContainText("snapshots");
    await page.getByTestId("session-project-breadcrumb").click();
    if (width === 390) await page.getByTestId("chat-header-workspace").click();
    await expect(page.getByTestId("chat-workspace-branch-name")).toBeVisible();
    await page.keyboard.press("Escape");
    if (width === 390) await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-workspace-folder")).toBeVisible();
    await expect(page.getByTestId("chat-workspace-branch")).toBeVisible();
    await expect(
      page.getByTestId("chat-agent-model-button").filter({ visible: true }),
    ).toHaveAttribute("data-mode", /.+/);
    // Agent, model and cache live on the turn.
    await expect(page.getByTestId("chat-session-strip")).toHaveCount(0);
    await expect(page.getByTestId("chat-header-state")).toHaveCount(0);
    // The turn records its own model, usage on the newest turn, and both dividers.
    await expect(page.getByTestId("chat-turn-model")).toHaveCount(2);
    await expect(page.getByTestId("chat-turn-divider-model")).toContainText("claude-opus-4-1");
    await expect(page.getByTestId("chat-turn-divider-compaction")).toContainText(
      "Context compacted automatically",
    );
    await expect(page.getByTestId("chat-turn-divider-compaction")).toContainText(
      "88k → 12k tokens",
    );
    await expect(page.getByTestId("chat-turn-tokens")).toContainText("48k tokens");
    await expect(page.getByTestId("chat-turn-cache")).toContainText("85% cached");
    await shot("chat-session-composer");
    if (CAPTURE) {
      await page.getByTestId("chat-agent-model-button").filter({ visible: true }).click();
      await expect(page.getByTestId("chat-agent-model-picker")).toBeVisible();
      await page.screenshot({
        path:
          width === 1440
            ? `${repoRoot()}/docs/public/screens/chat-agent-picker.png`
            : testInfo.outputPath(`chat-agent-picker-${width}.png`),
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("chat-agent-model-picker")).toBeHidden();
    }

    await page.route(`**/api/chat/threads/${HOME.chatA}/analytics`, (route) =>
      route.fulfill({ json: analyticsFixture(Date.now()) }),
    );
    await page.getByTestId("chat-options-button").click();
    await page.getByTestId("chat-analytics-button").filter({ visible: true }).first().click();
    const analytics = page.getByTestId("chat-analytics-dialog");
    await expect(analytics).toBeVisible();
    await expect(analytics.getByTestId("chat-analytics-turns")).toContainText("2");
    await expect(analytics.getByTestId("chat-context-breakdown")).toBeVisible();
    const compaction = analytics.getByTestId("chat-compaction-row");
    await expect(compaction).toHaveCount(1);
    await expect(compaction).toContainText("122k");
    await expect(compaction).toContainText("48k");
    await expect(compaction).toContainText("60.7%");
    await expect(analytics.getByTestId("chat-skill-row")).toHaveText([
      /nir-collab\s*2/,
      /orc-track\s*1/,
    ]);
    await analytics.getByTestId("chat-skill-table").scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`chat-analytics-dialog-${width}.png`) });
    await analytics.getByRole("button", { name: "Close", exact: true }).click();
    await expect(analytics).toBeHidden();

    await openChatSettings(page);
    await expect(page.getByTestId("chat-session-id-agent")).toContainText("6c1f0d8e");
    await expect(page.getByTestId("chat-settings-tab-analytics")).toHaveCount(0);
    if (width === 1440) await shot("chat-session-settings-overview");
    await page.getByTestId("chat-settings-tab-customize").click();
    if (width === 390) await shot("chat-session-settings-customize");
    await page.keyboard.press("Escape");

    // The session list now lives on the chat page; Recents shows every session flat.
    await page.goto("/chat?project=all&sessionList=show");
    await showSessionSection(page, "recents");
    await expect(
      page.getByTestId("chat-session-list").locator("[data-history-id]").first(),
    ).toBeVisible();
    await shot(width === 1440 ? "session-recents" : "session-list");

    if (width === 1440) {
      // The read-only viewer carries the session cache details and analytics.
      await page.route("**/api/sessions/live/live-demo-claude/analytics", (route) =>
        route.fulfill({ json: analyticsFixture(now) }),
      );
      await page.goto("/chat?project=all&sessionView=live-demo-claude");
      const view = page.getByTestId("session-view");
      await expect(view).toBeVisible();
      await page.getByTestId("session-cache-indicator").click();
      const cache = page.getByTestId("session-cache");
      await expect(cache).toContainText("Session total");
      if (CAPTURE)
        await cache.screenshot({
          path: `${repoRoot()}/docs/public/screens/session-cache.png`,
          animations: "disabled",
        });
      await view.getByTestId("session-view-actions").click();
      await page.getByTestId("session-analytics").click();
      await expect(page.getByTestId("chat-context-map")).toBeVisible();
      await expect(page.getByTestId("chat-token-map")).toBeVisible();
      await expect(page.getByTestId("chat-context-chart")).toBeVisible();
      await expect(page.getByTestId("chat-turn-chart")).toBeVisible();
      await expect(page.getByTestId("chat-analytics-turns")).toContainText("2");
      await page.screenshot({
        path: CAPTURE
          ? `${repoRoot()}/docs/public/screens/chat-session-analytics-desktop.png`
          : testInfo.outputPath("chat-session-analytics-desktop.png"),
        animations: "disabled",
      });
      await page.getByTestId("chat-tool-table").scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      await page.screenshot({
        path: CAPTURE
          ? `${repoRoot()}/docs/public/screens/chat-session-analytics-tools-desktop.png`
          : testInfo.outputPath("chat-session-analytics-tools-desktop.png"),
        animations: "disabled",
      });
    }
  });
}
