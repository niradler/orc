import type { PreviewBrowserState } from "@orcai/core/desktop-preview";
import { expect, type Page, test } from "@playwright/test";
import { openChatSurface } from "./_chat-ui";
import { API_SECRET } from "./_helpers";
import { mockPreviewBridge } from "./_preview-demo";
import { HOME, mockSessionHome } from "./_session-home-demo";

const CHAT_PAGE = `/chat?project=all&chatThread=${HOME.chatA}`;
const SIDE_CHAT = `/?project=all&chat=open&chatThread=${HOME.chatA}`;

const browserPage: PreviewBrowserState = {
  session_id: HOME.chatA,
  url: "https://demo.example.com/orders",
  back: true,
  forward: false,
  loading: false,
  error: null,
  tab_id: "orders",
  tabs: [
    { tab_id: "orders", url: "https://demo.example.com/orders", title: "Orders", profile_id: null },
    { tab_id: "docs", url: "https://documentation.example.com/guide", profile_id: null },
  ],
};

for (const width of [1440, 1024]) {
  test(`@sanity compact populated browser controls at ${width}px`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mockSessionHome(page);
    await mockPreviewBridge(page, browserPage);
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { theme: "dark" },
    });
    await page.goto(`${CHAT_PAGE}&inspector=browser`);
    const browser = page.getByTestId("inspector-browser");
    const surface = page.getByTestId("desktop-preview-browser-surface");
    await expect(browser).toBeVisible();
    await expect(page.getByTestId("preview-browser-page-tab")).toHaveCount(2);
    await expect(page.getByTestId("preview-browser-page-tab").first()).toHaveText("Orders");
    await expect(page.getByTestId("preview-browser-page-tab").last()).toHaveText(
      "https://documentation.example.com/guide",
    );
    await expect(page.getByTestId("desktop-preview-pick")).toHaveCount(0);
    await expect(page.getByTestId("preview-file-tabs")).toHaveCount(0);
    await expect(page.getByTestId("preview-display-settings")).toHaveCount(0);
    const dimensions = await browser.evaluate((element) => {
      const content = element.querySelector('[data-testid="desktop-preview-browser-surface"]');
      return {
        chrome: (content?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top,
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      };
    });
    expect(dimensions.chrome).toBeLessThanOrEqual(80);
    expect(dimensions.scrollWidth).toBe(dimensions.width);
    await expect(page.getByTestId("preview-browser-address")).toHaveValue(browserPage.url);
    await expect(browser.getByRole("button", { name: "Forward", exact: true })).toBeDisabled();
    await surface.evaluate((element) => {
      const page = document.createElement("iframe");
      page.setAttribute("data-preview-native-surface", "");
      page.title = "Demo order dashboard";
      page.style.cssText = "width:100%;height:100%;border:0;background:#fafafa";
      page.srcdoc =
        '<!doctype html><html><body style="margin:0;padding:28px;font:14px system-ui;color:#25262a;background:#fafafa"><div style="font-size:12px;color:#62666e">ACME SHOP / OPERATIONS</div><h1 style="font-size:24px;font-weight:500">Orders</h1><p style="color:#62666e">Today, December 7</p><hr style="border:0;border-top:1px solid #dee0e4"><table style="width:100%;border-collapse:collapse;text-align:left;line-height:3"><thead><tr><th>Order</th><th>Status</th><th>Total</th></tr></thead><tbody><tr><td>#1042</td><td>Ready</td><td>$24.00</td></tr><tr><td>#1041</td><td>Shipped</td><td>$68.00</td></tr><tr><td>#1040</td><td>Shipped</td><td>$32.00</td></tr></tbody></table></body></html>';
      element.append(page);
    });
    await page.getByTestId("preview-browser-address").focus();
    await page.getByTestId("preview-browser-address").blur();
    await page.mouse.move(1, 1);
    await expect(page.getByTestId("action-help-content")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`browser-compact-${width}-dark.png`) });
    if (width === 1440) {
      const resize = page.getByTestId("session-inspector-resize");
      for (let step = 0; step < 22; step++) await resize.press("ArrowLeft");
      await expect
        .poll(() =>
          page.getByTestId("session-inspector").evaluate((element) => element.clientWidth),
        )
        .toBeGreaterThan(600);
      await page.getByTestId("preview-browser-address").focus();
      await page.getByTestId("preview-browser-address").blur();
      await page.screenshot({ path: info.outputPath("browser-wide-1440-dark.png") });
      const widths = await page
        .getByTestId("preview-browser-page-tab")
        .evaluateAll((tabs) =>
          tabs.map((tab) => tab.parentElement?.getBoundingClientRect().width ?? 0),
        );
      expect(widths[0]).toBeLessThan(140);
      expect(widths[0]).toBeLessThan(widths[1]);
    }
    await page.getByTestId("preview-browser-options").click();
    const options = page.getByTestId("preview-display-settings");
    await expect(options).toBeVisible();
    await expect(options.getByTestId("preview-browser-profile")).toBeVisible();
    await expect(options.getByLabel("Browser viewport")).toBeVisible();
    await expect(options.getByTestId("preview-record-start")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as Window & { __previewBounds?: unknown[] }).__previewBounds?.at(-1),
        ),
      )
      .toBe(null);
    await expect(surface.locator("iframe")).toHaveCSS("visibility", "hidden");
    await page.screenshot({ path: info.outputPath(`browser-options-${width}-dark.png`) });
    await options.getByLabel("Browser viewport").selectOption("390x844");
    await page.keyboard.press("Escape");
    await expect(options).toHaveCount(0);
    await expect(page.getByTestId("preview-browser-options")).toBeFocused();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as Window & { __previewBounds?: unknown[] }).__previewBounds?.at(-1),
        ),
      )
      .not.toBe(null);
    await browser.getByRole("button", { name: "Back", exact: true }).click();
    await browser.getByRole("button", { name: "Reload page", exact: true }).click();
    await page.getByTestId("preview-browser-address").fill("https://demo.example.com/reports");
    await page.getByTestId("preview-browser-address").press("Enter");
    await page.getByTestId("preview-browser-new-tab").click();
    await page.getByTestId("preview-browser-page-tab").last().click();
    await browser.getByRole("button", { name: "Open in system browser", exact: true }).click();
    const commands = await page.evaluate(
      () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands ?? [],
    );
    expect(commands).toEqual(
      expect.arrayContaining([
        ["navigate", expect.any(String), "back"],
        ["navigate", expect.any(String), "reload"],
        [
          "display",
          expect.any(String),
          { action: "resize", width: 390, height: 844, device_scale_factor: 1, mobile: true },
        ],
        ["open", expect.any(String), "https://demo.example.com/reports"],
        ["open", expect.any(String), browserPage.url, true],
        ["tab", expect.any(String), { action: "tab_select", tab_id: "docs" }],
        ["externalUrl", browserPage.url],
      ]),
    );
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await page.getByTestId("preview-browser-address").focus();
    await page.getByTestId("preview-browser-address").blur();
    await page.mouse.move(1, 1);
    await expect(page.getByTestId("action-help-content")).toHaveCount(0);
    await expect(surface.locator("iframe")).toHaveCSS("visibility", "visible");
    await page.screenshot({ path: info.outputPath(`browser-compact-${width}-light.png`) });
  });
}

