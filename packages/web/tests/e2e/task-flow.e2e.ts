import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { APIRequestContext } from "@playwright/test";
import { expect, type Page, test } from "@playwright/test";
import { openFinalFormStep, revealFormField } from "./_form-ui";
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  gotoView,
  tid,
  toggleThemeInPlace,
} from "./_helpers";

interface Task {
  id: string;
  title: string;
  status: string;
  flow_name?: string | null;
}

interface FlowRunResponse {
  status: string;
  halt_reason: string | null;
  nodes: Array<{ node_id: string; status: string; outcome: string | null }>;
}

/**
 * A gate-only graph: `human` and `terminal` nodes run no agents, so a run can be
 * started, parked, resumed and halted with nothing but the API - no worker, no
 * model, no gateway session. The outcomes are deliberately *not* declared on the
 * node, so both the API and the UI have to derive them from the outgoing edges.
 */
function gateFlow(name: string) {
  return {
    name,
    description: "Playwright fixture: park on a human gate",
    entry: "sign_off",
    limits: { max_node_executions: 8 },
    nodes: {
      sign_off: {
        kind: "human",
        prompt: "Sign this off, or send it back.",
        task_status: "review",
      },
      shipped: { kind: "terminal", task_status: "done" },
      sent_back: { kind: "terminal", task_status: "blocked" },
    },
    edges: [
      {
        from: "sign_off",
        to: "shipped",
        when: { outcome: "ship_it" },
        label: "ship it",
      },
      {
        from: "sign_off",
        to: "sent_back",
        when: { outcome: "send_back" },
        label: "send back",
      },
    ],
  };
}

/**
 * The only edge out of the gate is guarded by a var the run never sets, so
 * whatever the human answers, nothing matches and the run halts with
 * `no_matching_edge`. Declaring an unroutable outcome instead is impossible -
 * flow validation rejects that definition outright.
 *
 * It also has no outcome conditions at all, so no outcome list can be derived:
 * the API accepts any outcome for this node, and the gate form has to ask for
 * one rather than offer a menu.
 */
function deadEndFlow(name: string) {
  return {
    name,
    description: "Playwright fixture: an outcome the graph cannot route",
    entry: "sign_off",
    nodes: {
      sign_off: { kind: "human", prompt: "Sign off", task_status: "review" },
      shipped: { kind: "terminal", task_status: "done" },
    },
    edges: [
      {
        from: "sign_off",
        to: "shipped",
        when: { var: "impossible", eq: true },
        label: "never matches",
      },
    ],
  };
}

async function createTask(
  request: APIRequestContext,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<Task> {
  return apiPost<Task>(request, "/tasks", {
    title,
    status: "todo",
    priority: "normal",
    ...extra,
  });
}

async function openTask(page: Page, taskId: string): Promise<void> {
  await gotoView(page, "tasks");
  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByRole("dialog")).toBeVisible();
}

async function pickOutcome(page: Page, outcome: string): Promise<void> {
  await page.getByTestId("flow-gate-outcome").click();
  await page.getByRole("option", { name: outcome, exact: true }).click();
}

const visits = [
  ["review", 1, 0, "submitted", "Desktop and phone complete."],
  ["audit", 1, 0, "changes_requested", "Missing phone verification."],
  ["review", 2, 0, "submitted", "Added the phone check."],
  ["audit", 2, 0, null, "Browser disconnected."],
  ["audit", 2, 1, "approved", "Verified checkout at 390 px."],
] as const;
const legacyNode = "checkout_verification_for_all_supported_phone_sizes_and_browsers";

