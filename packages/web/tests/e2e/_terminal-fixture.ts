import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type APIRequestContext, test as base, expect } from "@playwright/test";
import { API_BASE, AUTH_HEADERS } from "./_helpers";

// API watchers can outlive the shell. The shard cleans its home after stopping the API.
export function terminalDir(prefix: string): string {
  return mkdtempSync(join(process.env.PW_TERMINAL_ROOT ?? tmpdir(), prefix));
}

export function removeTerminalDir(dir: string): void {
  if (dirname(dir) === process.env.PW_TERMINAL_ROOT) return;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function createsTerminal(url: string): boolean {
  return /\/api\/terminals\/?$/.test(new URL(url, API_BASE).pathname);
}

// Track only resources created by this test. Keep continuity assertions inside
// the test, then close its shells even when an assertion fails.
export const test = base.extend<{
  terminalIds: Set<string>;
  terminalPids: Set<number>;
  terminalCleanup: undefined;
}>({
  terminalPids: async ({ browserName: _browserName }, use) => {
    await use(new Set<number>());
  },
  terminalIds: async ({ browserName: _browserName }, use) => {
    await use(new Set<string>());
  },
  request: async ({ request, terminalIds, terminalPids }, use) => {
    const tracked = new Proxy(request, {
      get(target, key) {
        if (key === "post") {
          return async (...args: Parameters<APIRequestContext["post"]>) => {
            const response = await target.post(...args);
            if (createsTerminal(args[0]) && response.status() === 201) {
              const terminal = (await response.json()) as { id: string; pid: number | null };
              if (terminal.pid) terminalPids.add(terminal.pid);
              terminalIds.add(terminal.id);
            }
            return response;
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await use(tracked);
  },
  terminalCleanup: [
    async ({ page, request, terminalIds, terminalPids }, use) => {
      const pending: Promise<void>[] = [];
      page.on("response", (response) => {
        if (
          response.request().method() === "POST" &&
          createsTerminal(response.url()) &&
          response.status() === 201
        ) {
          pending.push(
            response.json().then((terminal: { id: string; pid: number | null }) => {
              if (terminal.pid) terminalPids.add(terminal.pid);
              terminalIds.add(terminal.id);
            }),
          );
        }
      });
      await use(undefined);
      const failed: string[] = [];
      const captures = await Promise.allSettled(pending);
      for (const capture of captures) {
        if (capture.status === "rejected")
          failed.push(`Creation tracking: ${String(capture.reason)}`);
      }
      for (const id of terminalIds) {
        try {
          const response = await request.delete(`${API_BASE}/terminals/${encodeURIComponent(id)}`, {
            headers: AUTH_HEADERS,
            timeout: 10_000,
          });
          // The test may already have closed its terminal through the UI.
          if (!response.ok() && response.status() !== 404)
            failed.push(`${id}: ${response.status()}`);
        } catch (error) {
          failed.push(`${id}: ${String(error)}`);
        }
      }
      if (failed.length) throw new Error(`Terminal cleanup failed: ${failed.join(", ")}`);
      // DELETE schedules PTY termination. Windows locks the cwd until the shell exits.
      if (process.platform === "win32" && terminalPids.size) {
        await expect
          .poll(
            () =>
              [...terminalPids].filter((pid) => {
                try {
                  process.kill(pid, 0);
                  return true;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                  return false;
                }
              }),
            {
              timeout: 10_000,
              message: "Waiting for terminal shells to release their directories",
            },
          )
          .toEqual([]);
      }
    },
    { auto: true },
  ],
});