async function openSessionSettings(page: Page) {
  if (!(await page.getByTestId("chat-config-button").isVisible()))
    await page.getByTestId("chat-options-button").click();
  await page.getByTestId("chat-config-button").click();
  await expect(page.getByTestId("chat-config-dialog")).toBeVisible();
  await page.getByTestId("chat-settings-tab-customize").click();
}

async function closeSessionSettings(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-config-dialog")).toHaveCount(0);
}

async function openInspector(page: Page) {
  await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
  await expect(page.getByTestId("session-inspector")).toBeVisible();
}

test("recording remains available without file-opening controls", async ({ page }, info) => {
  await mockSessionHome(page);
  await mockPreviewBridge(page, { ...browserPage, recording: true, recording_available: true });
  await page.goto(`${CHAT_PAGE}&inspector=browser`);
  const browser = page.getByTestId("inspector-browser");
  await expect(browser.getByRole("status").filter({ hasText: "Recording" })).toBeVisible();
  await page.getByTestId("preview-browser-options").click();
  await page.getByTestId("preview-record-stop").click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands ?? [],
      ),
    )
    .toContainEqual(["display", expect.any(String), { action: "recording_stop" }]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-browser-navigation")).toBeVisible();
  await expect(page.getByTestId("desktop-preview-pick")).toHaveCount(0);
  await expect(page.getByTestId("preview-file-tabs")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("browser-recording-status.png") });
});

