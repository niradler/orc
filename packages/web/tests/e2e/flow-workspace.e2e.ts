import { expect, test } from "@playwright/test";
import { gotoView } from "./_helpers";

test("@sanity inspect a branching run and switch visits", async ({ page }) => {
  const now = Math.floor(Date.now() / 1000);
  let start = now - 540;
  const step = (node_id: string, status: string, attempt = 1) => {
    start += 70;
    return {
      id: node_id + attempt,
      node_id,
      status,
      attempt,
      tokens: 1250,
      evidence: [],
      started_at: start,
      ended_at: status === "running" ? null : start + 60,
    };
  };
  const run = {
    id: "checkout-demo",
    status: "running",
    project_id: "Checkout",
    revision: 3,
    started_at: now - 540,
    elapsed_secs: 540,
    tokens: 12500,
    task_ids: [],
    definition: {
      name: "Checkout release",
      entry: "plan",
      limits: { execution_timeout_secs: 3600 },
      nodes: {
        plan: { kind: "agent", routing: "all" },
        api: { kind: "agent" },
        web: { kind: "agent" },
        verify: {
          kind: "agent",
          description: "Check the API contract and browser tests before rollout.",
        },
        release: { kind: "human", prompt: "Approve rollout?" },
        shipped: { kind: "terminal" },
        deferred: { kind: "terminal" },
      },
      edges: [
        ["plan", "api", "backend"],
        ["plan", "web", "frontend"],
        ["web", "verify", "ready"],
        ["api", "verify", "ready"],
        ["verify", "api", "revise"],
        ["verify", "release", "pass"],
        ["release", "shipped", "approve"],
        ["release", "deferred", "hold"],
      ].map(([from, to, outcome]) => ({ from, to, when: { outcome } })),
    },
    steps: [
      step("plan", "succeeded"),
      step("api", "succeeded"),
      step("web", "succeeded"),
      {
        ...step("verify", "succeeded"),
        outcome: "revise",
        summary: "Update the checkout response schema.",
        session_id: "review-first",
      },
      step("api", "succeeded", 2),
      { ...step("verify", "running", 2), session_id: "review-current", phase: "testing" },
    ],
  };
  await page.route("**/api/factory/runs/checkout-demo", (r) => r.fulfill({ json: run }));
  await gotoView(page, "skills");
  await page.goto("/flows/runs/checkout-demo");
  const get = (id: string) => page.getByTestId(id);
  await expect(get("factory-session").first()).toBeVisible();
  const capture = async (name: string) => {
    if (process.env.ORC_SCREENSHOT_DIR) {
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/${name}.png`,
        animations: "disabled",
      });
    }
  };
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const fits = (el: HTMLElement | SVGElement) =>
      el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
    await expect.poll(() => get("flow-viewport").evaluate(fits)).toBe(true);
    await expect(get("flow-graph-node").filter({ hasText: "Running" })).toHaveAttribute(
      "data-node-id",
      "verify",
    );
    await get("factory-status").click();
    await capture(`after${width}`);
    const help = get("flow-graph-help");
    if (width === 390) await help.click();
    else await help.hover();
    await expect(page.getByRole("tooltip")).toContainText("Fit shows");
    await page.keyboard.press("Escape");
    await page.mouse.move(0, 0);
    if (width === 1440) {
      await help.blur();
      await help.focus();
      await expect(get("flow-graph-help-content")).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await get("flow-expand").click();
    const dialog = get("flow-fullscreen");
    const inside = (id: string) => dialog.getByTestId(id);
    await expect(dialog).toBeVisible();
    await expect.poll(() => inside("flow-viewport").evaluate(fits)).toBe(true);
    await expect(inside("factory-session")).toHaveAttribute(
      "href",
      "/chat?sessionLive=review-current",
    );
    await capture(`full${width}`);
    await inside("flow-zoom-in").click();
    await expect.poll(() => inside("flow-viewport").evaluate(fits)).toBe(false);
    await inside("flow-fit").click();
    await expect.poll(() => inside("flow-viewport").evaluate(fits)).toBe(true);
    await inside("flow-log").click();
    await inside("factory-log-entry").nth(3).click();
    await expect(inside("factory-session")).toHaveAttribute(
      "href",
      "/chat?sessionLive=review-first",
    );
    await capture(`log${width}`);
    await inside("flow-steps").click();
    await expect(inside("flow-step-row")).toHaveCount(7);
    await inside("flow-filter").fill("running");
    await expect(inside("flow-step-row")).toHaveCount(1);
    await expect(inside("flow-step-row")).toContainText("verify");
    await inside("flow-map").click();
    await inside("flow-graph-node").filter({ hasText: "Running" }).press("Enter");
    await expect(inside("factory-session")).toHaveAttribute(
      "href",
      "/chat?sessionLive=review-current",
    );
    if (width === 390) await inside("flow-collapse").click();
    else await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(get("flow-expand")).toBeFocused();
  }
  if (process.env.ORC_SCREENSHOT_DIR) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.classList.remove("dark");
      document.documentElement.classList.add("light");
    });
    await capture("afterlight1440");
  }
});
