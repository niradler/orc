import { expect, test } from "@playwright/test";
import { settingsSection } from "./_chat-ui";
import { API_SECRET } from "./_helpers";

const now = new Date().toISOString();
const emptyNumbers = {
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
};
const bucketSamples = [
  { input: 3_000, output: 1_000, cache: 8_000, requests: 4, sessions: 1 },
  { input: 4_000, output: 2_000, cache: 10_000, requests: 6, sessions: 2 },
  { input: 6_000, output: 3_000, cache: 15_000, requests: 8, sessions: 3 },
  { input: 5_000, output: 3_000, cache: 17_000, requests: 8, sessions: 3 },
  { input: 7_000, output: 4_000, cache: 20_000, requests: 10, sessions: 4 },
  { input: 5_000, output: 2_000, cache: 10_000, requests: 6, sessions: 2 },
];
const bucketAt = (granularity: string, index: number) => {
  const step = granularity === "hour" ? 3_600_000 : 86_400_000;
  const at = new Date(Date.now() - (bucketSamples.length - 1 - index) * step);
  return granularity === "hour"
    ? `${at.toISOString().slice(0, 13)}:00Z`
    : at.toISOString().slice(0, 10);
};
const bucketsFor = (granularity: string) =>
  bucketSamples.map((sample, index) => ({
    ...emptyNumbers,
    bucket: bucketAt(granularity, index),
    input_tokens: sample.input,
    output_tokens: sample.output,
    cache_read_tokens: sample.cache,
    requests: sample.requests,
    sessions: sample.sessions,
    total_tokens: sample.input + sample.output + sample.cache,
  }));