test("browser data dialog imports non-cookie data and fills saved logins", async ({
  page,
}, info) => {
  await mockSessionHome(page);
  await mockPreviewBridge(page, browserPage);
  await page.goto(`${CHAT_PAGE}&inspector=browser`);
  const dialog = page.getByTestId("browser-data-dialog");
  await page.getByTestId("preview-browser-options").click();
  await page.getByTestId("preview-browser-import").click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("preview-display-settings")).toHaveCount(0);
  await dialog.getByTestId("browser-import-stores").click();
  await dialog.getByLabel("Source browser profile").selectOption({ label: "Chrome · Default" });
  await expect(dialog.getByTestId("browser-import-store-blocked")).toBeVisible();
  await expect(dialog.getByTestId("browser-import-data-bookmarks")).toBeChecked();
  await expect(dialog.getByTestId("browser-import-data-history")).toBeChecked();
  await expect(dialog.getByTestId("browser-import-data-passwords")).toBeChecked();
  await dialog.getByTestId("browser-import-data-transfer").click();
  await expect(
    dialog
      .getByTestId("browser-import-panel")
      .getByRole("status")
      .filter({ hasText: "Imported 1 bookmarks" }),
  ).toContainText("Imported 1 bookmarks, 1 history entries, 1 saved passwords; skipped 0.");
  await dialog.getByTestId("browser-data-tab-bookmarks").click();
  await expect(dialog.getByTestId("browser-data-bookmark-open")).toContainText("Docs");
  await dialog.getByTestId("browser-data-bookmark-open").click();
  await expect(dialog).toHaveCount(0);
  const commands = () =>
    page.evaluate(
      () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands ?? [],
    );
  await expect
    .poll(commands)
    .toContainEqual(["open", expect.any(String), "https://docs.example.com/"]);
  await page.getByTestId("preview-browser-options").click();
  await page.getByTestId("preview-browser-import").click();
  await dialog.getByTestId("browser-data-tab-logins").click();
  await expect(dialog.getByTestId("browser-data-logins")).toContainText("https://docs.example.com");
  await expect(dialog.getByTestId("browser-data-logins")).not.toContainText("plain-secret");
  await page.screenshot({ path: info.outputPath("browser-data-dialog.png") });
  await dialog.getByTestId("browser-data-fill").click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(commands)
    .toContainEqual(["fillLogin", HOME.chatA, "55555555-5555-4555-8555-555555555555"]);
});

test.describe("one chat panel at 1440px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the inspector adds the desktop Browser tab and replaces the preview panel", async ({
    page,
  }) => {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    await page.goto(CHAT_PAGE);
    await expect(page.getByTestId("chat-panel")).toBeVisible();
    // The header has one panel control: the preview Globe is gone.
    await expect(page.getByTestId("chat-preview-toggle")).toHaveCount(0);
    await openSessionSettings(page);
    await expect(page.getByTestId("chat-browser-agent-access")).toBeVisible();
    await closeSessionSettings(page);
    await openInspector(page);
    await expect(page.getByTestId("desktop-preview-panel")).toHaveCount(0);
    await expect(page.getByTestId("session-inspector-tab-overview")).toBeVisible();
    await expect(page.getByTestId("session-inspector-tab-diff")).toBeVisible();
    await expect(page.getByTestId("session-inspector-tab-files")).toBeVisible();
    await page.getByTestId("session-inspector-tab-browser").click();
    await expect(page).toHaveURL(/inspector=browser/);
    await expect(page.getByTestId("inspector-browser")).toBeVisible();
    await expect(page.getByTestId("desktop-preview-browser-surface")).toBeVisible();
    // The Browser tab is a tab of the same panel, not a second aside.
    await expect(page.getByTestId("session-inspector")).toHaveCount(1);
  });

  test("without the desktop bridge the same inspector has no Browser tab", async ({ page }) => {
    await mockSessionHome(page);
    await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}`);
    await openInspector(page);
    await expect(page.getByTestId("session-inspector-tab-overview")).toBeVisible();
    await expect(page.getByTestId("session-inspector-tab-browser")).toHaveCount(0);
  });

  test("a desktop open request opens the single inspector on its Browser tab", async ({ page }) => {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    await page.goto(CHAT_PAGE);
    await expect(page.getByTestId("chat-panel")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => !!(window as Window & { __previewOpen?: unknown }).__previewOpen),
      )
      .toBe(true);
    await page.evaluate(() => {
      (window as Window & { __previewOpen?: (request: unknown) => void }).__previewOpen?.({
        kind: "url",
        target: "https://example.com",
      });
    });
    await expect(page.getByTestId("session-inspector")).toBeVisible();
    await expect(page).toHaveURL(/inspector=browser/);
    await expect(page.getByTestId("inspector-browser")).toBeVisible();
    await expect(page.getByTestId("session-inspector")).toHaveCount(1);
  });
});

test.describe("phone inspector", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("keeps Overview, Changes and Files without the desktop Browser tab", async ({
    page,
  }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    await page.route("**/api/sessions/live/*/artifacts", (route) =>
      route.fulfill({ json: { chat_thread_id: null, scratchpads: [], tasks: [] } }),
    );
    await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}`);
    await openInspector(page);
    await expect(page.getByTestId("session-inspector-tab-overview")).toBeVisible();
    await expect(page.getByTestId("session-inspector-tab-browser")).toHaveCount(0);
    await expect
      .poll(() =>
        page
          .getByTestId("session-inspector")
          .evaluate((element) => element.getBoundingClientRect().x),
      )
      .toBe(0);
    await page.screenshot({ path: info.outputPath("inspector-compact-phone.png") });
  });
});

