import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import guard, { blockedUntil, exhaustedUntil } from "../extensions/extra-usage-guard.js";

const dir = mkdtempSync(join(tmpdir(), "extra-usage-guard-"));
const file = join(dir, "block.json");
process.env.PI_EXTRA_USAGE_GUARD_FILE = file;
afterAll(() => {
  delete process.env.PI_EXTRA_USAGE_GUARD_FILE;
  rmSync(dir, { recursive: true, force: true });
});

test("plan headers under the limit do not block", () => {
  expect(
    exhaustedUntil({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-5h-utilization": "0.09",
      "anthropic-ratelimit-unified-overage-status": "allowed",
    }),
  ).toBeUndefined();
});

test("a rejected plan window aborts the run and blocks the next prompt until reset", async () => {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  guard({ on: (name: string, handler: never) => (handlers[name] = handler) } as never);
  let aborted = false;
  const reset = Math.floor(Date.now() / 1000) + 600;
  handlers.after_provider_response?.(
    {
      status: 200,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(reset),
      },
    },
    { abort: () => (aborted = true) },
  );
  expect(aborted).toBe(true);
  expect(blockedUntil(file)).toBe(reset * 1000);
  expect(await handlers.input?.({ source: "interactive", text: "hi" }, {})).toEqual({
    action: "handled",
  });
});

test("a window at the utilization ceiling blocks before overage", () => {
  expect(
    exhaustedUntil({
      "anthropic-ratelimit-unified-status": "allowed_warning",
      "anthropic-ratelimit-unified-7d-utilization": "0.99",
      "anthropic-ratelimit-unified-7d-reset": "1796720400",
    }),
  ).toBe(1796720400 * 1000);
});

test("the overage-inclusive window does not block", () => {
  expect(
    exhaustedUntil({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-7d_oi-utilization": "1.0",
    }),
  ).toBeUndefined();
});
