import { expect, test } from "@playwright/test";
import { API_SECRET } from "./_helpers";
import { HOME, mockSessionHome } from "./_session-home-demo";

const url = "https://github.com/demo/shop/issues/48";
const title = "Validate delivery addresses before checkout";
const prompt = `Work on ${url} and validate the checkout flow.`;
const project = {
  id: "demo-shop",
  name: "Demo Shop",
  status: "active",
  scope: "/home/demo/acme-shop",
  tags: [],
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
};

for (const [width, theme] of [
  [1440, "dark"],
  [1440, "light"],
  [390, "dark"],
] as const) {
  test(`${width === 390 ? "@sanity " : ""}open and edit a queued issue session at ${width}px (${theme})`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const settings = await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { theme },
    });
    expect(settings.ok()).toBe(true);
    const { chats } = await mockSessionHome(page);
    const chat = chats[0];
    chat.title = title;
    chat.projectId = project.id;
    chat.messages = [];
    await page.route(/\/api\/projects(?:\?|$)/, (route) =>
      route.fulfill({ json: { projects: [project], total: 1, next_offset: null } }),
    );
    let started = false;
    await page.route("**/api/github/items?*", (route) =>
      route.fulfill({
        json: {
          auth: "gh",
          login: "demo",
          errors: [],
          truncated: false,
          items: [
            {
              kind: "issue",
              number: 48,
              title,
              url,
              repo: "demo/shop",
              state: "open",
              branch: null,
              assignees: [],
              task_ids: [],
            },
            {
              kind: "pr",
              number: 51,
              title: "Keep billing totals consistent across currencies",
              url: "https://github.com/demo/shop/pull/51",
              repo: "demo/shop",
              state: "draft",
              branch: "billing-totals",
              assignees: [],
              task_ids: [],
            },
            {
              kind: "pr",
              number: 56,
              title: "Retry checkout when payment confirmation is delayed",
              url: "https://github.com/demo/shop/pull/56",
              repo: "demo/shop",
              state: "open",
              branch: "payment-confirmation",
              assignees: [],
              task_ids: [],
              ci: {
                state: "pending",
                total: 3,
                url: "https://github.com/demo/shop/pull/56/checks",
              },
            },
            {
              kind: "issue",
              number: 22,
              title: "Add keyboard navigation to the order history drawer",
              url: "https://github.com/demo/account/issues/22",
              repo: "demo/account",
              state: "open",
              branch: null,
              assignees: [],
              task_ids: [],
            },
          ],
        },
      }),
    );
    await page.route("**/api/chat/github-issue/sessions?*", (route) =>
      route.fulfill({
        json: {
          sessions: started
            ? [{ id: chat.id, title, kind: "chat", status: "draft", projectId: project.id }]
            : [],
        },
      }),
    );
    await page.route("**/api/chat/github-issue/start", (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ url, delaySeconds: 10 });
      if (!started) chat.issueStart = { prompt, sendAt: Date.now() + 10_000 };
      started = true;
      return route.fulfill({ json: chat });
    });
    await page.route(`**/api/chat/threads/${HOME.chatA}/issue-start`, (route) => {
      expect(route.request().postDataJSON()).toEqual({ action: "edit" });
      chat.issueStart = { prompt, sendAt: null };
      return route.fulfill({ json: chat });
    });
    const directory = process.env.ORC_SCREENSHOT_DIR;
    const capture = (state: string) =>
      directory && page.screenshot({ path: `${directory}/issue-${width}-${theme}-${state}.png` });

    await page.goto("/tasks");
    await expect(page.getByTestId("tasks-tab")).toHaveAttribute("aria-current", "page");
    await page.getByTestId("github-board-toggle").click();
    await expect(page.getByTestId("view-title")).toHaveText("GitHub");
    await expect(page.getByTestId("github-board-toggle")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("github-item")).toHaveCount(4);
    await expect(page.getByTestId("github-item").filter({ hasText: "#56" })).toContainText(
      "Checks running",
    );
    await capture("tab");
    const issue = page.getByTestId("github-item").filter({ hasText: title });
    const start = issue.getByTestId("github-start-issue");
    if (width === 390) {
      expect((await start.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect(
        (await start.getByTestId("github-start-label").boundingBox())?.height,
      ).toBeLessThanOrEqual(28);
      expect(
        (await issue.getByTestId("github-show-sessions").boundingBox())?.width,
      ).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await issue.getByTestId("github-task-actions").click();
      await expect(page.getByTestId("github-show-link-task")).toBeVisible();
      await capture("actions");
      await page.keyboard.press("Escape");
    }
    await start.click();
    await expect(page).toHaveURL(new RegExp(`chatThread=${chat.id}`));
    await expect(page.getByTestId("issue-start-countdown")).toContainText(/Sending in \d+s/);
    await expect(page.getByTestId("chat-input")).toHaveValue(prompt);
    await capture("countdown");
    await page.getByTestId("issue-start-edit").click();
    await expect(page.getByTestId("chat-input")).toHaveValue(prompt);
    await expect(page.getByTestId("chat-input")).toBeFocused();
    await expect(page.getByTestId("issue-start-countdown")).toHaveCount(0);
    await page.goto("/tasks?tab=github");
    await issue.getByTestId("github-show-sessions").click();
    await expect(page.getByTestId("github-linked-session")).toContainText(title);
    await capture("sessions");
    await page.getByTestId("github-linked-session").click();
    await expect(page.getByTestId("chat-input")).toHaveValue(prompt);
  });
}
