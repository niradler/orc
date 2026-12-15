import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PortForward } from "@orcai/core/port-proxy";
import { expect, type Page, request as playwrightRequest, test } from "@playwright/test";
import { API_SECRET, toggleThemeInPlace } from "./_helpers";

let child: ChildProcess;
let home: string;
let fixture: { origin: string; sessionId: string; rootPort: number; pathPort: number };
const headers = { Authorization: `Bearer ${API_SECRET}` };
const captures = process.env.ORC_SCREENSHOT_DIR;

test.use({ ignoreHTTPSErrors: true });
test.beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "orc-port-proxy-"));
  child = spawn("bun", [resolve("tests/fixtures/port-proxy-server.ts")], {
    windowsHide: true,
    env: {
      ...process.env,
      ORC_HOME: home,
      ORC_DB_PATH: ":memory:",
      ORC_API_SECRET: API_SECRET,
      ORC_ACTIVE_PROJECT: "",
      ORC_API_BASE: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  fixture = await new Promise((done, reject) => {
    let output = "";
    let errors = "";
    const timeout = setTimeout(
      () => reject(new Error(`Proxy fixture did not start: ${errors}`)),
      45_000,
    );
    child.stderr?.on("data", (data) => {
      errors = (errors + String(data)).slice(-8000);
    });
    child.stdout?.on("data", (data) => {
      output += String(data);
      const match = /PORT_PROXY_READY (.+)\r?\n/.exec(output);
      if (match?.[1]) {
        clearTimeout(timeout);
        done(JSON.parse(match[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Proxy fixture exited ${code}: ${errors}`));
    });
    child.once("error", reject);
  });
});
test.afterAll(async () => {
  try {
    if (child && child.exitCode === null) {
      const exited = new Promise<void>((done) => child.once("exit", () => done()));
      let forced = false;
      const timeout = setTimeout(() => {
        forced = true;
        child.kill("SIGKILL");
      }, 10_000);
      const cleanup = await playwrightRequest.newContext({ ignoreHTTPSErrors: true });
      try {
        if (fixture)
          await cleanup.post(`${fixture.origin}/_fixture/shutdown`, { headers, timeout: 5000 });
        else child.kill("SIGTERM");
      } finally {
        await cleanup.dispose();
        try {
          await exited;
        } finally {
          clearTimeout(timeout);
        }
      }
      if (forced) throw new Error("Proxy fixture did not shut down gracefully");
    }
  } finally {
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

async function inspector(page: Page): Promise<void> {
  await page.request.post(`${fixture.origin}/api/auth/session`, { data: { secret: API_SECRET } });
  await page.goto(`${fixture.origin}/settings?settingsSection=port-proxy`);
  await expect(page.getByTestId("proxy-enabled")).toBeVisible();
  await page.getByTestId("proxy-enabled").uncheck();
  await page.getByTestId("proxy-enabled").check();
  await page.getByTestId("proxy-dashboard_origin").fill(fixture.origin);
  const ports = page.getByTestId("proxy-allowed_ports");
  const chips = page.getByTestId("port-proxy-settings").getByTestId("tag-input-tag");
  const expected = [String(fixture.rootPort), String(fixture.pathPort)];
  for (const port of expected) {
    await ports.fill(port);
    await ports.press("Space");
    await expect(ports).toHaveValue("");
  }
  await expect(chips).toHaveText(expected);
  await ports.press("Backspace");
  await expect(chips).toHaveText(expected.slice(0, 1));
  await ports.fill(expected.join(", "));
  await page.getByTestId("proxy-max_ttl_minutes").fill("60");
  await page.getByTestId("proxy-hostname-options").locator("summary").click();
  await page
    .getByTestId("proxy-hostname_template")
    .fill(`https://p-{id}.localhost:${new URL(fixture.origin).port}`);
  await page.getByTestId("proxy-save").click();
  await expect(page.getByTestId("proxy-saved")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("proxy-enabled")).toBeChecked();
  await expect(chips).toHaveText(expected);
  await page.goto(`${fixture.origin}/chat?chatThread=${fixture.sessionId}&inspector=overview`);
  await page.getByTestId("inventory-ports").click();
  await expect(page.getByTestId("inspector-ports-add")).toBeEnabled();
}

async function forward(page: Page, mode: "hostname" | "path", ttl = 5): Promise<PortForward> {
  await page.getByTestId("inspector-ports-add").click();
  await page
    .getByTestId("inspector-ports-port")
    .fill(String(mode === "hostname" ? fixture.rootPort : fixture.pathPort));
  await page.getByTestId("inspector-ports-mode").selectOption(mode);
  await page.getByTestId("inspector-ports-ttl").fill(String(ttl));
  const response = page.waitForResponse(
    (result) => result.url().endsWith("/port-forwards") && result.request().method() === "POST",
  );
  await page.getByTestId("inspector-ports-forward").click();
  const created = await response;
  expect(created.status()).toBe(201);
  const result = await created.json();
  await expect(
    page.locator(`[data-testid="inspector-port-row"][data-forward-id="${result.id}"]`),
  ).toBeVisible();
  return result;
}

test("@sanity proxy Settings: desktop and phone save, reload, retain drafts and revoke previews", async ({
  page,
  browser,
}) => {
  await inspector(page);
  for (const device of ["desktop", "phone"] as const) {
    const phone =
      device === "phone"
        ? await browser.newContext({
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
            ignoreHTTPSErrors: true,
          })
        : null;
    const settingsPage = phone ? await phone.newPage() : page;
    try {
      await settingsPage.request.post(`${fixture.origin}/api/auth/session`, {
        data: { secret: API_SECRET },
      });
      await settingsPage.goto(`${fixture.origin}/settings?settingsSection=port-proxy`);
      await expect(settingsPage.getByTestId("proxy-enabled")).toBeChecked();
      const chips = settingsPage.getByTestId("port-proxy-settings").getByTestId("tag-input-tag");
      await expect(chips).toHaveCount(2);
      await chips.last().locator("button").click();
      await expect(chips).toHaveCount(1);
      await settingsPage.getByTestId("proxy-allowed_ports").fill(`${fixture.pathPort} `);
      await expect(chips).toHaveCount(2);
      const lifetime = phone ? "120" : "90";
      await settingsPage.getByTestId("proxy-max_ttl_minutes").fill(lifetime);
      if (phone) {
        await settingsPage.getByTestId("settings-back").click();
        await settingsPage.getByTestId("settings-list-port-proxy").click();
      } else {
        await settingsPage.getByTestId("settings-section-general").click();
        await settingsPage.getByTestId("settings-section-port-proxy").click();
      }
      await expect(settingsPage.getByTestId("proxy-max_ttl_minutes")).toHaveValue(lifetime);
      await settingsPage.getByTestId("proxy-save").click();
      await expect(settingsPage.getByTestId("proxy-saved")).toBeVisible();
      await settingsPage.reload();
      await expect(settingsPage.getByTestId("proxy-max_ttl_minutes")).toHaveValue(lifetime);
      const help = settingsPage.getByTestId("port-proxy-settings-help");
      if (phone) await help.tap();
      else await help.focus();
      await expect(settingsPage.getByTestId("port-proxy-settings-help-content")).toBeVisible();
      await settingsPage.keyboard.press("Escape");
      await help.blur();
      expect(
        await settingsPage.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true);
      if (captures) {
        await mkdir(captures, { recursive: true });
        await settingsPage.mouse.move(0, 0);
        await settingsPage.screenshot({
          path: join(captures, `proxy-settings-${device}-dark.png`),
          animations: "disabled",
          fullPage: true,
        });
        if (!phone) {
          await toggleThemeInPlace(settingsPage);
          await settingsPage.screenshot({
            path: join(captures, "proxy-settings-desktop-light.png"),
            animations: "disabled",
            fullPage: true,
          });
          await toggleThemeInPlace(settingsPage);
        }
      }
      const created = await settingsPage.request.post(
        `${fixture.origin}/api/sessions/${fixture.sessionId}/port-forwards`,
        { headers, data: { port: fixture.rootPort, mode: "path", ttl_minutes: 1 } },
      );
      expect(created.status()).toBe(201);
      const forward = await created.json<PortForward>();
      await settingsPage.getByTestId("proxy-enabled").uncheck();
      await expect(settingsPage.getByTestId("proxy-save-warning")).toBeVisible();
      await settingsPage.getByTestId("proxy-save").click();
      await expect(settingsPage.getByTestId("proxy-saved")).toBeVisible();
      expect((await settingsPage.request.get(forward.launch_url)).status()).toBe(404);
      await settingsPage.reload();
      await expect(settingsPage.getByTestId("proxy-enabled")).not.toBeChecked();
      await settingsPage.getByTestId("proxy-enabled").check();
      await settingsPage.getByTestId("proxy-save").click();
      await expect(settingsPage.getByTestId("proxy-saved")).toBeVisible();
    } finally {
      await phone?.close();
    }
  }
});

for (const mode of ["hostname", "path"] as const) {
  test(`@sanity real React/Vite ${mode} preview: inspector, routes, assets, WSS hot reload and Stop`, async ({
    page,
    context,
    browser,
  }) => {
    await inspector(page);
    await expect(page.getByTestId("inventory-ports")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("inspector-ports-add")).toBeVisible();
    const created = await forward(page, mode);
    if (mode === "path") {
      const response = await page.request.post(`${fixture.origin}/_fixture/path`, {
        headers,
        data: { id: created.id },
      });
      expect(response.ok()).toBe(true);
    }
    const row = page.locator(`[data-testid="inspector-port-row"][data-forward-id="${created.id}"]`);
    const help = page.getByTestId("inspector-ports-help");
    await help.focus();
    await expect(page.getByTestId("inspector-ports-help-content")).toBeVisible();
    await page.keyboard.press("Escape");
    await help.blur();
    const forbidden: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if ([fixture.rootPort, fixture.pathPort].includes(Number(url.port))) {
        forbidden.push(url.href);
        return route.abort();
      }
      return route.continue();
    });
    await context.routeWebSocket(/.*/, (socket) => {
      const url = new URL(socket.url());
      if ([fixture.rootPort, fixture.pathPort].includes(Number(url.port))) {
        forbidden.push(url.href);
        socket.close();
      } else socket.connectToServer();
    });
    const previewPromise = page.waitForEvent("popup");
    await row.getByTestId("inspector-port-open").click();
    const preview = await previewPromise;
    const websockets: string[] = [];
    preview.on("websocket", (socket) => websockets.push(socket.url()));
    await expect(preview.getByTestId("proof-heading")).toHaveText("Hello through ORC");
    expect(new URL(preview.url()).origin).toBe(new URL(created.preview_url).origin);
    await expect(preview.getByTestId("proof-lazy")).toHaveText("Lazy module loaded");
    await expect
      .poll(() =>
        preview
          .getByTestId("proof-image")
          .evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBe(64);
    await expect.poll(() => preview.evaluate(() => document.fonts.check("18px Proof"))).toBe(true);
    const prefix = mode === "path" ? `/proxy/${created.id}/` : "/";
    const upstreamHeaders = await preview.evaluate(
      async (path) => fetch(`${path}__headers`).then((response) => response.json()),
      prefix,
    );
    expect(upstreamHeaders.authorization).toBe("");
    expect(upstreamHeaders.cookie).not.toContain("orc_");
    await preview.getByTestId("proof-nested").click();
    await expect(preview).toHaveURL(`${created.preview_url}hello/world?x=1`);
    // React can render before the reloaded page subscribes to Vite updates.
    await Promise.all([
      preview.waitForEvent("console", (message) => message.text() === "[vite] connected."),
      preview.reload(),
    ]);
    await expect(preview.getByTestId("proof-heading")).toHaveText("Hello through ORC");
    await preview.getByTestId("proof-count").click();
    const sourcePath = join(home, `${mode}-app`, "App.tsx");
    const original = await readFile(sourcePath, "utf8");
    await writeFile(sourcePath, original.replace("Hello through ORC", "Hot reload through ORC"));
    await expect(preview.getByTestId("proof-heading")).toHaveText("Hot reload through ORC");
    await expect(preview.getByTestId("proof-count")).toHaveText("Count 1");
    expect(
      websockets.some((url) =>
        url.startsWith(`wss://${new URL(created.preview_url).host}${prefix}`),
      ),
    ).toBe(true);
    expect(forbidden).toEqual([]);
    if (captures) {
      await mkdir(captures, { recursive: true });
      await page.bringToFront();
      await page.mouse.move(0, 0);
      await page.screenshot({
        animations: "disabled",
        path: join(captures, `ports-${mode}-desktop-dark.png`),
      });
      await toggleThemeInPlace(page);
      await page.screenshot({
        animations: "disabled",
        path: join(captures, `ports-${mode}-desktop-light.png`),
      });
      await preview.screenshot({
        animations: "disabled",
        path: join(captures, `preview-${mode}.png`),
      });
    }
    const phoneContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      ignoreHTTPSErrors: true,
    });
    try {
      const phone = await phoneContext.newPage();
      await inspector(phone);
      await expect(
        phone.locator(`[data-testid="inspector-port-row"][data-forward-id="${created.id}"]`),
      ).toBeVisible();
      expect(
        await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await phone.getByTestId("inspector-ports-help").tap();
      await expect(phone.getByTestId("inspector-ports-help-content")).toBeVisible();
      await phone.keyboard.press("Escape");
      if (captures)
        await phone.screenshot({
          animations: "disabled",
          path: join(captures, `ports-${mode}-phone.png`),
        });
      await phone.getByTestId("inspector-ports-add").tap();
      await expect(phone.getByTestId("inspector-ports-form")).toBeVisible();
      if (captures)
        await phone.screenshot({
          animations: "disabled",
          path: join(captures, `ports-${mode}-phone-form.png`),
        });
    } finally {
      await phoneContext.close();
    }
    await row.getByTestId("inspector-port-stop").click();
    await expect(row).toHaveCount(0);
    const stopped = await preview.request.get(
      `${fixture.origin}${new URL(created.preview_url).pathname}`,
      { headers: { Host: new URL(created.preview_url).host } },
    );
    expect(stopped.status()).toBe(404);
    expect(
      (
        await page.request.get(
          `http://127.0.0.1:${mode === "hostname" ? fixture.rootPort : fixture.pathPort}${prefix}`,
        )
      ).status(),
    ).toBe(200);
    await preview.close();
  });
}

test("should expire a real one-minute lease without stopping Vite", async ({ page }) => {
  test.setTimeout(90_000);
  await inspector(page);
  const created = await forward(page, "hostname", 1);
  expect(created.expires_at * 1000 - Date.now()).toBeLessThanOrEqual(60_000);
  await expect
    .poll(async () => (await page.request.get(created.launch_url)).status(), {
      timeout: 70_000,
      intervals: [1000],
    })
    .toBe(404);
  expect((await page.request.get(`http://127.0.0.1:${fixture.rootPort}/`)).status()).toBe(200);
});