async function seedReviewHistory(request: APIRequestContext, taskId: string, legacy = false) {
  const home = process.env.PW_TERMINAL_ROOT;
  if (!home || !process.env.PW_DB_PATH) throw new Error("Run with the isolated Playwright API");
  const gate = gateFlow("checkout");
  await apiPost(request, `/tasks/${taskId}/flow`, { definition: gate, start: true });
  const { id } = await apiGet<{ id: string }>(request, `/tasks/${taskId}/flow`);
  // Keep the real parked gate and seed the preceding visits without starting an agent.
  const db = new DatabaseSync(process.env.PW_DB_PATH);
  try {
    const definition = {
      ...gate,
      entry: "review",
      nodes: {
        review: { kind: "agent", role: "worker" },
        audit: { kind: "agent", role: "reviewer" },
        ...gate.nodes,
      },
      edges: [
        { from: "review", to: "audit" },
        { from: "audit", to: "review", when: { outcome: "changes_requested" } },
        { from: "audit", to: "sign_off", when: { outcome: "approved" } },
        ...gate.edges,
      ],
    };
    db.prepare("UPDATE flow_runs SET definition=?, visits=?, node_executions=6 WHERE id=?").run(
      JSON.stringify(legacy ? null : definition),
      JSON.stringify({ review: 2, audit: 2, sign_off: 1 }),
      id,
    );
    const session = db.prepare(`INSERT INTO gateway_sessions
      (id, chat_id, backend, mode, status, task_id, runtime_session_id, transcript_path)
      VALUES (?, ?, ?, 'agent:codex', 'stopped', ?, ?, ?)`);
    const node = db.prepare(`INSERT INTO flow_node_runs
      (id, flow_run_id, task_id, node_id, node_kind, attempt, retry, status, outcome, summary, gateway_session_id, created_at)
      VALUES (?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, unixepoch() - ?)`);
    visits.forEach(([name, attempt, retry, outcome, summary], index) => {
      const gateway = `${id}-visit-0${index}`;
      const path = join(home, `${gateway}.jsonl`);
      writeFileSync(
        path,
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ text: `Finding: ${summary}` }],
          },
        }),
      );
      session.run(gateway, "__task-loop__", "codex-cli", taskId, `native-${gateway}`, null);
      session.run(`live-${gateway}`, "__live-sessions__", "codex", null, `native-${gateway}`, path);
      node.run(
        `${id}-${index}`,
        id,
        taskId,
        legacy && index === 4 ? legacyNode : name,
        attempt,
        retry,
        outcome ? "succeeded" : "failed",
        outcome,
        legacy && index === 4 ? `${summary} Evidence: ${"a".repeat(80)}` : summary,
        legacy && index === 1 ? null : gateway,
        60 - index,
      );
    });
  } finally {
    db.close();
  }
  return id;
}

async function captureLedger(page: Page, name: string) {
  const screens = process.env.ORC_SCREENSHOT_DIR;
  if (!screens) return;
  for (const theme of ["dark", "light"]) {
    await page.screenshot({ path: `${screens}/${name}-${theme}.png`, animations: "disabled" });
    await toggleThemeInPlace(page);
  }
}

test.describe("touch review history", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 820, height: 1180 } });
  test("a long legacy visit keeps its session reachable and missing sessions unlinked", async ({
    page,
    request,
  }) => {
    const task = await createTask(request, tid("legacy-flow"));
    try {
      await seedReviewHistory(request, task.id, true);
      await openTask(page, task.id);
      const rows = page.getByTestId("flow-ledger-row");
      await expect(rows).toHaveCount(6);
      await expect(rows.nth(1).getByTestId("flow-ledger-session-link")).toHaveCount(0);
      const row = rows.nth(4);
      const link = row.getByTestId("flow-ledger-session-link");
      const label = `Open session for ${legacyNode}, visit 2, retry 1`;
      await expect(link).toHaveAccessibleName(label);
      await expect(row).not.toContainText("Reviewer");
      const tablet = await link.boundingBox();
      if (!tablet) throw new Error("Missing tablet session link");
      expect(Math.min(tablet.width, tablet.height)).toBeGreaterThanOrEqual(44);

      await page.setViewportSize({ width: 390, height: 844 });
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await captureLedger(page, "legacy-390");
      const box = await link.boundingBox();
      if (!box) throw new Error("Missing session link");
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      const touch = await page.context().newCDPSession(page);
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 }],
      });
      await expect(page.getByTestId("action-help-content")).toHaveText(label);
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await touch.detach();
      await expect(page.getByTestId("flow-gate-form")).toBeVisible();
      await link.tap();
      await expect(page.getByTestId("transcript-turn")).toContainText(
        "Finding: Verified checkout at 390 px.",
      );
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });
});

