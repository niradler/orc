import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { isMacPlatform } from "../../src/lib/terminal-keys";
import { apiPost, gotoView } from "./_helpers";
import { test } from "./_terminal-fixture";

const cwd = mkdtempSync(join(tmpdir(), "orc-reconnect-"));
test.afterAll(() => rmSync(cwd, { recursive: true, force: true }));

declare global {
  interface Window {
    __terminalSockets: WebSocket[];
    __silenced: boolean;
    __terminalDelivered: number[];
  }
}

interface Connection {
  text: string[];
  sent: string[];
  bytes: number;
}

async function openTerminal(page: Page, request: Parameters<typeof apiPost>[0]) {
  const terminal = await apiPost<{ id: string }>(request, "/terminals", {
    kind: "shell",
    host: null,
    cwd,
  });
  await page.addInitScript(() => {
    window.__terminalSockets = [];
    window.__silenced = false;
    window.__terminalDelivered = [];
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (!String(url).includes("/terminals/")) return;
        const index = window.__terminalSockets.push(this) - 1;
        window.__terminalDelivered[index] = 0;
        this.addEventListener("message", (event) => {
          if (window.__silenced) event.stopImmediatePropagation();
          else if (event.data instanceof ArrayBuffer)
            window.__terminalDelivered[index] += event.data.byteLength;
        });
      }
    };
  });
  let output = "";
  const connections: Connection[] = [];
  page.on("websocket", (socket) => {
    if (!socket.url().includes(`/terminals/${terminal.id}/ws`)) return;
    const connection: Connection = { text: [], sent: [], bytes: 0 };
    connections.push(connection);
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") connection.sent.push(payload);
    });
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload === "string") connection.text.push(payload);
      else connection.bytes += payload.length;
      output += payload.toString();
    });
  });
  await gotoView(page, "terminals");
  await page.goto(`/terminals/${terminal.id}?project=all`);
  await expect(page.locator("[data-testid='terminal-surface'] canvas").first()).toBeVisible();
  await expect.poll(() => output).toContain("replay-end");
  await page.locator("textarea[aria-label='Terminal input']").first().focus();
  return { output: () => output, connections };
}

async function run(page: Page, output: () => string, command: string, marker: string) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect.poll(output, { timeout: 30_000 }).toContain(marker);
}

test.skip(process.platform === "win32", "the workloads use POSIX shell tools");

test("@sanity a dropped socket resumes from its revision without losing, duplicating or resetting output", async ({
  context,
  page,
  request,
}) => {
  test.setTimeout(90_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { output, connections } = await openTerminal(page, request);
  await run(page, output, "seq 1 300 | sed 's/^/L/'; echo HISTORY_''DONE", "HISTORY_DONE");
  await run(
    page,
    output,
    "for i in $(seq 1 40); do echo T$i; sleep 0.05; done; echo TICKS_''DONE",
    "T5",
  );
  const before = connections.length;
  const delivered = await page.evaluate(() => {
    for (const socket of window.__terminalSockets) socket.close();
    return window.__terminalDelivered.at(-1) ?? 0;
  });
  await page.keyboard.type("echo QUEUED_''INPUT");
  await page.keyboard.press("Enter");
  await expect.poll(() => connections.length).toBe(before + 1);
  await expect.poll(output, { timeout: 30_000 }).toContain("TICKS_DONE");
  await expect.poll(output, { timeout: 30_000 }).toContain("QUEUED_INPUT");

  const dropped = connections[before - 1] as Connection;
  const droppedStart = JSON.parse(dropped.text[0] ?? "{}").start as number;
  const resumed = JSON.parse(connections[before]?.text[0] ?? "{}");
  expect(resumed).toMatchObject({ type: "replay", reset: false });
  expect(resumed.start).toBe(droppedStart + delivered);

  const mac = await page.evaluate(isMacPlatform);
  await page.keyboard.press(mac ? "Meta+KeyA" : "Control+Shift+KeyA");
  await page.keyboard.press(mac ? "Meta+KeyC" : "Control+Shift+KeyC");
  let screen = "";
  await expect
    .poll(async () => {
      screen = await page.evaluate(() => navigator.clipboard.readText());
      return screen;
    })
    .toMatch(/^QUEUED_INPUT\r?$/m);
  const lines = screen.split(/\r?\n/);
  for (let i = 1; i <= 40; i++) expect(lines.filter((line) => line === `T${i}`)).toHaveLength(1);
  for (const n of [1, 150, 300]) expect(lines.filter((line) => line === `L${n}`)).toHaveLength(1);
});

test("a 2 MB burst streams while typed input still reaches the shell", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { output, connections } = await openTerminal(page, request);
  await page.keyboard.type(
    "yes 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz012 | head -c 2097152; echo BURST_''DONE",
  );
  await page.keyboard.press("Enter");
  await page.keyboard.type("echo AFTER_''BURST");
  await page.keyboard.press("Enter");
  await expect.poll(output, { timeout: 60_000 }).toContain("BURST_DONE");
  await expect.poll(output, { timeout: 30_000 }).toContain("AFTER_BURST");
  expect(connections.at(-1)?.bytes).toBeGreaterThan(2_000_000);
});

test("a socket that goes silent is pinged, then replaced from its revision", async ({
  page,
  request,
}) => {
  await page.clock.install();
  const { output, connections } = await openTerminal(page, request);
  await run(page, output, "echo BEFORE_''SILENCE", "BEFORE_SILENCE");
  const silent = connections.at(-1) as Connection;
  const delivered = await page.evaluate(() => {
    window.__silenced = true;
    return window.__terminalDelivered.at(-1) ?? 0;
  });
  await page.clock.fastForward(11_000);
  await expect.poll(() => silent.sent).toContain('{"type":"ping"}');
  expect(connections).toHaveLength(1);
  await page.clock.fastForward(11_000);
  await expect.poll(() => connections.length).toBe(2);
  await page.evaluate(() => {
    window.__silenced = false;
  });
  const resumed = connections[1] as Connection;
  await expect.poll(() => resumed.text[0]).toBeDefined();
  expect(JSON.parse(resumed.text[0] as string)).toMatchObject({
    type: "replay",
    reset: false,
    start: JSON.parse(silent.text[0] as string).start + delivered,
  });
  await run(page, output, "echo AFTER_''SILENCE", "AFTER_SILENCE");
});
