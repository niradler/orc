import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, type Page, test } from "@playwright/test";
import { apiPost, gotoView } from "./_helpers";
import { selectKnowledgeBase } from "./_knowledge-ui";
import { mockPreviewBridge } from "./_preview-demo";
import { HOME, mockSessionHome } from "./_session-home-demo";

const output = join(import.meta.dirname, "../../../../docs/public/screens");
async function shot(page: Page, name: string) {
  await expect(page.locator("body")).not.toContainText(
    /Unknown project|Could not load|This view failed|Failed to fetch/i,
  );
  await page.mouse.move(0, 0);
  // Let the chart finish its canvas animation after the inspector resizes it.
  if (!name) await page.waitForTimeout(1250);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const clips: Record<string, { x: number; y: number; width: number; height: number }> = {
    approval: { x: 0, y: 0, width: 390, height: 520 },
    search: { x: 487, y: 147, width: 873, height: 620 },
    workspace: { x: 443, y: 47, width: 917, height: 773 },
    tour: { x: 330, y: 48, width: 1030, height: 594 },
  };
  return page.screenshot({
    clip: clips[name || "tour"],
    animations: "disabled",
    path: name ? join(output, `${name}.png`) : undefined,
  });
}
if (process.env.ORC_DOCS_CAPTURE === "1") {
  test.beforeEach(async ({ page }) => {
    if (process.env.PW_NO_SERVER !== "1" || !process.env.HOME?.includes("orc-pw-home-"))
      throw Error("Use the isolated run-e2e runner");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1360, height: 820 });
  });
  async function checkout(page: Page) {
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    const code = [
      "export function total(items: Item[]) {",
      "  const sum = items.reduce(",
      "    (acc, item) => acc + item.price, 0",
      "  );",
      "  return Math.round(sum * 100) / 100;",
      "}",
    ];
    await page.route("**/api/terminals/*/git/diff?**", (r) =>
      r.fulfill({
        json: {
          truncated: false,
          diff: [
            "diff --git a/src/cart/total.ts b/src/cart/total.ts",
            "--- a/src/cart/total.ts",
            "+++ b/src/cart/total.ts",
            "@@ -1,6 +1,6 @@",
            ...code.slice(0, 4).map((line) => ` ${line}`),
            "-  return sum;",
            "+  return Math.round(sum * 100) / 100;",
            " }",
          ].join("\n"),
        },
      }),
    );
    await page.route("**/api/terminals/*/files?*path=src*", (r) =>
      r.fulfill({
        json: {
          root: "/home/demo/acme-shop",
          path: "src/cart/total.ts",
          entries: null,
          content: code.join("\n"),
          binary: false,
          truncated: false,
        },
      }),
    );
  }
  test("session to diff", async ({ page, request }, info) => {
    await checkout(page);
    const project = await apiPost<{ id: string }>(request, "/projects", { name: "acme-shop" });
    await page.addInitScript(() => localStorage.setItem("orc_session_inspector_width", "482"));
    await page.route("**/api/sessions/live/*/artifacts", (r) =>
      r.fulfill({
        json: {
          chat_thread_id: HOME.chatA,
          flow_runs: [{ id: "f1", name: "checkout-review", status: "running", task_id: "t1" }],
          scratchpads: [{ id: "notes", title: "Release checklist" }],
          github_pulls: [],
          github_issues: [],
          tasks: [{ id: "t1", title: "Verify mobile checkout", status: "review" }],
        },
      }),
    );
    await page.route("**/api/chat/threads{,?window=tail}", (r) =>
      r.fulfill({
        json: {
          threads: [
            {
              id: HOME.chatA,
              title: "Checkout quality report",
              updatedAt: Date.now(),
              running: false,
              agent: "claude",
              projectId: project.id,
            },
          ],
        },
      }),
    );
    const chart = {
      root: "trend",
      elements: {
        trend: {
          type: "Chart",
          props: {
            title: "Cart total mismatches per 1,000 orders",
            kind: "area",
            labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
            series: [
              { name: "Mobile", values: [38, 31, 34, 17, 5, 0] },
              { name: "Desktop", values: [15, 12, 18, 8, 3, 0] },
            ],
          },
        },
      },
    };
    const result = [
      "The rounding fix brought mismatches to **zero** on both platforms. All 48 checkout tests passed.",
      "",
      "~~~orc-ui",
      JSON.stringify(chart),
      "~~~",
      "",
      "[Review PR #418](https://github.com/acme/shop/pull/418) · [Checkout checks](https://github.com/acme/shop/actions)",
    ]
      .join("\n")
      .replaceAll("~~~", String.fromCharCode(96).repeat(3));
    await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail}`, (r) =>
      r.fulfill({
        json: {
          id: HOME.chatA,
          title: "Checkout quality report",
          projectId: project.id,
          backend: "claude-code",
          cwd: "/home/demo/acme-shop",
          updatedAt: Date.now(),
          config: ChatSettingsSchema.parse({ agent: "claude" }),
          messages: [
            {
              id: "q",
              role: "user",
              content:
                "Compare mobile and desktop checkout after the rounding fix. Chart the results and link the patch.",
              timestamp: Date.now() - 60000,
            },
            { id: "a", role: "assistant", content: result, timestamp: Date.now() },
          ],
        },
      }),
    );
    await page.goto(`/chat?project=all&chatThread=${HOME.chatA}`);
    await expect(page.getByTestId("chat-panel")).toBeVisible();
    const toggle = page.getByTestId("session-inspector-toggle").filter({ visible: true });
    const panel = page.getByTestId("session-inspector");
    if (await panel.isVisible()) await toggle.click();
    await expect(panel).toBeHidden();
    await expect(page.getByTestId("chat-ui-chart")).toBeVisible();
    async function mark(id: string) {
      const target = page.getByTestId(id).filter({ visible: true }).first();
      await target.evaluate((el) => {
        el.style.outline = "3px solid #f6bd60";
        el.style.outlineOffset = "2px";
      });
      const frame = await shot(page, "");
      await target.evaluate((el) => {
        el.style.outline = "";
        el.style.outlineOffset = "";
      });
      return frame;
    }
    const first = await mark("session-inspector-toggle");
    await toggle.click();
    await expect(panel.getByTestId("inventory-item").first()).toBeVisible();
    await expect(panel.getByText("Release checklist")).toBeVisible();
    const second = await mark("session-inspector-tab-diff");
    await page.getByTestId("session-inspector-tab-diff").click();
    await expect(panel.getByTestId("git-diff-working-section")).toContainText("Math.round");
    const third = await shot(page, "");
    [first, second, third].forEach((data, i) => {
      const path = info.outputPath(`${i}.png`);
      writeFileSync(path, data);
    });
    execFileSync(
      "magick",
      [
        "-delay",
        "220",
        info.outputPath("0.png"),
        "-delay",
        "150",
        info.outputPath("1.png"),
        "-delay",
        "420",
        info.outputPath("2.png"),
        "-loop",
        "0",
        "-layers",
        "Optimize",
        join(output, "review.gif"),
      ],
      { windowsHide: true, timeout: 30000 },
    );
  });
  test("workspace", async ({ page }) => {
    await checkout(page);
    await page.addInitScript(
      (id) =>
        localStorage.setItem(
          "orc_workspace_layout",
          JSON.stringify({
            id: "split",
            direction: "row",
            ratio: 48,
            first: { id: "source", kind: "terminal", terminalId: id },
            second: { id: "review", kind: "git", terminalId: id },
          }),
        ),
      HOME.terminal,
    );
    await page.goto(
      "/terminals/" +
        HOME.terminal +
        "?view=files&pane=source&paneTerminal=" +
        HOME.terminal +
        "&file=src/cart/total.ts&editorMode=read",
    );
    await expect(page.getByTestId("git-diff-working-section")).toContainText("Math.round");
    await expect(page.getByTestId("file-editor")).toBeVisible();
    await shot(page, "workspace");
  });
  test("search", async ({ page, request }) => {
    const kb = await apiPost<{ id: string; name: string }>(request, "/kb/bases", {
      name: "Shop engineering",
      project_id: null,
    });
    for (const [title, content] of [
      ["Rounding at checkout", "Round the cart total to cents once, after applying discounts."],
      ["Regression tests", "Use a cart with three items priced at 6.67 to check rounding."],
      ["Refunds", "Refund the amount captured at checkout."],
    ]) {
      await apiPost(request, `/kb/bases/${kb.id}/documents`, {
        title,
        content,
        labels: ["payments"],
      });
    }
    await gotoView(page, "knowledge");
    await selectKnowledgeBase(page, kb.name);
    await page.getByTestId("kb-search-input").fill("rounding");
    await page.getByTestId("kb-search-submit").click();
    await expect(page.getByTestId("kb-search-result")).toHaveCount(2);
    await shot(page, "search");
  });
  test("review", async ({ page, request }) => {
    const task = await apiPost<{ id: string }>(request, "/tasks", {
      title: "Round cart totals to cents",
      status: "todo",
      priority: "normal",
    });
    const gate = (prompt: string) => ({ kind: "human", prompt, task_status: "review" });
    const edge = (from: string, to: string, outcome: string) => ({
      from,
      to,
      when: { outcome },
      label: outcome,
    });
    await apiPost(request, `/tasks/${task.id}/flow`, {
      start: true,
      definition: {
        name: "checkout-review",
        entry: "triage",
        limits: { max_node_executions: 12 },
        nodes: {
          triage: gate("Is the issue reproducible?"),
          patch: gate("Is the rounding fix ready?"),
          verify: gate("Do mobile and desktop tests pass?"),
          release: gate("Approve the checkout rollout?"),
          shipped: { kind: "terminal", task_status: "done" },
          deferred: { kind: "terminal", task_status: "blocked" },
        },
        edges: [
          edge("triage", "patch", "confirmed"),
          edge("triage", "deferred", "defer"),
          edge("patch", "verify", "ready"),
          edge("verify", "patch", "revise"),
          edge("verify", "release", "passed"),
          edge("release", "shipped", "approve"),
          edge("release", "deferred", "hold"),
        ],
      },
    });
    await gotoView(page, "tasks");
    await page.goto(`/tasks/${task.id}`);
    for (const outcome of ["confirmed", "ready", "passed", "approve"]) {
      await page.getByTestId("flow-gate-outcome").click();
      await page.getByRole("option", { name: outcome, exact: true }).click();
      if (outcome !== "approve") await page.getByTestId("flow-gate-submit").click();
    }
    await page
      .getByTestId("flow-gate-comment")
      .fill("48 checks passed. Approve the staged rollout.");
    await page.getByTestId("flow-gate-comment").blur(); // Fit the complete scrollable SVG into the documentation figure.
    await page.setViewportSize({ width: 1920, height: 1000 });
    const graph = page.getByTestId("flow-graph");
    await graph.evaluate((el) => {
      const svg = el.querySelector("svg");
      if (!svg) throw Error("Flow diagram missing");
      el.style.position = "fixed";
      el.style.inset = "24px auto auto 24px";
      el.style.maxHeight = "none";
      el.style.maxWidth = "none";
      el.style.zIndex = "1000";
      el.style.width = `${String(svg.viewBox.baseVal.width + 4)}px`;
      el.scrollLeft = 0;
      el.scrollTop = 0;
    });
    await graph.screenshot({ path: join(output, "flow.png"), animations: "disabled" });
  });
  test("phone", async ({ page, request }) => {
    const a = await apiPost<{ id: string }>(request, "/human-requests", {
      kind: "approval",
      title: "Run checkout tests",
      prompt: "Run the cart regression tests before review?",
      origin: { backend: "codex", session_id: "checkout", request_id: "tests" },
      action: {
        tool: "command",
        cwd: "/home/demo/acme-shop",
        host: "local",
        input: { command: "bun test src/cart" },
      },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoView(page, "tasks");
    await page.locator('[data-testid="notification-bell"]:visible').last().click();
    const card = page.getByTestId(`attention-request-${a.id}`);
    await card.getByTestId("attention-review").click();
    await expect(card.getByTestId("attention-action")).toContainText("bun test");
    await shot(page, "approval");
  });
}