for (const width of [1440, 390]) {
  test(`task graph follows a live parallel visit and preserves retry selection at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const task = await createTask(request, "Verify checkout on desktop and phone");
    try {
      const id = await seedReviewHistory(request, task.id);
      const path = `/tasks/${task.id}/flow`;
      const run = await apiGet<FlowRunResponse>(request, path);
      const nodes = run.nodes.map((row, index) => {
        if (index === 0) return { ...row, status: "running", outcome: null, summary: null };
        if (index === 4) return { ...row, summary: `Evidence ${"a".repeat(80)}` };
        return row;
      });
      await page.route(`**/api${path}*`, (route) =>
        route.fulfill({
          json: {
            ...run,
            nodes,
            active: [
              { nodeId: "review", attempt: 1 },
              { nodeId: "sign_off", attempt: 1 },
            ],
          },
        }),
      );
      await openTask(page, task.id);
      const panel = page.getByTestId("flow-run-panel");
      const review = panel.locator('[data-testid="flow-graph-node"][data-node-id="review"]');
      await expect(review).toHaveAttribute("data-node-state", "active");
      await review.click();
      await expect(panel.getByTestId("flow-step-session")).toHaveAttribute(
        "href",
        new RegExp(`sessionView=${id}-visit-00`),
      );
      if (process.env.ORC_SCREENSHOT_DIR) {
        await panel
          .getByTestId("flow-graph")
          .evaluate((el) => el.scrollIntoView({ block: "center" }));
        await captureLedger(page, `task-${width}`);
      }
      await panel.getByTestId("flow-expand").click();
      const dialog = page.getByTestId("flow-fullscreen");
      await expect(dialog.getByTestId("flow-step-session")).toBeVisible();
      if (process.env.ORC_SCREENSHOT_DIR) await captureLedger(page, `full-task-${width}`);
      await dialog.getByTestId("flow-log").click();
      await dialog.getByTestId("flow-ledger-select").nth(4).click();
      await expect(dialog.getByTestId("flow-step-inspector")).toContainText("Visit 2, retry 1");
      await dialog.getByTestId("flow-collapse").click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByTestId("flow-step-session")).toHaveAttribute(
        "href",
        new RegExp(`sessionView=${id}-visit-04`),
      );
      await expect(panel.getByTestId("flow-step-inspector")).toContainText("Visit 2, retry 1");
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(panel.getByTestId("flow-gate-form")).toBeVisible();
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test(`review history opens the recorded visit without resuming chat at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const task = await createTask(request, "Verify checkout on desktop and phone");
    try {
      const id = await seedReviewHistory(request, task.id);
      const flow = `/tasks/${task.id}/flow`;
      const before = await apiGet<FlowRunResponse>(request, flow);
      expect(before.nodes.at(-1)?.status).toBe("awaiting_human");
      const writes: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().includes("/api/chat/threads"))
          writes.push(req.url());
      });
      await openTask(page, task.id);
      const rows = page.getByTestId("flow-ledger-row");
      await expect(rows).toHaveCount(6);
      await expect(rows.last().getByTestId("flow-ledger-session-link")).toHaveCount(0);
      await rows.nth(1).getByTestId("flow-ledger-select").click();
      if (process.env.ORC_SCREENSHOT_DIR) {
        await rows.nth(2).evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.mouse.move(0, 0);
        await captureLedger(page, `ledger-${width}`);
      }
      const selected = page.locator('[data-testid="flow-ledger-select"][aria-pressed="true"]');
      await expect(selected).toHaveCount(1);
      await rows.nth(3).getByTestId("flow-ledger-select").click();
      await rows.nth(4).getByTestId("flow-ledger-select").press("Enter");
      await expect(selected).toHaveCount(1);
      await expect(selected).toContainText("Verified checkout");
      await page.locator('[data-testid="flow-graph-node"][data-node-id="review"]').click();
      await expect(selected).toHaveCount(0);
      await expect(page.getByTestId("flow-node-detail")).toHaveAttribute("data-node-id", "review");
      for (const [index, [name, attempt, retry, outcome, summary]] of visits.entries()) {
        const row = rows.nth(index);
        const select = row.getByTestId("flow-ledger-select");
        if (retry) await select.press("Space");
        else await select.click();
        await expect(select).toHaveAttribute("aria-pressed", "true");
        await expect(selected).toHaveCount(1);
        await expect(page.getByTestId("flow-node-detail")).toHaveAttribute("data-node-id", name);
        await expect(row).toContainText(summary);
        if (outcome) await expect(row).toContainText(outcome);
        const link = row.getByTestId("flow-ledger-session-link");
        const label = `Open session for ${name}, visit ${attempt}${retry ? ", retry 1" : ""}`;
        await expect(link).toHaveAccessibleName(label);
        const box = await link.boundingBox();
        const button = await select.boundingBox();
        if (!box || !button) throw new Error("Missing visit controls");
        expect(box.x).toBeGreaterThanOrEqual(button.x + button.width);
        expect(Math.abs(box.y - button.y)).toBeLessThan(4);
        if (name === "audit") await expect(select).toContainText("Reviewer");
        else await expect(select).not.toContainText("Reviewer");
        if (width === 390) {
          expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(44);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        } else if (retry) {
          const help = page.getByTestId("action-help-content");
          await link.hover();
          await expect(help).toHaveText(label);
          await page.mouse.move(0, 0, { steps: 12 });
          await expect(help).toBeHidden();
          await select.press("Tab");
          await expect(link).toBeFocused();
          await expect(help).toHaveText(label);
        }
        if (retry) await link.press("Enter");
        else await link.click();
        await expect(page.getByTestId("session-view-read-only")).toBeVisible();
        expect(new URL(page.url()).searchParams.get("sessionView")).toBe(`${id}-visit-0${index}`);
        await expect(page.getByTestId("transcript-turn")).toContainText(`Finding: ${summary}`);
        await page.goBack();
        await expect(page.getByTestId("flow-gate-form")).toBeVisible();
      }
      expect(writes).toEqual([]);
      expect(await apiGet(request, flow)).toEqual(before);
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });
}