test.describe("side chat scope", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("side chat has no browser, files or panel entry points", async ({ page }) => {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    await page.goto(SIDE_CHAT);
    await expect(page.getByTestId("chat-panel")).toBeVisible();
    await expect(page.getByTestId("chat-preview-toggle")).toHaveCount(0);
    await expect(page.getByTestId("session-inspector-toggle")).toHaveCount(0);
    await expect(page.getByTestId("session-inspector")).toHaveCount(0);
    await openSessionSettings(page);
    await expect(page.getByTestId("chat-browser-agent-access")).toHaveCount(0);
  });

  test("opening the inspector on the chat page does not follow the side chat", async ({ page }) => {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    // Enter the chat page from a real page so Back has somewhere to return to.
    await page.goto("/activity?project=all");
    await page.goto(CHAT_PAGE);
    await openInspector(page);
    await page.getByTestId("session-inspector-tab-browser").click();
    await expect(page.getByTestId("desktop-preview-browser-surface")).toBeVisible();

    // Back returns to the page it came from; the header reopens the side chat there,
    // which has no inspector and no Browser entry point.
    for (let i = 0; i < 6 && new URL(page.url()).pathname === "/chat"; i++) await page.goBack();
    await expect(page).toHaveURL(/\/activity\?project=all$/);
    await openChatSurface(page);
    await expect(page.getByTestId("chat-panel")).toBeVisible();
    await expect(page.getByTestId("session-inspector")).toHaveCount(0);
    await expect(page.getByTestId("chat-preview-toggle")).toHaveCount(0);

    // The side chat is a different surface; the chat page opens the inspector again.
    await page.getByTestId("chat-fullscreen-button").click();
    await expect(page.getByTestId("session-inspector")).toHaveCount(0);
    await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
    await expect(page.getByTestId("session-inspector")).toBeVisible();
    await page.getByTestId("session-inspector-tab-browser").click();
    await expect(page.getByTestId("desktop-preview-browser-surface")).toBeVisible();
  });
});

test.describe("narrow desktop inspector", () => {
  test.use({ viewport: { width: 1024, height: 800 } });

  test("keeps the Browser surface placed inside the sheet", async ({ page }) => {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    await page.goto(`/chat?project=all&sessionTerminal=${HOME.terminal}`);
    await openInspector(page);
    await page.getByTestId("session-inspector-tab-browser").click();
    await expect(page.getByTestId("inspector-browser")).toBeVisible();
    await expect(page.getByTestId("desktop-preview-browser-surface")).toBeVisible();
    // The inspector's own Sheet must not be treated as an overlay hiding the
    // native browser view; the bridge still needs real bounds.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const log = (window as Window & { __previewBounds?: unknown[] }).__previewBounds ?? [];
          return log.some((entry) => !!entry && typeof entry === "object");
        }),
      )
      .toBe(true);
  });
});
