import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { apiPost, gotoView } from "./_helpers";
import { test } from "./_terminal-fixture";

const cwd = mkdtempSync(join(tmpdir(), "orc-perf-"));
test.afterAll(() => rmSync(cwd, { recursive: true, force: true }));

interface PerfProbe {
  received: string;
  bytes: number;
  echoSocket: number[];
  echoPaint: number[];
  frames: number[];
  sent: Map<string, number>;
  painting: Map<string, number>;
  recording: boolean;
  textSyncs: number;
}

declare global {
  interface Window {
    __perf: PerfProbe;
  }
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round((sorted[Math.max(0, index)] ?? 0) * 10) / 10;
}

function summary(values: number[]) {
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: percentile(values, 100),
  };
}

async function instrument(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const probe: PerfProbe = {
      received: "",
      bytes: 0,
      echoSocket: [],
      echoPaint: [],
      frames: [],
      sent: new Map(),
      painting: new Map(),
      recording: false,
      textSyncs: 0,
    };
    window.__perf = probe;
    const replaceChildren = Element.prototype.replaceChildren;
    Element.prototype.replaceChildren = function (...nodes) {
      if ((this as HTMLElement).dataset?.testid === "terminal-text-layer") probe.textSyncs++;
      replaceChildren.apply(this, nodes);
    };
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      for (const [marker, start] of probe.painting) {
        if (!text.includes(marker)) continue;
        probe.painting.delete(marker);
        probe.echoPaint.push(performance.now() - start);
      }
      fillText.call(this, text, x, y, maxWidth);
    };
    const decoder = new TextDecoder();
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (!String(url).includes("/terminals/")) return;
        this.addEventListener("message", (event: MessageEvent) => {
          if (typeof event.data === "string") return;
          const text = decoder.decode(event.data as ArrayBuffer);
          probe.bytes += (event.data as ArrayBuffer).byteLength;
          probe.received = (probe.received + text).slice(-65536);
          for (const [marker, start] of probe.sent) {
            if (!text.includes(marker)) continue;
            probe.sent.delete(marker);
            probe.echoSocket.push(performance.now() - start);
            probe.painting.set(marker, start);
          }
        });
      }
      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (data instanceof Uint8Array && data.length === 1) {
          const key = String.fromCharCode(data[0] ?? 0);
          if (/[@%^+]/.test(key)) probe.sent.set(key, performance.now());
        }
        super.send(data);
      }
    };
    let last = 0;
    const tick = (now: number) => {
      if (probe.recording && last) probe.frames.push(now - last);
      last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function openShell(page: Page, request: Parameters<typeof apiPost>[0]) {
  const terminal = await apiPost<{ id: string }>(request, "/terminals", {
    kind: "shell",
    host: null,
    cwd,
  });
  await instrument(page);
  await gotoView(page, "terminals");
  await page.goto(`/terminals/${terminal.id}?project=all`);
  await expect(page.locator("[data-testid='terminal-surface'] canvas").first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__perf.bytes)).toBeGreaterThan(0);
  await page.locator("textarea[aria-label='Terminal input']").first().focus();
}

async function run(page: Page, command: string, marker: string, timeout = 30_000) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.__perf.received), { timeout })
    .toContain(marker);
}

async function probeEcho(page: Page, key: string): Promise<void> {
  const before = await page.evaluate(() => window.__perf.echoPaint.length);
  await page.keyboard.press(key);
  await expect.poll(() => page.evaluate(() => window.__perf.echoPaint.length)).toBe(before + 1);
  await page.keyboard.press("Control+KeyU");
  await page.waitForTimeout(50);
}

test.skip(
  !process.env.ORC_TERMINAL_PERF,
  "set ORC_TERMINAL_PERF=1 to measure terminal performance",
);
test.skip(process.platform === "win32", "the workloads use POSIX shell tools");

test("terminal echo latency, 2 MB burst and frame time", async ({ page, request }) => {
  test.setTimeout(240_000);
  await openShell(page, request);
  await run(page, "echo READY_''ECHO; command cat", "READY_ECHO");
  for (let i = 0; i < 60; i++) await probeEcho(page, i % 2 ? "@" : "%");
  const idle = await page.evaluate(() => ({
    socket: window.__perf.echoSocket.splice(0),
    paint: window.__perf.echoPaint.splice(0),
  }));
  await page.keyboard.press("Control+KeyC");

  const burstStart = await page.evaluate(() => {
    window.__perf.bytes = 0;
    return performance.now();
  });
  await page.keyboard.type(
    "yes 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz012 | head -c 2097152; echo BURST_''DONE",
  );
  await page.keyboard.press("Enter");
  const typedDuringBurst: Promise<void>[] = [];
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(40);
    typedDuringBurst.push(page.keyboard.press("@%^+"[i % 4] as string));
  }
  await Promise.all(typedDuringBurst);
  await expect
    .poll(() => page.evaluate(() => window.__perf.received), { timeout: 60_000 })
    .toContain("BURST_DONE");
  const burstMs = (await page.evaluate(() => performance.now())) - burstStart;
  const burstBytes = await page.evaluate(() => window.__perf.bytes);
  await expect.poll(() => page.evaluate(() => window.__perf.sent.size)).toBe(0);
  const burstEcho = await page.evaluate(() => window.__perf.echoSocket.splice(0));
  await page.keyboard.press("Control+KeyU");

  await page.evaluate(() => {
    window.__perf.frames = [];
    window.__perf.recording = true;
  });
  await run(
    page,
    'awk \'BEGIN{for(f=0;f<3000;f++){printf "\\033[H";for(r=0;r<30;r++)printf "frame %d row %d %s\\033[K\\n",f,r,"=================================";fflush()}}\'; echo TUI_\'\'DONE',
    "TUI_DONE",
    60_000,
  );
  const frames = await page.evaluate(() => {
    window.__perf.recording = false;
    return window.__perf.frames;
  });

  const result = {
    echoSocketMs: summary(idle.socket),
    echoPaintMs: summary(idle.paint),
    burst: { bytes: burstBytes, ms: Math.round(burstMs), echoDuringBurstMs: summary(burstEcho) },
    tuiFrameMs: { ...summary(frames), over50: frames.filter((f) => f > 50).length },
    textLayerSyncs: await page.evaluate(() => window.__perf.textSyncs),
  };
  console.log(`TERMINAL_PERF ${JSON.stringify(result)}`);
  expect(burstBytes).toBeGreaterThan(2_000_000);
});