test.describe("Task flow run panel", () => {
  test("a task that never ran a flow shows the flow it would run", async ({ page, request }) => {
    const task = await createTask(request, tid("pw-flow-none"));
    try {
      const { default_flow } = await apiGet<{ default_flow: string }>(request, "/flows");
      await openTask(page, task.id);

      await expect(page.getByTestId("flow-run-empty")).toBeVisible();
      // No flow_name on the task means the configured default, named explicitly.
      await expect(page.getByTestId("task-flow-name")).toHaveText(`${default_flow} (default)`);
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test("a named flow set on the task is shown as-is", async ({ page, request }) => {
    const task = await createTask(request, tid("pw-flow-named"), {
      flow_name: "orc-default",
    });
    try {
      await openTask(page, task.id);
      await expect(page.getByTestId("task-flow-name")).toHaveText("orc-default");
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test("the flow picker writes flow_name on create", async ({ page, request }) => {
    const title = tid("pw-flow-picked");
    await gotoView(page, "tasks");
    await page.getByTestId("new-task-button").click();

    const dialog = page.getByRole("dialog");
    await revealFormField(page, dialog.getByTestId("task-title-input"));
    await dialog.getByTestId("task-title-input").fill(title);
    await revealFormField(page, dialog.getByTestId("new-task-flow"));
    await dialog.getByTestId("new-task-flow").click();
    await page.getByTestId("flow-option-orc-human-review").click();
    await openFinalFormStep(page);
    await dialog.getByTestId("task-submit").click();

    let created: Task | undefined;
    try {
      await expect
        .poll(
          async () => {
            const { tasks } = await apiGet<{ tasks: Task[] }>(request, "/tasks?limit=100");
            created = tasks.find((t) => t.title === title && t.flow_name === "orc-human-review");
            return created !== undefined;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      if (!created) throw new Error("Created task was not persisted");
      await page.reload();
      await openTask(page, created.id);
      await expect(page.getByTestId("task-flow-name")).toHaveText("orc-human-review");
    } finally {
      if (created) await apiDelete(request, `/tasks/${created.id}`);
    }
  });

  test("human gate: graph, ledger, and resume with a derived outcome", async ({
    page,
    request,
  }) => {
    const task = await createTask(request, tid("pw-flow-gate"));
    try {
      await apiPost(request, `/tasks/${task.id}/flow`, {
        definition: gateFlow("pw-gate"),
        start: true,
      });

      await openTask(page, task.id);
      const panel = page.getByTestId("flow-run-panel");
      await expect(panel).toHaveAttribute("data-flow-status", "running");
      await expect(page.getByTestId("flow-run-name")).toHaveText("pw-gate");
      // An inline definition has no named flow behind it, so the name is not a link.
      await expect(page.getByRole("button", { name: "pw-gate" })).toHaveCount(0);

      // The parked node is drawn as awaiting_human; the terminals are untouched.
      await expect(
        page.locator('[data-testid="flow-graph-node"][data-node-id="sign_off"]'),
      ).toHaveAttribute("data-node-state", "awaiting_human");
      await expect(
        page.locator('[data-testid="flow-graph-node"][data-node-id="shipped"]'),
      ).toHaveAttribute("data-node-state", "idle");

      // Offered outcomes come from the node's outgoing edges, not a hardcoded list.
      await page.getByTestId("flow-gate-outcome").click();
      await expect(page.getByRole("option")).toHaveCount(2);
      await expect(page.getByRole("option", { name: "ship_it", exact: true })).toBeVisible();
      await expect(page.getByRole("option", { name: "send_back", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      await pickOutcome(page, "send_back");
      await page.getByTestId("flow-gate-comment").fill("not ready, sending it back");
      await page.getByTestId("flow-gate-submit").click();

      // The graph reached the sent_back terminal, so the run is done and the task
      // took the terminal's status.
      await expect
        .poll(
          async () => {
            const run = await apiGet<FlowRunResponse>(request, `/tasks/${task.id}/flow`);
            return run.status;
          },
          { timeout: 15_000 },
        )
        .toBe("completed");

      await expect(panel).toHaveAttribute("data-flow-status", "completed");
      await expect(page.getByTestId("flow-gate-form")).toHaveCount(0);
      await expect(page.getByTestId("flow-halt-button")).toHaveCount(0);

      const ledgerRow = page.locator('[data-testid="flow-ledger-row"][data-node-id="sign_off"]');
      await expect(ledgerRow).toHaveAttribute("data-node-outcome", "send_back");
      await expect(ledgerRow).toContainText("not ready, sending it back");
      await expect(
        page.locator('[data-testid="flow-ledger-row"][data-node-id="sent_back"]'),
      ).toBeVisible();

      const updated = await apiGet<Task>(request, `/tasks/${task.id}`);
      expect(updated.status).toBe("blocked");
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test("selecting a node shows the edges that leave it", async ({ page, request }) => {
    const task = await createTask(request, tid("pw-flow-select"));
    try {
      await apiPost(request, `/tasks/${task.id}/flow`, {
        definition: gateFlow("pw-gate-select"),
        start: true,
      });
      await openTask(page, task.id);

      await page.locator('[data-testid="flow-graph-node"][data-node-id="sign_off"]').click();
      const detail = page.getByTestId("flow-node-detail");
      await expect(detail).toHaveAttribute("data-node-id", "sign_off");
      await expect(detail.locator('[data-testid="flow-node-detail-edge"]')).toHaveCount(2);
      await expect(detail.locator('[data-testid="flow-node-detail-edge"]').first()).toContainText(
        "outcome ship_it",
      );
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test("halting a run from the panel stops it and reports why", async ({ page, request }) => {
    const task = await createTask(request, tid("pw-flow-halt"));
    try {
      await apiPost(request, `/tasks/${task.id}/flow`, {
        definition: gateFlow("pw-gate-halt"),
        start: true,
      });
      await openTask(page, task.id);

      await page.getByTestId("flow-halt-button").click();
      await page.getByTestId("confirm-dialog-confirm").click();

      await expect
        .poll(
          async () => {
            const run = await apiGet<FlowRunResponse>(request, `/tasks/${task.id}/flow`);
            return run.status;
          },
          { timeout: 15_000 },
        )
        .toBe("cancelled");

      await expect(page.getByTestId("flow-run-panel")).toHaveAttribute(
        "data-flow-status",
        "cancelled",
      );
      await expect(page.getByTestId("flow-halt-reason")).toContainText("web dashboard");
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });

  test("a gate with no derivable outcomes asks for one, and a tripped rail is reported", async ({
    page,
    request,
  }) => {
    const task = await createTask(request, tid("pw-flow-rail"));
    try {
      await apiPost(request, `/tasks/${task.id}/flow`, {
        definition: deadEndFlow("pw-gate-deadend"),
        start: true,
      });
      await openTask(page, task.id);

      // No edge routes on an outcome, so there is no menu to offer.
      await expect(page.getByTestId("flow-gate-outcome")).toHaveCount(0);
      await page.getByTestId("flow-gate-outcome-input").fill("ship_it");
      await page.getByTestId("flow-gate-submit").click();

      // Nothing matched, so the engine halted the run instead of guessing.
      await expect
        .poll(
          async () => {
            const run = await apiGet<FlowRunResponse>(request, `/tasks/${task.id}/flow`);
            return run.status;
          },
          { timeout: 15_000 },
        )
        .toBe("halted");

      const banner = page.getByTestId("flow-halt-reason");
      await expect(banner).toBeVisible();
      await expect(banner).toHaveAttribute("data-halt-reason", /^no_matching_edge/);
      await expect(banner).toContainText("nothing to route to");
      await expect(page.getByTestId("flow-run-panel")).toHaveAttribute(
        "data-flow-status",
        "halted",
      );

      // The flow's halt_task_status hands the task to a human.
      const updated = await apiGet<Task>(request, `/tasks/${task.id}`);
      expect(updated.status).toBe("paused");
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });
});

test.describe("Task flow from the new task dialog", () => {
  test("create and start runs the agent step, parks on approval, and finishes on approve", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const scope = mkdtempSync(join(tmpdir(), "orc-task-flow-e2e-"));
    const flow = tid("pw-agent-approve");
    const title = tid("pw-agent-task");
    let projectId = "";
    let taskId = "";
    try {
      const project = await apiPost<{ id: string; name: string }>(request, "/projects", {
        name: tid("pw-flow-project"),
        scope,
      });
      projectId = project.id;
      await apiPost(request, "/flows", {
        definition: {
          name: flow,
          entry: "work",
          nodes: {
            work: {
              kind: "agent",
              prompt: "Draft the change and report back.",
              outcomes: ["submitted"],
            },
            approve: { kind: "human", prompt: "Approve the draft.", task_status: "review" },
            shipped: { kind: "terminal", task_status: "done" },
          },
          edges: [
            { from: "work", to: "approve", when: { outcome: "submitted" } },
            { from: "approve", to: "shipped", when: { outcome: "approved" }, label: "approve" },
          ],
        },
      });

      await gotoView(page, "tasks");
      await page.getByTestId("new-task-button").click();
      const dialog = page.getByRole("dialog");
      await revealFormField(page, dialog.getByTestId("task-title-input"));
      await dialog.getByTestId("task-title-input").fill(title);
      await revealFormField(page, dialog.getByTestId("new-task-project"));
      await dialog.getByTestId("new-task-project").click();
      await page.getByRole("option", { name: project.name, exact: true }).click();
      await revealFormField(page, dialog.getByTestId("new-task-backend"));
      await dialog.getByTestId("new-task-backend").click();
      await page.getByRole("option", { name: /^goal-fixture/ }).click();
      await revealFormField(page, dialog.getByTestId("new-task-flow"));
      await dialog.getByTestId("new-task-flow").click();
      await page.getByTestId(`flow-option-${flow}`).click();
      await openFinalFormStep(page);
      const started = page.waitForResponse(
        (response) =>
          /\/api\/tasks\/[^/]+\/flow$/.test(response.url()) &&
          response.request().method() === "POST",
      );
      await page.getByTestId("task-create-start").click();
      expect((await started).ok()).toBe(true);

      await expect
        .poll(
          async () => {
            const { tasks } = await apiGet<{ tasks: Task[] }>(request, "/tasks?limit=100");
            taskId = tasks.find((t) => t.title === title)?.id ?? "";
            return taskId;
          },
          { timeout: 10_000 },
        )
        .not.toBe("");

      await openTask(page, taskId);
      const workRow = page.locator('[data-testid="flow-ledger-row"][data-node-id="work"]');
      await expect(workRow).toHaveAttribute("data-node-status", "succeeded", { timeout: 30_000 });
      await expect(workRow).toHaveAttribute("data-node-outcome", "submitted");
      const session = workRow.getByTestId("flow-ledger-session-link");
      await expect(session).toBeVisible();
      await page.locator('[data-testid="flow-graph-node"][data-node-id="work"]').click();
      await expect(page.getByTestId("flow-step-session")).toHaveAttribute(
        "href",
        (await session.getAttribute("href")) ?? "missing",
      );
      await expect(page.getByTestId("flow-gate-form")).toBeVisible();
      await expect(
        page.locator('[data-testid="flow-graph-node"][data-node-id="approve"]'),
      ).toHaveAttribute("data-node-state", "awaiting_human");

      await page.getByTestId("flow-gate-submit").click();

      await expect(page.getByTestId("flow-run-panel")).toHaveAttribute(
        "data-flow-status",
        "completed",
        { timeout: 15_000 },
      );
      await expect(
        page.locator('[data-testid="flow-ledger-row"][data-node-id="approve"]'),
      ).toHaveAttribute("data-node-outcome", "approved");
      await expect
        .poll(async () => (await apiGet<Task>(request, `/tasks/${taskId}`)).status)
        .toBe("done");
    } finally {
      if (taskId) await apiDelete(request, `/tasks/${taskId}`).catch(() => {});
      if (projectId) await apiDelete(request, `/projects/${projectId}?ttl_days=0`).catch(() => {});
      rmSync(scope, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    }
  });
});

test.describe("queued tasks on the board", () => {
  test("a queued task sits in Todo and says it is queued", async ({ page, request }) => {
    const task = await createTask(request, tid("pw-queued"));
    try {
      // `queued` is what the flow runner sets while a node waits for a worker
      // slot: pending work, not work in progress.
      await apiPatch<Task>(request, `/tasks/${task.id}`, { status: "queued" });

      await gotoView(page, "tasks");
      const card = page.locator(`[data-testid="kanban-card"][data-task-id="${task.id}"]`);
      await expect(card).toHaveAttribute("data-task-status", "queued");
      await expect(card.getByTestId("kanban-card-status")).toHaveText("queued");

      const todoColumn = page.locator('[data-testid="kanban-column"][data-column-status="todo"]');
      await expect(
        todoColumn.locator(`[data-testid="kanban-card"][data-task-id="${task.id}"]`),
      ).toBeVisible();
      await expect(
        page
          .locator('[data-testid="kanban-column"][data-column-status="doing"]')
          .locator(`[data-task-id="${task.id}"]`),
      ).toHaveCount(0);
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });
});

for (const width of [1440, 390]) {
  test(`task loop inspection follows each review at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const task = await createTask(request, "Approve both documentation passes");
    try {
      const definition = {
        name: "two-passes",
        entry: "next",
        nodes: {
          next: { kind: "gate", loop: { count: 2 } },
          review: { kind: "human", prompt: "Accept this pass?", task_status: "review" },
          done: { kind: "terminal", task_status: "done" },
        },
        edges: [
          { from: "next", to: "review", when: { outcome: "body" } },
          { from: "next", to: "done", when: { outcome: "done" } },
          { from: "review", to: "next", when: { outcome: "approve" } },
        ],
      };
      await apiPost(request, `/tasks/${task.id}/flow`, { definition, start: true });
      await openTask(page, task.id);
      const panel = page.getByTestId("flow-run-panel");
      await expect(panel.getByTestId("loop-toggle")).toContainText("0/2 completed");
      await pickOutcome(page, "approve");
      await page.getByTestId("flow-gate-submit").click();
      await expect(panel.getByTestId("loop-toggle")).toContainText("1/2 completed");
      await panel.getByTestId("flow-expand").click();
      const dialog = page.getByTestId("flow-fullscreen");
      await dialog.getByTestId("loop-toggle").click();
      await dialog.getByTestId("loop-visit").first().click();
      await expect(dialog.getByTestId("flow-step-inspector")).toContainText("Visit 1");
      await expect(dialog.getByTestId("flow-step-inspector")).toContainText("approve");
      await captureLedger(page, `loop-task-${width}`);
      await dialog.getByTestId("flow-collapse").click();
      await pickOutcome(page, "approve");
      await page.getByTestId("flow-gate-submit").click();
      await expect(panel.getByTestId("loop-toggle")).toContainText("2/2 completed");
    } finally {
      await apiDelete(request, `/tasks/${task.id}`);
    }
  });
}

test("nested loop inspection counts outer passes independently of inner visits", async ({
  page,
  request,
}) => {
  const task = await createTask(request, "Verify repeated review");
  try {
    const definition = {
      name: "two-rounds",
      entry: "round",
      nodes: {
        round: { kind: "gate", loop: { count: 2 } },
        each: { kind: "gate", loop: { count: 1 } },
        review: { kind: "human", prompt: "Accept this pass?", task_status: "review" },
        done: { kind: "terminal", task_status: "done" },
      },
      edges: [
        { from: "round", to: "each", when: { outcome: "body" } },
        { from: "round", to: "done", when: { outcome: "done" } },
        { from: "each", to: "review", when: { outcome: "body" } },
        { from: "each", to: "round", when: { outcome: "done" } },
        { from: "review", to: "each", when: { outcome: "approve" } },
      ],
    };
    await apiPost(request, `/tasks/${task.id}/flow`, { definition, start: true });
    await openTask(page, task.id);
    const outer = page.getByTestId("loop-toggle").filter({ hasText: "round" });
    await expect(outer).toContainText("1 pending");
    await pickOutcome(page, "approve");
    await page.getByTestId("flow-gate-submit").click();
    await expect(outer).toContainText("1/2 completed");
    await expect(outer).not.toContainText("pending");
    await expect(page.getByTestId("loop-toggle").filter({ hasText: "each" })).toHaveCount(2);
  } finally {
    await apiDelete(request, `/tasks/${task.id}`);
  }
});