const report = {
  cost: {
    total_usd: 1.25,
    within_plan_usd: 0.75,
    extra_usage_usd: 0.25,
    unclassified_usd: 0.25,
    unpriced_requests: 2,
  },
  claude_limit: {
    state: "extra_usage",
    observed_at: Date.now(),
    resets_at: Math.floor(Date.now() / 1000) + 1200,
  },
  days: 30,
  since: now,
  granularity: "day",
  filters: { agent: null, model: null },
  totals: {
    ...emptyNumbers,
    input_tokens: 30_000,
    output_tokens: 15_000,
    cache_read_tokens: 80_000,
    requests: 42,
    sessions: 7,
    total_tokens: 125_000,
  },
  agents: [
    {
      ...emptyNumbers,
      agent: "codex",
      input_tokens: 30_000,
      output_tokens: 15_000,
      cache_read_tokens: 80_000,
      requests: 42,
      sessions: 7,
      total_tokens: 125_000,
    },
  ],
  models: [
    {
      ...emptyNumbers,
      agent: "codex",
      model: "gpt-6",
      input_tokens: 30_000,
      output_tokens: 10_000,
      cache_read_tokens: 60_000,
      requests: 30,
      sessions: 5,
      total_tokens: 100_000,
    },
    {
      ...emptyNumbers,
      agent: "codex",
      model: null,
      output_tokens: 5_000,
      cache_read_tokens: 20_000,
      requests: 12,
      sessions: 2,
      estimated_requests: 12,
      total_tokens: 25_000,
    },
  ],
  buckets: [],
  coverage: {
    indexed_sessions: 7,
    unindexed_sessions: 2,
    unindexed_tokens: 900,
    unknown_sessions: 1,
    unsupported_sessions: 1,
    estimated_sessions: 1,
  },
};
const quotas = {
  accounts: [
    {
      provider: "codex",
      status: "available",
      message: null,
      checked_at: now,
      windows: [
        { label: "5-hour window", used_percent: 35, resets_at: "2026-11-07T12:00:00.000Z" },
        { label: "7-day window", used_percent: 100, resets_at: null },
      ],
    },
    {
      provider: "claude",
      status: "available",
      message: null,
      checked_at: now,
      windows: [
        {
          label: "5-hour window",
          used_percent: 20,
          resets_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { label: "7-day window", used_percent: 45, resets_at: null },
        { label: "Opus · 7 days", used_percent: 80, resets_at: null },
        {
          label: "Monthly extra usage",
          used_percent: 50.14,
          resets_at: null,
          credits: { used: 125.35, limit: 250, currency: "USD", decimal_places: 2 },
        },
      ],
    },
    {
      provider: "alibaba",
      status: "available",
      message: null,
      checked_at: now,
      windows: [
        {
          label: "5-hour token plan",
          used_percent: 0,
          resets_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { label: "1-week token plan", used_percent: 72.4, resets_at: null },
        { label: "Monthly token plan", used_percent: 40, resets_at: null },
      ],
    },
  ],
};

for (const width of [1440, 390])
  for (const theme of ["dark", "light"]) {
    test(`usage report and quotas at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript(
        ({ secret, theme }) => {
          localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
          localStorage.setItem("orc_theme", theme);
        },
        { secret: API_SECRET, theme },
      );
      await page.route("**/api/usage/report?*", async (route) => {
        const url = new URL(route.request().url());
        const granularity = url.searchParams.get("granularity") ?? "day";
        const modelParam = url.searchParams.get("model");
        const modelRow = modelParam
          ? report.models.find((row) => (row.model ?? "__unknown__") === modelParam)
          : undefined;
        const totals = modelRow
          ? Object.fromEntries(
              Object.entries(modelRow).filter(([key]) => key !== "agent" && key !== "model"),
            )
          : report.totals;
        await route.fulfill({
          json: {
            ...report,
            totals,
            days: Number(url.searchParams.get("days") ?? 30),
            granularity,
            filters: {
              agent: url.searchParams.get("agent"),
              model: url.searchParams.get("model"),
            },
            buckets: bucketsFor(granularity),
          },
        });
      });
      await page.route("**/api/usage/quotas*", (route) => route.fulfill({ json: quotas }));
      await page.goto("/settings");
      await settingsSection(page, "usage");
      const section = page.getByTestId("settings-usage");
      await expect(section).toBeVisible();
      await expect(page.getByTestId("usage-total-tokens")).toHaveText("125k");
      await expect(page.getByTestId("usage-total-requests")).toHaveText("42");
      await expect(page.getByTestId("usage-total-sessions")).toHaveText("7");
      await expect(page.getByTestId("usage-cost")).toContainText("Extra usage $0.25");
      await expect(page.getByTestId("usage-limit")).toContainText("Extra usage active");
      await expect(section).toContainText("Cache read");
      await expect(page.getByTestId("usage-chart")).toBeVisible();
      for (const provider of ["codex", "claude", "alibaba"]) {
        await expect(page.getByTestId(`usage-quota-${provider}`)).toBeVisible();
        await expect(
          page.getByTestId(`usage-quota-${provider}`).getByTestId("usage-primary-quotas"),
        ).toBeVisible();
        for (const meter of await page
          .getByTestId(`usage-quota-${provider}`)
          .getByTestId("usage-primary-quotas")
          .getByRole("progressbar")
          .all()) {
          await expect(meter).toBeInViewport();
        }
      }
      await expect(page.getByTestId("usage-quota-alibaba").getByRole("progressbar")).toHaveCount(3);
      await expect(page.getByTestId("usage-quota-codex")).toContainText("65% left");
      await expect(page.getByTestId("usage-quota-alibaba")).toContainText("Resets in");
      await page.mouse.move(0, 0);
      const help = page.getByTestId("usage-help");
      await help.scrollIntoViewIfNeeded();
      await page.getByTestId("usage-refresh").focus();
      await page.keyboard.press("Shift+Tab");
      await expect(help).toBeFocused();
      await expect(page.getByTestId("usage-help-content").first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("usage-help-content")).toHaveCount(0);
      await page.getByTestId("usage-quotas-help").click();
      await expect(page.getByTestId("usage-quotas-help-content").first()).toBeVisible();
      await expect(page.getByTestId("usage-quota-codex")).toBeVisible();
      if (width === 390) {
        const bounds = await page.getByTestId("usage-quotas-help").boundingBox();
        expect(bounds?.width).toBeGreaterThanOrEqual(44);
        expect(bounds?.height).toBeGreaterThanOrEqual(44);
      }
      await page.keyboard.press("Escape");

      await page.getByTestId("usage-quotas-help").blur();
      await page.getByTestId("usage-refresh").scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`usage-${width}-${theme}.png`) });
      await page
        .getByTestId("usage-total-tokens")
        .evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: testInfo.outputPath(`cost-${width}-${theme}.png`) });
      const costHelp = page.getByTestId("usage-cost-help");
      if (width === 390) await costHelp.click();
      else await costHelp.hover();
      await expect(page.getByTestId("usage-cost-help-content")).toBeVisible();
      await page.keyboard.press("Escape");
      await costHelp.blur();
      const modelRow = section.getByTestId("usage-model-row").first();
      await expect(modelRow).toContainText("gpt-6");
      await modelRow.click();
      await expect(modelRow).toHaveAttribute("aria-expanded", "true");
      await expect(section.getByTestId("usage-models")).toContainText("gpt-6");
      await expect(section.getByTestId("usage-models")).toContainText("Tokens / request");
      await expect(section.getByTestId("usage-models")).toContainText("66.7%");
      await expect(page.getByTestId("usage-quota-codex")).toBeVisible();
      await expect(page.getByTestId("usage-quotas-status")).toContainText("3/3 available");
      const quota = page.getByTestId("usage-quota-codex");
      await expect(quota).toBeVisible();
      await expect(quota.getByRole("progressbar").first()).toHaveAttribute("aria-valuenow", "35");
      const claude = page.getByTestId("usage-quota-claude");
      await expect(claude.getByTestId("usage-primary-quotas").getByRole("progressbar")).toHaveCount(
        2,
      );
      const opus = claude.getByRole("progressbar", { name: "Claude Opus · 7 days used" });
      await expect(opus).not.toBeVisible();
      const credits = claude.getByTestId("usage-credits");
      await expect(credits).toBeVisible();
      await expect(credits).toContainText("$125.35 of $250.00");
      await expect(credits.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50.14");
      await claude.screenshot({ path: testInfo.outputPath(`credits-${width}-${theme}.png`) });
      await claude.getByTestId("usage-quota-details").locator("summary").click();
      await expect(opus).toBeVisible();
      await expect(claude.getByTestId("usage-quota-details")).not.toContainText("Usage credits");
      await expect(quota).toContainText("65% left");
      await expect(quota).toContainText("Limit reached");
      const alibaba = page.getByTestId("usage-quota-alibaba");
      await expect(alibaba).toContainText("100% left");
      await expect(alibaba.getByRole("progressbar")).toHaveCount(3);
      expect(await section.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true);
      for (const provider of ["codex", "claude", "alibaba"]) {
        await page
          .getByTestId(`usage-quota-${provider}`)
          .screenshot({ path: testInfo.outputPath(`${provider}-${width}-${theme}.png`) });
      }
      await section
        .getByTestId("usage-models")
        .screenshot({ path: testInfo.outputPath(`models-${width}-${theme}.png`) });
      const refreshRequest = page.waitForRequest((request) =>
        request.url().includes("/api/usage/quotas?refresh=true"),
      );
      await page.getByTestId("usage-refresh").click();
      await refreshRequest;
      const periodRequest = page.waitForRequest(
        (request) =>
          request.url().includes("/api/usage/report") &&
          new URL(request.url()).searchParams.get("days") === "7",
      );
      await page.getByTestId("usage-period").selectOption("7");
      await periodRequest;
      const hourRequest = page.waitForRequest(
        (request) =>
          request.url().includes("/api/usage/report") &&
          new URL(request.url()).searchParams.get("granularity") === "hour",
      );
      await page.getByTestId("usage-granularity-hour").click();
      await hourRequest;
      const agentRequest = page.waitForRequest(
        (request) =>
          request.url().includes("/api/usage/report") &&
          new URL(request.url()).searchParams.get("agent") === "codex",
      );
      await page.getByTestId("usage-agent").selectOption("codex");
      await agentRequest;
      await expect(section).toContainText("Filtered to Codex");
      await expect(page.getByTestId("usage-models")).toBeVisible();
      await expect(page.getByTestId("usage-models")).toContainText("gpt-6");
      // Selecting a model narrows the stat cards but the distribution keeps every
      // model, so shares must stay relative to the full distribution (80/20), not
      // clamp against the filtered total.
      const modelRequest = page.waitForRequest(
        (request) =>
          request.url().includes("/api/usage/report") &&
          new URL(request.url()).searchParams.get("model") === "gpt-6",
      );
      await page.getByTestId("usage-model").selectOption("gpt-6");
      await modelRequest;
      await expect(page.getByTestId("usage-total-tokens")).toHaveText("100k");
      const modelRows = section.getByTestId("usage-model-row");
      await expect(modelRows.nth(0)).toContainText("80.0%");
      await expect(modelRows.nth(1)).toContainText("20.0%");
      await expect(section).not.toContainText("not indexed yet");
      await expect(section).not.toContainText("Gemini messages");
      expect(await section.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.reload();
      await expect(section).toBeVisible();
    });
  }

test("usage fetches on entry, refresh and filter changes only", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  let reports = 0;
  let quotaReads = 0;
  await page.route("**/api/usage/report?*", (route) => {
    reports++;
    return route.fulfill({ json: report });
  });
  await page.route("**/api/usage/quotas*", (route) => {
    quotaReads++;
    expect(new URL(route.request().url()).searchParams.get("refresh")).toBe("true");
    return route.fulfill({ json: quotas });
  });
  await page.route("**/api/events", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: 'event: ready\ndata: {}\n\nevent: change\ndata: {"resources":["usage"]}\n\n',
    }),
  );
  await page.goto("/settings");
  expect([reports, quotaReads]).toEqual([0, 0]);
  await settingsSection(page, "usage");
  const refresh = page.getByTestId("usage-refresh");
  await expect(refresh).toHaveText("Refresh");
  expect([reports, quotaReads]).toEqual([1, 1]);

  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(65_000);
  expect([reports, quotaReads]).toEqual([1, 1]);

  await refresh.click();
  await expect(refresh).toHaveText("Refresh");
  expect([reports, quotaReads]).toEqual([2, 2]);
  await page.getByTestId("usage-period").selectOption("7");
  await expect.poll(() => reports).toBe(3);
  expect(quotaReads).toBe(2);
  await settingsSection(page, "general");
  await settingsSection(page, "usage");
  await expect.poll(() => [reports, quotaReads]).toEqual([4, 3]);
});

test("usage handles errors, retry and empty reports", async ({ page }) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  let failed = true;
  await page.route("**/api/usage/report?*", (route) =>
    route.fulfill(
      failed
        ? { status: 503, json: { error: "Unavailable" } }
        : {
            json: {
              ...report,
              totals: emptyNumbers,
              agents: [],
              models: [],
              buckets: [],
              coverage: { ...report.coverage, indexed_sessions: 0 },
            },
          },
    ),
  );
  await page.route("**/api/usage/quotas*", (route) => route.fulfill({ json: quotas }));
  await page.goto("/settings");
  await settingsSection(page, "usage");
  await expect(page.getByTestId("settings-usage").getByRole("alert")).toContainText(
    "Usage could not be loaded",
    { timeout: 20000 },
  );
  failed = false;
  await page.getByTestId("usage-refresh").click();
  await expect(page.getByTestId("settings-usage")).toContainText(
    "No usage recorded for these filters.",
  );
});

test("usage shows one quota card per configured provider", async ({ page }) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  const checkedAt = new Date().toISOString();
  await page.route("**/api/usage/report?*", (route) => route.fulfill({ json: report }));
  await page.route("**/api/usage/quotas*", (route) =>
    route.fulfill({
      json: {
        accounts: [
          {
            provider: "claude",
            provider_id: "claude-work",
            name: "Claude Work",
            status: "available",
            message: null,
            checked_at: checkedAt,
            windows: [{ label: "5-hour window", used_percent: 42, resets_at: null }],
          },
          {
            provider: "claude",
            provider_id: "claude-personal",
            name: "Claude Personal",
            status: "signed_out",
            message: "No readable local account login.",
            checked_at: checkedAt,
            windows: [],
          },
        ],
      },
    }),
  );
  await page.goto("/settings");
  await settingsSection(page, "usage");
  const work = page.getByTestId("usage-quota-claude-work");
  await expect(work).toContainText("Claude · Claude Work");
  await expect(work).toContainText("42% used");
  const personal = page.getByTestId("usage-quota-claude-personal");
  await expect(personal).toContainText("Claude · Claude Personal");
  await expect(personal).toContainText("Sign in required");
  await expect(personal).toContainText("No readable local account login.");
  await expect(personal.getByRole("progressbar")).toHaveCount(0);
});

test("quota overview keeps last readings on refresh errors and handles no accounts", async ({
  page,
}) => {
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  let phase = "ready";
  await page.route("**/api/usage/report?*", (route) => route.fulfill({ json: report }));
  await page.route("**/api/usage/quotas*", (route) =>
    route.fulfill(
      phase === "error"
        ? { status: 503, json: { error: "Unavailable" } }
        : { json: phase === "empty" ? { accounts: [] } : quotas },
    ),
  );
  await page.goto("/settings");
  await settingsSection(page, "usage");
  const overview = page.getByTestId("usage-quotas");
  const codex = page.getByTestId("usage-quota-codex");
  await expect(codex).toContainText("65% left");
  phase = "error";
  await page.getByTestId("usage-refresh").click();
  await expect(overview.getByRole("alert")).toContainText("Showing the last readings", {
    timeout: 20000,
  });
  await expect(codex).toContainText("Last reading");
  await expect(codex.getByRole("progressbar").first()).toHaveAttribute("aria-valuenow", "35");
  phase = "empty";
  await page.getByTestId("usage-refresh").click();
  await expect(overview).toContainText("No supported local account logins were found.");
  await expect(overview.getByRole("progressbar")).toHaveCount(0);
});
