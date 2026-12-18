import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { apiPost, gotoView } from "./_helpers";
import { test } from "./_terminal-fixture";

const cwd = mkdtempSync(join(tmpdir(), "orc-modes-"));
test.afterAll(() => rmSync(cwd, { recursive: true, force: true }));

test.skip(process.platform === "win32", "cat -v and printf are POSIX-only");

async function createShell(request: Parameters<typeof apiPost>[0]): Promise<string> {
  const terminal = await apiPost<{ id: string }>(request, "/terminals", {
    kind: "shell",
    host: null,
    cwd,
  });
  return terminal.id;
}

async function view(page: Page, id: string): Promise<() => string> {
  let output = "";
  page.on("websocket", (socket) => {
    if (!socket.url().includes(`/terminals/${id}/ws`)) return;
    socket.on("framereceived", ({ payload }) => {
      output += payload.toString();
    });
  });
  await gotoView(page, "terminals");
  await page.goto(`/terminals/${id}?project=all`);
  await expect(page.locator("[data-testid='terminal-surface'] canvas").first()).toBeVisible();
  await expect.poll(() => output).toContain("replay-end");
  await input(page).focus();
  return () => output;
}

function input(page: Page) {
  return page.locator("textarea[aria-label='Terminal input']").first();
}

async function readInput(page: Page, output: () => string, modes: string, marker: string) {
  await page.keyboard.type(`printf '${modes}'; echo ${marker}_''READY; command cat -v`);
  await page.keyboard.press("Enter");
  await expect.poll(output).toContain(`${marker}_READY`);
}

async function endLine(page: Page, output: () => string, expected: string | RegExp) {
  await page.keyboard.press("Enter");
  await expect.poll(output).toMatch(expected);
  await page.keyboard.press("Control+KeyC");
}

test("a bracketed paste is wrapped once and cannot end its own bracket", async ({
  context,
  page,
  request,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const output = await view(page, await createShell(request));
  await readInput(page, output, "\\033[?2004h", "PASTE");
  await page.evaluate(() => navigator.clipboard.writeText("safe\x1b[201~injected"));
  await page.keyboard.press("ControlOrMeta+KeyV");
  await endLine(page, output, "^[[200~safe[201~injected^[[201~");
});

test("focus changes are reported once focus reporting is on", async ({ page, request }) => {
  const output = await view(page, await createShell(request));
  await readInput(page, output, "\\033[?1004h", "FOCUS");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await input(page).focus();
  await endLine(page, output, "^[[O^[[I");
});

test("a mouse-tracking program gets presses, drags and releases", async ({ page, request }) => {
  const output = await view(page, await createShell(request));
  await readInput(page, output, "\\033[?1002h\\033[?1006h", "MOUSE");
  const box = await page.locator("[data-testid='terminal-surface'] canvas").first().boundingBox();
  if (!box) throw new Error("terminal canvas has no box");
  await page.mouse.move(box.x + 30, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 130, box.y + 40);
  await page.mouse.up();
  await input(page).focus();
  await endLine(page, output, /\^\[\[<0;\d+;\d+M(\^\[\[<32;\d+;\d+M)+\^\[\[<0;\d+;\d+m/);
});

test("the wheel sends arrow keys in a full-screen program", async ({ page, request }) => {
  const output = await view(page, await createShell(request));
  await readInput(page, output, "\\033[?1049h", "ALT");
  const box = await page.locator("[data-testid='terminal-surface'] canvas").first().boundingBox();
  if (!box) throw new Error("terminal canvas has no box");
  await page.mouse.move(box.x + 50, box.y + 50);
  await page.mouse.wheel(0, 100);
  await endLine(page, output, "^[[B^[[B^[[B");
});

test("only one of several viewers answers a terminal query", async ({ context, page, request }) => {
  const id = await createShell(request);
  const second = await context.newPage();
  await view(second, id);
  const output = await view(page, id);
  await page.keyboard.type(
    "stty -echo; printf '\\033[6n'; sleep 1; stty echo; echo DSR_''READY; command cat -v",
  );
  await page.keyboard.press("Enter");
  await expect.poll(output).toContain("DSR_READY");
  await page.keyboard.press("Enter");
  await expect.poll(output).toMatch(/\^\[\[\d+;\d+R/);
  await page.keyboard.press("Control+KeyC");
  const line = output().match(/(\^\[\[\d+;\d+R)+/)?.[0] ?? "";
  expect(line.match(/R/g)).toHaveLength(1);
  await second.close();
});

test("the terminal is fitted to its pane before its first frame", async ({ page, request }) => {
  await page.addInitScript(() => {
    const seen = new WeakSet<HTMLCanvasElement>();
    const observer = new MutationObserver(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        "[data-testid='terminal-surface'] canvas",
      );
      if (!canvas || seen.has(canvas)) return;
      seen.add(canvas);
      (window as unknown as { __firstWidth: number }).__firstWidth =
        canvas.getBoundingClientRect().width;
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await view(page, await createShell(request));
  const canvas = page.locator("[data-testid='terminal-surface'] canvas").first();
  const settled = await canvas.evaluate((element) => element.getBoundingClientRect().width);
  const first = await page.evaluate(
    () => (window as unknown as { __firstWidth: number }).__firstWidth,
  );
  expect(first).toBe(settled);
});
