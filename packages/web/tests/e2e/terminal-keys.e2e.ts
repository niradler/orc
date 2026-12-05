import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { isMacPlatform } from "../../src/lib/terminal-keys";
import { apiPost, gotoView } from "./_helpers";
import { test } from "./_terminal-fixture";

const win = process.platform === "win32";

// A small empty cwd keeps the API's recursive resource watcher off the home directory,
// which would otherwise exhaust inotify watches and stall the API mid-test.
const cwd = mkdtempSync(join(tmpdir(), "orc-keys-"));
if (win)
  writeFileSync(
    join(cwd, "foreground.cjs"),
    `
    process.once("SIGINT", () => process.exit(130));
    setTimeout(() => {}, 30000);
    console.log("SLEEP_" + process.argv[2]);
  `,
  );
test.afterAll(() => rmSync(cwd, { recursive: true, force: true }));

// Interactive shells with syntax highlighting redraw the echoed line in fragments, so the
// echo is not a reliable substring target. Each command instead waits for the clean marker
// it prints once executed, which also proves the foreground program is running before the
// test presses the key under test.
async function openTerminal(
  page: Parameters<typeof gotoView>[0],
  request: Parameters<typeof apiPost>[0],
  context: { grantPermissions: (permissions: string[]) => Promise<void> },
): Promise<{ id: string; output: () => string; interrupts: () => number }> {
  const terminal = await apiPost<{ id: string }>(request, "/terminals", {
    kind: "shell",
    host: null,
    cwd,
  });
  let output = "";
  let interrupts = 0;
  page.on("websocket", (socket) => {
    if (!socket.url().includes(`/terminals/${terminal.id}/ws`)) return;
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" && payload.toString() === "\u0003") interrupts++;
    });
    socket.on("framereceived", ({ payload }) => {
      output += payload.toString();
    });
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoView(page, "terminals");
  await page.goto(`/terminals/${terminal.id}?project=all`);
  await expect(page.locator("[data-testid='terminal-surface'] canvas").first()).toBeVisible();
  // replay-end marks the connection live and the shell prompt drawn, so input is not dropped.
  await expect.poll(() => output).toContain("replay-end");
  await page.locator("textarea[aria-label='Terminal input']").first().focus();
  return { id: terminal.id, output: () => output, interrupts: () => interrupts };
}

/** Run `command`, press Enter, then wait for the clean marker it prints once executed. */
async function runAndWait(
  page: Parameters<typeof gotoView>[0],
  output: () => string,
  command: string,
  marker: string,
): Promise<void> {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect.poll(output).toContain(marker);
}

test("Ctrl+X reaches the shell as a literal control character, not a native cut", async ({
  context,
  page,
  request,
}) => {
  test.skip(win, "cat -v is POSIX-only; the Windows shell has no equivalent control echo");
  const { output } = await openTerminal(page, request, context);
  // cat -v puts the tty in plain canonical mode, where a delivered \x18 echoes as ^X.
  // At a readline/zle prompt Ctrl+X is a command prefix and would echo nothing. `command`
  // bypasses a cat→bat alias some interactive shells set.
  await runAndWait(page, output, "echo CAT_''READY; command cat -v", "CAT_READY");
  await page.keyboard.press("Control+KeyX");
  await expect.poll(output).toContain("^X");
  await page.keyboard.press("Control+KeyC");
});

test("@sanity plain Ctrl+C interrupts a running command with and without a selection", async ({
  context,
  page,
  request,
}) => {
  const { output, interrupts } = await openTerminal(page, request, context);
  const input = page.locator("textarea[aria-label='Terminal input']").first();
  const mac = await page.evaluate(isMacPlatform);
  const selectAll = mac ? "Meta+KeyA" : "Control+Shift+KeyA";
  const runningCommand = (name: string) =>
    win
      ? `node ./foreground.cjs ${name}`
      : `bun -e 'setTimeout(() => {}, 30000); console.log("SLEEP_" + "${name}")'`;
  const marker = (name: string) => (win ? `Write-Output ("${name}_" + "OK")` : `echo ${name}_''OK`);

  const ready = "ORC_KEYS> ";
  if (win) await runAndWait(page, output, "function prompt { 'ORC_' + 'KEYS> ' }", ready);
  const interrupt = async () => {
    const before = output().length;
    const sentBefore = interrupts();
    await input.press("Control+KeyC");
    await expect.poll(interrupts).toBe(sentBefore + 1);
    // ConPTY can consume input while PowerShell is still recovering from Ctrl+C.
    if (win) await expect.poll(() => output().slice(before)).toContain(ready);
  };

  // No selection: SIGINT must reach the PTY and return the prompt.
  await runAndWait(page, output, runningCommand("ONE"), "SLEEP_ONE");
  await interrupt();
  // The marker only executes once the shell is back at a prompt; a swallowed SIGINT leaves
  // sleep in the foreground and the echo never runs.
  const beforeFirst = output().length;
  await runAndWait(page, output, marker("FIRST"), "FIRST_OK");
  if (win) await expect.poll(() => output().slice(beforeFirst)).toContain(ready);

  // With a selection: Ctrl+C is still SIGINT, never a copy that swallows the interrupt.
  await runAndWait(page, output, runningCommand("TWO"), "SLEEP_TWO");
  await page.keyboard.press(selectAll);
  await interrupt();
  await runAndWait(page, output, marker("SECOND"), "SECOND_OK");
});

test("the copy chord copies the selected text", async ({ context, page, request }) => {
  const { output } = await openTerminal(page, request, context);
  const mac = await page.evaluate(isMacPlatform);
  const command = win ? 'Write-Output ("COPY_" + "MARK")' : "echo COPY_''MARK";
  await runAndWait(page, output, command, "COPY_MARK");

  await page.keyboard.press(mac ? "Meta+KeyA" : "Control+Shift+KeyA");
  await page.keyboard.press(mac ? "Meta+KeyC" : "Control+Shift+KeyC");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toMatch(/^COPY_MARK\r?$/m);
});
