import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import type { FactoryRun } from "@orcai/core/factory";
import { expect, type Frame, type Page, type Request, test } from "@playwright/test";
import { CHAT_DASHBOARD_HTML } from "../fixtures/chat-dashboard";
import { chatUiGalleryMessage } from "../fixtures/chat-ui-gallery";
import { API_SECRET, apiDelete, apiGet, apiPost, tid, toggleThemeInPlace } from "./_helpers";
import {
  checkHtmlKit,
  checkHtmlKitElements,
  HTML_KIT_COMPONENT_EXAMPLE,
  HTML_KIT_EXAMPLE,
} from "./_html-kit";

const THREAD = "60000000-0000-4000-8000-000000000001";
const stamp = "2026-10-30T10:00:00.000Z";
// A host the app never uses: a request to it can only come from a frame that escaped.
const PROBE_ORIGIN = "http://probe.orc.test";

/** Every probe request is blocked by CSP before it reaches the network, so a hit is a failure. */
async function probeRequests(page: Page) {
  const hits: string[] = [];
  await page.route(`${PROBE_ORIGIN}/**`, (route) => {
    hits.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Probe</title><p>probe reached</p>",
    });
  });
  return hits;
}

/**
 * Runs inside a sandboxed frame. CSP violations prove the browser refused the request,
 * which a closed port or a CORS failure alone cannot prove.
 */
async function isolationProbe(frame: Frame) {
  return frame.evaluate(async () => {
    const violations: string[] = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      violations.push(event.violatedDirective),
    );
    let parentBlocked = false;
    let storageBlocked = false;
    let networkBlocked = false;
    let popupBlocked = false;
    try {
      void parent.document.body;
    } catch {
      parentBlocked = true;
    }
    try {
      void localStorage.length;
    } catch {
      storageBlocked = true;
    }
    try {
      await fetch("http://probe.orc.test/probe-fetch");
    } catch {
      networkBlocked = true;
    }
    const image = new Image();
    image.src = "http://probe.orc.test/probe-image.png";
    document.body.append(image);
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "http://probe.orc.test/probe-form";
    document.body.append(form);
    form.submit();
    try {
      popupBlocked = window.open("http://probe.orc.test/probe-window") === null;
    } catch {
      popupBlocked = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    return {
      parentBlocked,
      storageBlocked,
      networkBlocked,
      popupBlocked,
      bridgeAbsent: !("orc" in window),
      origin: location.origin,
      violations,
    };
  });
}

/** The same probe URL leaves the page when the app asks, so the hook above is live. */
async function controlProbe(page: Page, hits: string[]) {
  await page.evaluate(() => fetch("http://probe.orc.test/probe-control").catch(() => {}));
  await expect.poll(() => hits.filter((url) => url.endsWith("/probe-control")).length).toBe(1);
}

const task = {
  id: "t1",
  project_id: "p1",
  title: "Render ORC components in chat",
  body: "Agents answer with live components.",
  status: "doing",
  priority: "high",
  progress: 40,
  due_at: null,
  tags: null,
  author: "human",
  claimed_by: null,
  claim_expires_at: null,
  skill_name: null,
  required_review: false,
  agent_backend: null,
  max_review_rounds: 0,
  created_at: stamp,
  updated_at: stamp,
};
const job = {
  id: "j1",
  project_id: "p1",
  name: "Nightly sync",
  description: "Syncs sessions.",
  command: "orc sync",
  trigger_type: "cron",
  cron_expr: "0 2 * * *",
  enabled: true,
  timeout_secs: 60,
  max_retries: 0,
  overlap: "skip",
  notify_on: "never",
  run_count: 12,
  last_run_at: stamp,
  next_run_at: stamp,
  created_at: stamp,
  updated_at: stamp,
};
const project = {
  id: "p1",
  name: "orc",
  description: null,
  status: "active",
  scope: null,
  git_remote_url: null,
  tags: null,
  obsidian_path: null,
  max_workers: null,
  created_at: stamp,
  updated_at: stamp,
};

const usage = {
  latest: {
    input_tokens: 120_000,
    cached_input_tokens: 90_000,
    cache_write_tokens: null,
    recorded_at: stamp,
    may_be_cold_after: null,
  },
  totals: null,
  output_tokens: null,
  requests: null,
  compactions: null,
  timeline: null,
};

const spec = {
  root: "main",
  elements: {
    main: { type: "Stack", children: ["task", "job", "list", "done"] },
    task: { type: "Task", props: { id: "t1" } },
    job: { type: "Job", props: { id: "j1" } },
    list: { type: "TaskList", props: { projectId: "p1", limit: 5 } },
    done: {
      type: "Button",
      props: { label: "Mark done", variant: "primary" },
      on: { press: { action: "task.update", params: { id: "t1", status: "done" } } },
    },
  },
};

const content = [
  "Here is the component:",
  "```orc-ui",
  JSON.stringify(spec, null, 2),
  "```",
  "And text after it.",
  "```orc-ui",
  '{"root": "broken"',
  "```",
].join("\n");

const artifactSpec = {
  root: "artifact",
  elements: { artifact: { type: "Scratchpad", props: { id: "s1" } } },
};

for (const width of [1280, 390]) {
  test(`HTML kit component tags work in chat at ${width}px`, async ({ page }, info) => {
    await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(artifactSpec)}\n\`\`\``);
    await page.route("**/api/scratchpads/s1", (route) =>
      route.fulfill({
        json: {
          id: "s1",
          title: "Kit components",
          kind: "html",
          content: HTML_KIT_COMPONENT_EXAMPLE,
          tags: [],
          updated_at: stamp,
        },
      }),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    await checkHtmlKitElements(page, "chat-ui-scratchpad-html", info);
  });

  test(`HTML kit chat tabs and theme follow the dashboard at ${width}px`, async ({
    page,
  }, info) => {
    await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(artifactSpec)}\n\`\`\``);
    await page.route("**/api/scratchpads/s1", (route) =>
      route.fulfill({
        json: {
          id: "s1",
          title: "Kit example",
          kind: "html",
          content: HTML_KIT_EXAMPLE,
          tags: [],
          updated_at: stamp,
        },
      }),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    await checkHtmlKit(page, "chat-ui-scratchpad-html", info);
  });
}

test("@sanity task flow preview reads the task graph and the active run ledger", async ({
  page,
  request,
}, testInfo) => {
  const { id: projectId } = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("preview-task-flow"),
  });
  try {
    const { id: taskId } = await apiPost<{ id: string }>(request, "/tasks", {
      title: "Compare the baseline",
      project_id: projectId,
      status: "todo",
      priority: "normal",
    });
    const nodes = {
      baseline: { kind: "human", prompt: "Record the baseline." },
      coach: { kind: "human", prompt: "Review the proposed changes." },
      apply: { kind: "human", prompt: "Confirm the changes." },
      measure: { kind: "command", command: "echo score=42", metric_pattern: "score=([0-9]+)" },
      decide: { kind: "human", prompt: "Keep or discard the change." },
      not_kept: { kind: "terminal", task_status: "done" },
    };
    const route = `/tasks/${taskId}/flow`;
    const { flow_run_id: runId } = await apiPost<{ flow_run_id: string }>(request, route, {
      start: true,
      definition: {
        name: "kaop-local-demo",
        entry: "baseline",
        nodes,
        edges: [
          { from: "baseline", to: "coach", when: { outcome: "passed" } },
          { from: "coach", to: "apply", when: { outcome: "prescribed" } },
          { from: "apply", to: "measure", when: { outcome: "applied" } },
          { from: "measure", to: "decide", when: { outcome: "passed" } },
          { from: "decide", to: "not_kept", when: { outcome: "discard" } },
        ],
      },
    });
    const spec = {
      root: "main",
      elements: {
        main: { type: "Stack", children: ["task"] },
        task: { type: "FlowPreview", props: { taskId } },
      },
    };
    await mockApi(
      page,
      [],
      `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
      "Show the task flow.",
      projectId,
    );
    await page.setViewportSize({ width: 390, height: 900 });
    await page.route(`**/api/sessions/live/${THREAD}/artifacts`, (route) =>
      route.fulfill({
        json: {
          chat_thread_id: THREAD,
          tasks: [],
          scratchpads: [],
          github_pulls: [],
          github_issues: [],
        },
      }),
    );
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const panel = page.getByTestId("task-run-progress");
    const step = (id: string) =>
      panel.getByTestId("flow-progress-step").and(page.locator(`[data-node-id="${id}"]`));
    await expect(panel).toHaveAttribute("data-flow-status", "running");
    await expect(panel).toContainText("kaop-local-demo");
    await expect(page.getByTestId("flow-run-panel")).toHaveCount(0);
    for (const [node, outcome, summary] of [
      ["baseline", "passed", "Baseline recorded"],
      ["coach", "prescribed", "Change reviewed"],
      ["apply", "applied", "Change prepared"],
      ["decide", "discard", "No improvement"],
    ]) {
      await expect(step(node)).toHaveAttribute("aria-current", "step");
      if (node === "apply") {
        await panel.scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath("compact-phone.png") });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
        await page.getByTestId("inventory-grouped").click();
        await page.getByTestId("session-inspector-flows-toggle").click();
        await expect(page.getByTestId("session-inspector-flows")).toContainText("kaop-local-demo");
        await page.screenshot({ path: testInfo.outputPath("compact-desktop.png") });
      }
      await apiPost(request, `${route}/resume`, { outcome, summary });
      await expect(step(node)).toHaveAttribute("data-node-status", "succeeded");
    }
    await expect(panel).toHaveAttribute("data-flow-status", "completed");
    for (const id of Object.keys(nodes)) await expect(step(id)).toBeVisible();
    const href = `/flows/tasks/${taskId}/runs/${runId}`;
    await expect(page.getByTestId("session-inspector-flows").getByRole("link")).toHaveAttribute(
      "href",
      href,
    );
    await panel.getByTestId("task-open-run").click();
    await expect(page).toHaveURL(new RegExp(href));
    const full = page.getByTestId("flow-run-panel");
    await expect(full.getByTestId("flow-run-metrics")).toContainText("measure 42");
    await expect(full.getByTestId("flow-ledger-row")).toHaveCount(6);
    await expect(full).toContainText("Baseline recorded");
    await expect(full).toContainText("No improvement");
    const invalid = { root: "run", elements: { run: { type: "FlowPreview", props: { runId } } } };
    await mockApi(
      page,
      [],
      `\`\`\`orc-ui\n${JSON.stringify(invalid)}\n\`\`\``,
      "Check the run ID.",
      projectId,
    );
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    await expect(page.getByTestId("chat-ui-block").getByRole("alert")).toContainText(
      `No Assistant factory run ${runId}. Use taskId`,
    );
  } finally {
    await apiDelete(request, `/projects/${projectId}?ttl_days=0`);
  }
});

for (const width of [1440, 390, 320]) {
  test(`HTML dashboard is interactive and isolated at ${width}px`, async ({ page }, testInfo) => {
    await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(artifactSpec)}\n\`\`\``);
    await page.route("**/api/scratchpads/s1", (route) =>
      route.fulfill({
        json: {
          id: "s1",
          title: "Dataset dashboard",
          kind: "html",
          content: CHAT_DASHBOARD_HTML,
          tags: [],
          updated_at: stamp,
        },
      }),
    );
    await page.setViewportSize({ width, height: 900 });
    const probes = await probeRequests(page);
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const panel = page.getByTestId("chat-ui-scratchpad");
    const frame = page.frameLocator('[data-testid="chat-ui-scratchpad-html"]');
    await expect(frame.getByRole("img", { name: "Quarterly revenue chart" })).toBeVisible();
    await frame.getByRole("button", { name: "Show orders" }).click();
    await expect(frame.getByRole("img", { name: "Quarterly orders chart" })).toBeVisible();
    const iframe = page.getByTestId("chat-ui-scratchpad-html");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    await expect(panel).toContainText("Scratchpad");
    await expect(panel.getByRole("link", { name: "Scratchpad: Dataset dashboard" })).toBeVisible();
    const contentFrame = await (await iframe.elementHandle())?.contentFrame();
    if (!contentFrame) throw new Error("Dashboard frame missing");
    const isolation = await isolationProbe(contentFrame);
    expect(isolation).toMatchObject({
      parentBlocked: true,
      storageBlocked: true,
      networkBlocked: true,
      popupBlocked: true,
      bridgeAbsent: true,
      origin: "null",
    });
    expect(isolation.violations).toEqual(expect.arrayContaining(["connect-src", "img-src"]));
    expect(probes).toEqual([]);
    await controlProbe(page, probes);
    await panel.getByTestId("chat-ui-fullscreen").click();
    const dialog = page.getByTestId("chat-ui-fullscreen-dialog");
    await expect(dialog).toBeVisible();
    await expect(frame.getByRole("heading", { name: "Dataset dashboard" })).toBeVisible();
    const scroller = dialog.getByTestId("chat-ui-fullscreen-content");
    expect(
      await scroller.evaluate((element) => element.scrollHeight <= element.clientHeight + 1),
    ).toBe(true);
    const frameBox = await iframe.boundingBox();
    const scrollerBox = await scroller.boundingBox();
    expect(frameBox?.height ?? 0).toBeGreaterThan((scrollerBox?.height ?? 0) * 0.5);
    await page.screenshot({ path: testInfo.outputPath(`dashboard-fullscreen-${width}.png`) });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(frame.getByRole("heading", { name: "Dataset dashboard" })).toBeVisible();
  });
}

test("scratchpad diagram renders as an isolated image and invalid content stays contained", async ({
  page,
}) => {
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(artifactSpec)}\n\`\`\``);
  const content = JSON.stringify({
    type: "excalidraw",
    elements: [
      {
        id: "box",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        strokeColor: "#25262a",
        backgroundColor: "#8ab4f8",
        fillStyle: "solid",
      },
    ],
    appState: {},
    files: {},
  });
  await page.route("**/api/scratchpads/s1", (route) =>
    route.fulfill({
      json: {
        id: "s1",
        title: "Dataset pipeline",
        kind: "diagram",
        content,
        tags: [],
        updated_at: stamp,
      },
    }),
  );
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const image = page.getByTestId("chat-ui-scratchpad-diagram");
  await expect(image).toBeVisible();
  expect(
    await image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0),
  ).toBe(true);
  await page.route("**/api/scratchpads/s1", (route) =>
    route.fulfill({
      json: {
        id: "s1",
        title: "Broken diagram",
        kind: "diagram",
        content: "invalid",
        tags: [],
        updated_at: stamp,
      },
    }),
  );
  await page.reload();
  await expect(page.getByTestId("chat-ui-scratchpad").getByRole("alert")).toContainText(
    "Diagram preview unavailable",
  );
  await expect(page.getByTestId("chat-input")).toBeVisible();
});

async function mockApi(
  page: Page,
  requests: Request[],
  messageContent = content,
  userContent = "show me",
  liveProjectId?: string,
) {
  // Registered first so the chat routes below take precedence.
  await page.route("**/api/**", (route) => {
    if (liveProjectId) return route.fallback();
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^.*\/api/, "");
    const method = request.method();
    if (method !== "GET") requests.push(request);
    if (path === `/sessions/live/${THREAD}/ui-actions`) return route.fulfill({ json: {} });
    if (path === "/tasks/t1" && method === "GET") return route.fulfill({ json: task });
    if (path === "/tasks/t1" && method === "PATCH")
      return route.fulfill({ json: { ...task, ...request.postDataJSON() } });
    if (path === "/tasks") return route.fulfill({ json: { tasks: [task], total: 3 } });
    if (path === "/jobs/j1") return route.fulfill({ json: job });
    if (path === "/jobs/j1/trigger") return route.fulfill({ json: { run_id: "r1" } });
    if (path === "/projects/p1") return route.fulfill({ json: project });
    if (path === "/projects/p1/summary")
      return route.fulfill({
        json: { project, tasks: { total: 1, by_status: { doing: 1 } }, jobs: 1, memories: 1 },
      });
    if (path === "/projects") return route.fulfill({ json: { projects: [project], total: 1 } });
    if (path === "/jobs") return route.fulfill({ json: { jobs: [job], total: 1 } });
    if (path === "/sessions/live/s1/cache") return route.fulfill({ json: usage });
    if (path === "/sessions/live")
      return route.fulfill({
        json: {
          sessions: [
            {
              id: "s1",
              name: "Demo agent session",
              agent: "codex",
              status: "idle",
              last_activity_at: stamp,
            },
          ],
          total: 1,
        },
      });
    if (path === "/memories/demo")
      return route.fulfill({
        json: {
          project_id: "p1",
          name: "demo",
          description: "Gallery memory",
          content: "Example saved fact",
          priority: 50,
          updated_at: stamp,
        },
      });
    if (path === "/scratchpads/s1")
      return route.fulfill({
        json: {
          id: "s1",
          title: "Gallery scratchpad",
          kind: "doc",
          content: "Example document content.",
          tags: ["demo"],
          updated_at: stamp,
        },
      });
    return route.fallback();
  });
  const now = Date.now();
  const thread: ChatThread = {
    id: THREAD,
    title: liveProjectId ? "Release review" : "UI fixture",
    ...(liveProjectId ? { projectId: liveProjectId } : {}),
    updatedAt: now,
    config: ChatSettingsSchema.parse({ agent: "codex" }),
    cwd: liveProjectId ? "/checkout" : "/fixture",
    host: null,
    runtimeId: null,
    sourceId: null,
    backend: "codex-cli",
    messages: [
      { id: "q", role: "user", content: userContent, timestamp: now - 1 },
      { id: "a", role: "assistant", content: messageContent, timestamp: now },
    ],
  };
  await page.addInitScript(
    ({ secret, id }) => {
      // This also runs inside sandboxed chat-ui frames, where storage is unreachable.
      try {
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
        localStorage.setItem("orc_chat_tabs", JSON.stringify({ threads: [id], active: id }));
      } catch {
        /* opaque-origin frame */
      }
    },
    { secret: API_SECRET, id: THREAD },
  );
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.fulfill({
      json: { threads: [{ id: THREAD, title: thread.title, updatedAt: now, running: false }] },
    }),
  );
  await page.route(`**/api/chat/threads/${THREAD}{,?window=tail*}`, (route) =>
    route.fulfill({ json: thread }),
  );
  await page.route(`**/api/chat/threads/${THREAD}/live`, (route) => route.fulfill({ status: 204 }));
}

for (const [width, theme] of [
  [1440, "dark"],
  [1440, "light"],
  [390, "dark"],
] as const) {
  test(`factory preview, task budget and approval at ${width}px in ${theme}`, async ({
    page,
    request,
  }, info) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript((value) => localStorage.setItem("orc_theme", value), theme);
    const { id: project_id } = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("checkout"),
    });
    let taskId = "";
    let jobId = "";
    const screenshot = async (state: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      const file = `factory-${state}-${width}-${theme}.png`;
      await page.screenshot({
        path: process.env.ORC_SCREENSHOT_DIR
          ? `${process.env.ORC_SCREENSHOT_DIR}/${file}`
          : info.outputPath(file),
      });
    };
    try {
      const definition = {
        name: "release-review",
        description: "Check the release notes before publishing the changelog.",
        entry: "review",
        limits: { execution_timeout_secs: 900, max_tokens: 3000 },
        nodes: {
          review: {
            kind: "human",
            prompt: "Are the release notes ready to publish?",
            task_status: "review",
          },
          publish: { kind: "terminal", task_status: "done" },
          revise: { kind: "terminal", task_status: "blocked" },
        },
        edges: [
          { from: "review", to: "publish", when: { outcome: "approve" } },
          { from: "review", to: "revise", when: { outcome: "request_changes" } },
        ],
      };
      const draft = await apiPost<{ id: string; flow_id: string; errors: string[] }>(
        request,
        "/factory/drafts",
        { project_id, definition },
      );
      expect(draft.errors).toEqual([]);
      const spec = {
        root: "preview",
        elements: { preview: { type: "FlowPreview", props: { draftId: draft.id } } },
      };
      await mockApi(
        page,
        [],
        `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
        "Draft a release review with a human sign-off.",
        project_id,
      );
      await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
      const preview = page.getByTestId("flow-preview");
      await expect(preview).toContainText(definition.name);
      const help = page.getByTestId("flow-draft-help");
      if (width === 390) await help.click();
      else {
        await help.hover();
        await expect(page.getByTestId("flow-draft-help-content")).toBeVisible();
        await page.mouse.move(0, 0);
        await help.focus();
      }
      await expect(page.getByTestId("flow-draft-help-content")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("flow-draft-help-content")).toBeHidden();
      await help.blur();
      await preview.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await screenshot("draft");
      await page.locator('[data-testid="flow-graph-node"][data-node-id="revise"]').click();
      await expect(page.getByTestId("flow-inspect-step")).toContainText("revise");
      await page.getByTestId("flow-simulate").click();
      await page.getByTestId("flow-simulate-outcome").filter({ hasText: "approve" }).click();
      await expect(page.getByTestId("flow-simulation-path")).toContainText("publish");
      await page.getByTestId("flow-simulation-reset").click();
      await page
        .getByTestId("flow-simulate-outcome")
        .filter({ hasText: "request_changes" })
        .click();
      await expect(page.getByTestId("flow-simulation-path")).toContainText("revise");
      await page.getByTestId("flow-save").click();
      await expect(page.getByTestId("flow-saved")).toContainText("Saved v1");
      expect(
        (await apiGet<{ runs: unknown[] }>(request, `/factory/runs?project_id=${project_id}`)).runs,
      ).toEqual([]);
      taskId = (
        await apiPost<{ id: string }>(request, "/tasks", {
          title: "Publish December changelog",
          project_id,
          status: "todo",
          priority: "normal",
        })
      ).id;
      await page.goto(`/tasks/${taskId}`);
      await page.getByTestId("task-launch").locator("summary").click();
      await page.getByTestId("task-factory-select").selectOption(draft.flow_id);
      await expect(page.getByTestId("task-budget-time")).toHaveValue("900");
      await page.getByTestId("task-budget-time").fill("0");
      await expect(page.getByTestId("task-factory-start")).toBeDisabled();
      await page.getByTestId("task-budget-time").fill("600");
      await page.getByTestId("task-budget-tokens").fill("1200");
      await page.getByTestId("task-factory-start").scrollIntoViewIfNeeded();
      await screenshot("budget");
      await page.getByTestId("task-factory-start").click();
      await page.getByTestId("confirm-dialog-confirm").click();
      await expect(page.getByTestId("task-factory-run")).toContainText("review");
      await expect(page.getByTestId("task-flow-name")).toContainText(definition.name);
      await page.getByTestId("task-factory-run").click();
      await expect(page.getByTestId("factory-budget")).toContainText("1,200");
      await expect(page.getByTestId("factory-stage-detail")).toContainText("waiting");
      await expect(page.getByTestId("factory-stage-detail")).toContainText(
        definition.nodes.review.prompt,
      );
      await screenshot("approval");
      await page.getByTestId("factory-outcome").selectOption("approve");
      await page.getByTestId("factory-answer").click();
      await page.getByTestId("confirm-dialog-confirm").click();
      await expect(page.getByTestId("factory-status")).toHaveText("completed");
      await expect(page.getByTestId("factory-decision")).toHaveCount(0);
      const run = await apiPost<{ id: string }>(request, "/factory/runs", {
        flow_id: draft.flow_id,
        project_id,
        key: tid("sample"),
      });
      await page.goto(`/flows/runs/${run.id}`);
      await page.getByTestId("factory-cancel").click();
      await page.getByTestId("confirm-dialog-confirm").click();
      await expect(page.getByTestId("factory-status")).toHaveText("cancelled");
      await expect(page.getByTestId("factory-decision")).toHaveCount(0);
      await page.goto("/jobs");
      await page.getByTestId("new-job-button").click();
      const name = tid("release-on-merge");
      await page.getByTestId("job-name-input").fill(name);
      await page.getByTestId("job-trigger-type").selectOption("webhook");
      await page.getByTestId("form-step-destination").click();
      await page.getByTestId("job-project-select").selectOption(project_id);
      await page.getByTestId("job-action-type").selectOption("flow");
      await page.getByTestId("job-flow-id").selectOption(draft.flow_id);
      await page.getByTestId("job-flow-event").fill("deployed");
      await page.getByTestId("job-flow-correlation").fill("deployment.id");
      await screenshot("trigger");
      await page.getByTestId("form-step-trigger").click();
      const pickup = theme === "light" || width === 390;
      await page.getByTestId("job-trigger-type").selectOption(pickup ? "task" : "manual");
      if (pickup) {
        await page.getByTestId("form-step-destination").click();
        await expect(page.getByTestId("job-action-type")).toBeDisabled();
        await expect(page.getByTestId("job-flow-event")).toHaveCount(0);
      }
      await page.getByTestId("form-step-settings").click();
      await page.getByTestId("job-submit").click();
      await expect(page.getByTestId("form-dialog")).toHaveCount(0);
      const { jobs } = await apiGet<{
        jobs: { id: string; name: string; action: unknown; trigger_type: string }[];
      }>(request, "/jobs");
      const saved = jobs.find((j) => j.name === name);
      jobId = saved?.id ?? "";
      expect(saved?.action).toEqual({ type: "flow", flow_id: draft.flow_id });
      expect(saved?.trigger_type).toEqual(pickup ? "task" : "manual");
      const row = page
        .locator(`[data-testid="job-row"][data-job-id="${jobId}"]`)
        .filter({ visible: true });
      await expect(row).toBeVisible();
      await expect(row.getByTestId("job-trigger")).toHaveCount(pickup ? 0 : 1);
    } finally {
      if (jobId) await apiDelete(request, `/jobs/${jobId}`);
      if (taskId) await apiDelete(request, `/tasks/${taskId}`);
      await apiDelete(request, `/projects/${project_id}?ttl_days=0`);
    }
  });
}

test("factory preview blocks invalid and stale saves and links a frozen run", async ({
  page,
  request,
}) => {
  const { id: project_id } = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("docs"),
  });
  try {
    const definition = {
      name: "notes-review",
      entry: "review",
      nodes: { review: { kind: "human", prompt: "Review changelog" }, done: { kind: "terminal" } },
      edges: [{ from: "review", to: "done", when: { outcome: "request_changes" } }],
    };
    const draft = (data: object) =>
      apiPost<{ id: string; flow_id: string }>(request, "/factory/drafts", { project_id, ...data });
    const save = (id: string) => apiPost(request, `/factory/drafts/${id}/save`, {});
    const base = await draft({ definition });
    await save(base.id);
    const run = await apiPost<FactoryRun>(request, "/factory/runs", {
      flow_id: base.flow_id,
      project_id,
      key: tid("link"),
    });
    const revision = { flow_id: base.flow_id, revision: 1 };
    const stale = await draft({
      ...revision,
      definition: { ...definition, description: "First change" },
    });
    const other = await draft({
      ...revision,
      definition: { ...definition, description: "Concurrent edit" },
    });
    const invalid = await draft({
      definition: {
        ...definition,
        name: "notes-proof",
        nodes: { ...definition.nodes, review: { kind: "job", job_id: "missing" } },
      },
    });
    const spec = {
      root: "main",
      elements: {
        main: { type: "Stack", children: ["draft", "invalid", "run"] },
        draft: { type: "FlowPreview", props: { draftId: stale.id } },
        invalid: { type: "FlowPreview", props: { draftId: invalid.id } },
        run: { type: "FlowPreview", props: { runId: run.id } },
      },
    };
    await mockApi(
      page,
      [],
      `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
      "Check the updated draft and pending run.",
      project_id,
    );
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    await expect(page.getByTestId("flow-draft-errors")).toContainText("script job");
    await expect(page.getByTestId("flow-save").nth(1)).toBeDisabled();
    await expect(page.getByTestId("flow-simulate").nth(1)).toBeDisabled();
    await save(other.id);
    await page.getByTestId("flow-save").first().click();
    await expect(page.getByTestId("flow-preview").first()).toContainText("stale");
    await expect(page.getByTestId("factory-run")).toContainText("v1");
    const observer = await page.context().newPage();
    await mockApi(
      observer,
      [],
      `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
      "Watch the run.",
      project_id,
    );
    await observer.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const progress = observer.getByTestId("factory-run");
    await expect(progress).toHaveAttribute("data-flow-status", "running");
    await page.getByTestId("factory-open-run").click();
    await expect(page).toHaveURL(new RegExp(`/flows/runs/${run.id}`));
    await page.goto(`/notifications?request=${run.steps[0].child_id}`);
    await page
      .getByTestId(`attention-request-${run.steps[0].child_id}`)
      .getByTestId("attention-open-flow")
      .click();
    await expect(page).toHaveURL(new RegExp(`/flows/runs/${run.id}\\?step=${run.steps[0].id}`));
    const graphObserver = await page.context().newPage();
    await graphObserver.goto(`/flows/runs/${run.id}`);
    await graphObserver.getByTestId("flow-expand").click();
    const nodes = graphObserver.getByTestId("flow-fullscreen").getByTestId("flow-graph-node");
    await expect(nodes.filter({ hasText: "review" })).toHaveAttribute(
      "data-node-state",
      "awaiting_human",
    );
    await page.getByTestId("factory-outcome").selectOption("request_changes");
    await page.getByTestId("factory-answer").click();
    await page.getByTestId("confirm-dialog-confirm").click();
    await expect(page.getByTestId("factory-status")).toHaveText("completed");
    await expect(progress).toHaveAttribute("data-flow-status", "completed");
    await expect(progress).toContainText("Changes requested");
    await expect(nodes.filter({ hasText: "review" })).toHaveAttribute(
      "data-node-state",
      "succeeded",
    );
    await expect(nodes.filter({ hasText: "done" })).toHaveAttribute("data-node-state", "succeeded");
    await graphObserver.close();
    await observer.close();
    await page.goto(`/flows/runs/${run.id}?step=${run.steps[0].id}`);
    await expect(page.getByTestId("factory-stage-detail")).toContainText("request_changes");
  } finally {
    await apiDelete(request, `/projects/${project_id}?ttl_days=0`);
  }
});

for (const width of [1440, 390, 320]) {
  test(`all catalog components render in chat at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await mockApi(
      page,
      [],
      chatUiGalleryMessage({ task: "t1", job: "j1", project: "p1", pad: "s1", session: "s1" }),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const block = page.getByTestId("chat-ui-block");
    for (const id of [
      "task",
      "task-list",
      "job",
      "session-list",
      "scratchpad",
      "progress",
      "table",
      "sparkline",
      "key-value",
      "callout",
      "html",
    ]) {
      await expect(block.getByTestId(`chat-ui-${id}`)).toBeAttached();
    }
    await expect(block.getByTestId("chat-ui-metric")).toBeVisible();
    await expect(block.getByTestId("chat-ui-chart")).toBeVisible();
    await expect(block.getByTestId("chat-ui-session-usage-figure")).toContainText(
      "120k input tokens · 75% cached",
    );
    await expect(block).toContainText("Demo agent session");
    await expect(block.getByRole("alert")).toHaveCount(0);
    await expect(page.getByTestId("chat-ui-invalid")).toHaveCount(0);
    expect(await block.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      0,
    );
    await block.screenshot({ path: testInfo.outputPath(`all-components-${width}.png`) });
    expect(errors).toEqual([]);
  });
  test(`orc-ui blocks render live ORC components at ${width}px`, async ({ page }, testInfo) => {
    const requests: Request[] = [];
    await mockApi(page, requests);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);

    const message = page.getByTestId("chat-message-content").last();
    const block = message.getByTestId("chat-ui-block");
    await expect(block.getByTestId("chat-ui-task")).toContainText(task.title);
    await expect(block.getByTestId("chat-ui-task")).toContainText("orc");
    await expect(block.getByTestId("chat-ui-job")).toContainText("0 2 * * *");
    await expect(block.getByTestId("chat-ui-task-list")).toContainText("1 of 3");
    await expect(
      block.getByTestId("chat-ui-task").getByRole("link", { name: task.title }),
    ).toHaveAttribute("href", "/tasks/t1");
    await expect(message).toContainText("And text after it.");
    await expect(message.getByTestId("chat-ui-invalid")).toBeVisible();
    const overflow = await block.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await message.screenshot({ path: testInfo.outputPath(`chat-ui-${width}.png`) });
    expect(errors).toEqual([]);
  });
}

test("orc-ui actions call the API and confirm destructive runs", async ({ page }) => {
  const requests: Request[] = [];
  await mockApi(page, requests);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const block = page.getByTestId("chat-message-content").last().getByTestId("chat-ui-block");
  await expect(block.getByTestId("chat-ui-task")).toBeVisible();

  await block.getByTestId("chat-ui-task-status").selectOption("review");
  await expect(block.getByTestId("chat-ui-action-result")).toHaveText("Task updated");
  expect(requests.at(-1)?.postDataJSON()).toEqual({ status: "review" });

  // Live entity cards are the user's own controls, so using one tells the agent nothing.
  const reports = () => requests.filter((request) => request.url().endsWith("/ui-actions"));
  expect(reports()).toHaveLength(0);
  await block.getByTestId("chat-ui-button").click();
  await expect
    .poll(() => reports().map((request) => request.postDataJSON()))
    .toEqual([
      {
        press_id: expect.any(String),
        results: [
          { action: "task.update", params: { id: "t1", status: "done" }, outcome: "success" },
        ],
      },
    ]);
  expect(
    requests
      .filter((request) => request.method() === "PATCH")
      .at(-1)
      ?.postDataJSON(),
  ).toEqual({ status: "done" });

  const triggers = () => requests.filter((request) => request.url().endsWith("/jobs/j1/trigger"));
  await block.getByTestId("chat-ui-job-run").click();
  await expect(page.getByRole("dialog", { name: "Run this job now?" })).toContainText(
    "Target job: j1",
  );
  await page.getByTestId("confirm-dialog-cancel").click();
  expect(triggers()).toHaveLength(0);
  await block.getByTestId("chat-ui-job-run").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(block.getByTestId("chat-ui-action-result")).toHaveText("Job run started");
  expect(triggers()).toHaveLength(1);
});

const buttonMessage = (label: string, action: string, params: Record<string, unknown>) =>
  `\`\`\`orc-ui\n${JSON.stringify({
    root: "b",
    elements: {
      b: { type: "Button", props: { label }, on: { press: { action, params } } },
    },
  })}\n\`\`\``;

test("one press with two actions waits for both and reports once, even on a double click", async ({
  page,
}) => {
  const requests: Request[] = [];
  const block = {
    root: "b",
    elements: {
      b: {
        type: "Button",
        props: { label: "Finish and run" },
        on: {
          press: [
            { action: "task.update", params: { id: "t1", status: "done" } },
            { action: "job.run", params: { id: "j1" } },
          ],
        },
      },
    },
  };
  await mockApi(page, requests, `\`\`\`orc-ui\n${JSON.stringify(block)}\n\`\`\``);
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const reports = () => requests.filter((request) => request.url().endsWith("/ui-actions"));
  const updates = () => requests.filter((request) => request.method() === "PATCH");
  await page.getByTestId("chat-ui-button").dblclick();
  await expect(page.getByRole("dialog", { name: "Run this job now?" })).toBeVisible();
  await expect(page.getByTestId("chat-ui-button")).toHaveAttribute("aria-disabled", "true");
  expect(reports()).toHaveLength(0);
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect
    .poll(() => reports().map((request) => request.postDataJSON()))
    .toMatchObject([
      {
        results: [
          { action: "task.update", outcome: "success" },
          { action: "job.run", outcome: "success" },
        ],
      },
    ]);
  expect(updates()).toHaveLength(1);

  await page.getByTestId("chat-ui-button").click();
  await expect(page.getByRole("dialog", { name: "Run this job now?" })).toBeVisible();
  await page.evaluate(() => {
    history.pushState({}, "", "/settings");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByTestId("chat-ui-button")).toHaveCount(0);
  await expect
    .poll(() => reports().at(-1)?.postDataJSON())
    .toMatchObject({
      results: [
        { action: "task.update", outcome: "success" },
        { action: "job.run", outcome: "cancelled" },
      ],
    });
});

test("a failed or cancelled press is reported, and a lost report is retried with the same press id", async ({
  page,
}) => {
  const requests: Request[] = [];
  await mockApi(page, requests, buttonMessage("Run it", "job.run", { id: "j1" }));
  await page.route("**/api/jobs/j1/trigger", (route) =>
    route.fulfill({ status: 409, json: { error: "Job is already running" } }),
  );
  const reports: Record<string, unknown>[] = [];
  let failures = 1;
  await page.route(`**/api/sessions/live/${THREAD}/ui-actions`, (route) => {
    reports.push(route.request().postDataJSON());
    if (failures-- > 0) return route.fulfill({ status: 503, json: { error: "Restarting" } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  await page.getByTestId("chat-ui-button").click();
  await page.getByTestId("confirm-dialog-cancel").click();
  await expect.poll(() => reports).toHaveLength(2);
  expect(reports[0]).toMatchObject({ results: [{ action: "job.run", outcome: "cancelled" }] });
  expect(reports[1]).toEqual(reports[0]);

  await page.getByTestId("chat-ui-button").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("chat-ui-action-result")).toContainText("Job is already running");
  await expect.poll(() => reports).toHaveLength(3);
  expect(reports[2]).toMatchObject({
    results: [{ outcome: "error", error: "Job is already running" }],
  });

  failures = 3;
  await page.getByTestId("chat-ui-button").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("chat-ui-action-result")).toContainText(
    "The agent could not be told",
  );
});

test("component examples in hidden context and outer code fences remain inert", async ({
  page,
}) => {
  const example = `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``;
  await mockApi(
    page,
    [],
    `<orc-context>\n${example}\n</orc-context>\nVisible text\n\`\`\`\`markdown\n${example}\n\`\`\`\``,
  );
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const message = page.getByTestId("chat-message-content").last();
  await expect(message).toContainText("Visible text");
  await expect(message.getByTestId("chat-ui-block")).toHaveCount(0);
  await expect(message.getByTestId("agent-context")).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`imported turns keep injected system instructions collapsed at ${width}px`, async ({
    page,
  }, testInfo) => {
    const preamble =
      "You are the ORC platform chat assistant.\n\nUse the smallest useful component reply.";
    await mockApi(
      page,
      [],
      "Here are your tasks.",
      `${preamble}\n\n<orc-context>\nsource: webchat\nroute: /tasks\n</orc-context>\n\nshow my tasks`,
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const userMessage = page.locator('[data-testid="chat-message"][data-role="user"]');
    const instructions = userMessage.getByTestId("chat-instructions");
    await expect(instructions).toBeVisible();
    await expect(instructions).not.toHaveAttribute("open", "");
    await expect(instructions.getByTestId("chat-instructions-content")).toBeHidden();
    // The typed text reads as the user's own words; the turn context stays hidden.
    await expect(userMessage).toContainText("show my tasks");
    await expect(userMessage.getByTestId("agent-context")).toHaveCount(0);
    await userMessage.screenshot({ path: testInfo.outputPath(`collapsed-${width}.png`) });
    await instructions.locator("summary").click();
    await expect(instructions.getByTestId("chat-instructions-content")).toBeVisible();
    await expect(instructions.getByTestId("chat-instructions-content")).toContainText(
      "You are the ORC platform chat assistant.",
    );
    await userMessage.screenshot({ path: testInfo.outputPath(`expanded-${width}.png`) });
  });
}

test("state-bound action parameters resolve on press and do not run on load", async ({ page }) => {
  const requests: Request[] = [];
  const stateSpec = {
    root: "button",
    state: { taskId: "t1" },
    elements: {
      button: {
        type: "Button",
        props: { label: "Mark done" },
        on: {
          press: { action: "task.update", params: { id: { $state: "/taskId" }, status: "done" } },
        },
      },
    },
  };
  await mockApi(page, requests, `\`\`\`orc-ui\n${JSON.stringify(stateSpec)}\n\`\`\``);
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const button = page.getByTestId("chat-ui-button");
  await expect(button).toBeVisible();
  expect(requests.filter((request) => request.method() === "PATCH")).toHaveLength(0);
  await button.click();
  await expect(page.getByTestId("chat-ui-action-result")).toHaveText("Task updated");
  const mutation = requests.find((request) => request.method() === "PATCH");
  expect(mutation?.url()).toContain("/api/tasks/t1");
  expect(mutation?.postDataJSON()).toEqual({ status: "done" });
});

for (const theme of ["dark", "light"] as const) {
  for (const width of [1440, 390, 320]) {
    test(`long content expands and enters fullscreen at ${width}px in ${theme}`, async ({
      page,
    }, testInfo) => {
      const errors: string[] = [];
      const requests: Request[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const longText = Array.from(
        { length: 12 },
        (_, index) =>
          `Paragraph ${index + 1}: current information with enough detail to need a larger reading view.`,
      ).join("\n\n");
      await page.addInitScript((value) => localStorage.setItem("orc_theme", value), theme);
      const richSpec = {
        root: "main",
        elements: {
          main: { type: "Stack", children: ["task", "sessions", "pad"] },
          task: { type: "Task", props: { id: "t1" } },
          sessions: { type: "SessionList", props: { limit: 10 } },
          pad: { type: "Scratchpad", props: { id: "s1" } },
        },
      };
      await mockApi(page, requests, `\`\`\`orc-ui\n${JSON.stringify(richSpec)}\n\`\`\``);
      await page.route("**/api/tasks/t1", (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ json: { ...task, body: longText } })
          : route.fallback(),
      );
      await page.route("**/api/memories/demo**", (route) =>
        route.fulfill({
          json: {
            project_id: "p1",
            name: "demo",
            description: "Current memory",
            content: longText,
            updated_at: stamp,
          },
        }),
      );
      await page.route("**/api/scratchpads/s1", (route) =>
        route.fulfill({
          json: {
            id: "s1",
            title: "Current document",
            kind: "doc",
            content: longText,
            tags: [],
            updated_at: stamp,
          },
        }),
      );
      await page.route("**/api/sessions/live**", (route) =>
        route.fulfill({
          json: {
            sessions: Array.from({ length: 6 }, (_, index) => ({
              id: `s${index}`,
              name: `Session ${index}`,
              summary: longText,
              agent: "codex",
              status: "idle",
              last_activity_at: stamp,
            })),
            total: 6,
          },
        }),
      );
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);

      const reader = page.getByTestId("chat-ui-scratchpad");
      const text = page.getByTestId("chat-ui-scratchpad-content").locator("p").first();
      await expect(text).toHaveCSS("-webkit-line-clamp", "4");
      await reader.getByTestId("chat-ui-expand").click();
      await expect(reader).toContainText("Paragraph 12");
      await reader.getByTestId("chat-ui-fullscreen").click();
      const dialog = page.getByTestId("chat-ui-fullscreen-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Paragraph 12");
      await expect
        .poll(async () => Math.round((await dialog.boundingBox())?.width ?? 0))
        .toBe(width);
      await expect
        .poll(async () => Math.round((await dialog.boundingBox())?.height ?? 0))
        .toBe(900);
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      if (width < 640) {
        const scroller = dialog.getByTestId("chat-ui-fullscreen-content");
        expect(
          await scroller.evaluate((element) => element.scrollHeight > element.clientHeight),
        ).toBe(true);
        await scroller.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        expect(
          (await dialog.getByRole("button", { name: "Close", exact: true }).boundingBox())?.height,
        ).toBeGreaterThanOrEqual(44);
      }
      await page.screenshot({
        path: testInfo.outputPath(`component-fullscreen-${width}-${theme}.png`),
      });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(reader.getByTestId("chat-ui-fullscreen")).toBeFocused();
      await expect(reader.getByTestId("chat-ui-expand")).toHaveAttribute("aria-expanded", "true");

      const sessions = page.getByTestId("chat-ui-session-list");
      await expect(sessions.locator("li")).toHaveCount(3);
      await sessions.getByTestId("chat-ui-expand").click();
      await expect(sessions.locator("li")).toHaveCount(6);
      const pad = page.getByTestId("chat-ui-scratchpad");
      await pad.getByTestId("chat-ui-fullscreen").click();
      await expect(dialog).toContainText("Paragraph 12");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const taskPanel = page.getByTestId("chat-ui-task");
      await taskPanel.getByTestId("chat-ui-fullscreen").click();
      await dialog.getByTestId("chat-ui-task-status").selectOption("review");
      await expect(dialog.getByTestId("chat-ui-action-result")).toHaveText("Task updated");
      expect(
        requests
          .filter((request) => request.method() === "PATCH")
          .at(-1)
          ?.postDataJSON(),
      ).toEqual({ status: "review" });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
}

const presentationSpec = {
  root: "main",
  elements: {
    main: {
      type: "Stack",
      children: ["figures", "data"],
    },
    figures: {
      type: "Stack",
      props: { gap: "md" },
      children: ["metric", "big", "progress", "sparkline", "kv", "callout", "usage"],
    },
    usage: { type: "SessionUsage", props: { sessionId: "s1" } },
    data: {
      type: "Stack",
      props: { gap: "md" },
      children: ["table", "emptyTable", "chart", "empty", "html"],
    },
    metric: {
      type: "Metric",
      props: { label: "Open tasks", value: 12, unit: "tasks", hint: "+3 this week", trend: "up" },
    },
    big: {
      type: "Metric",
      props: { label: "Lifetime events", value: 1_234_567, trend: "flat" },
    },
    progress: { type: "Progress", props: { value: 62, label: "Migration" } },
    table: {
      type: "Table",
      props: {
        caption: "Recent work",
        columns: ["Task", "Status", "Owner", "Updated", "Notes"],
        rows: [
          [
            "Render the presentation components in chat",
            "Doing",
            "codex",
            "2 minutes ago",
            "Chart legend, tooltip and series tokens",
          ],
          [
            "Review a deliberately long table value that has to wrap",
            "Done",
            "claude",
            "1 hour ago",
            "Every cell wraps and keeps its full text at every width",
          ],
        ],
      },
    },
    emptyTable: {
      type: "Table",
      props: { caption: "Runs by job", columns: ["Job", "Runs"], rows: [] },
    },
    sparkline: {
      type: "Sparkline",
      props: { values: [3, 5, 4, 8, 6, 9, 7], label: "Builds per day" },
    },
    kv: {
      type: "KeyValue",
      props: {
        title: "Runtime",
        items: [
          { label: "Host", value: "This ORC server" },
          { label: "Model", value: "codex-mini" },
        ],
      },
    },
    callout: {
      type: "Callout",
      props: { tone: "warn", text: "The recorded cache lifetime has elapsed.", title: "Heads up" },
    },
    chart: {
      type: "Chart",
      props: {
        kind: "line",
        title: "Sessions per day",
        labels: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        series: [
          { name: "Chat", values: [4, 7, 5, 9, 6] },
          { name: "Terminal", values: [2, 3, 4, 3, 5] },
        ],
      },
    },
    empty: {
      type: "Chart",
      props: {
        kind: "bar",
        title: "Runs by job",
        labels: [],
        series: [{ name: "Runs", values: [] }],
      },
    },
    html: {
      type: "Html",
      props: {
        title: "Inline HTML",
        html: `<!doctype html><html><body style="font-family:sans-serif;margin:12px"><h1 style="font-size:16px">Inline HTML</h1><p id="out">script ran</p><script>
          document.getElementById("out").textContent = "script ran";
          try { void parent.document.body; window.__parent = "reached"; } catch { window.__parent = "blocked"; }
          try { void localStorage.length; window.__storage = "reached"; } catch { window.__storage = "blocked"; }
        </script></body></html>`,
      },
    },
  },
};

for (const theme of ["dark", "light"] as const) {
  for (const width of [1440, 390]) {
    test(`presentation blocks render at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // Runs in the sandboxed Html frame too, where storage is intentionally unreachable.
      await page.addInitScript((value) => {
        try {
          localStorage.setItem("orc_theme", value);
        } catch {
          /* opaque-origin frame */
        }
      }, theme);
      await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(presentationSpec)}\n\`\`\``);
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
      const block = page.getByTestId("chat-ui-block");

      const metric = block.getByTestId("chat-ui-metric").first();
      await expect(metric).toContainText("Open tasks");
      await expect(metric).toContainText("12");
      await expect(metric).toContainText("tasks");
      await expect(metric.getByTestId("chat-ui-metric-trend")).toBeVisible();
      await expect(metric.locator("p").first()).toHaveAttribute("title", "Open tasks");
      // Numbers arrive formatted like the chart axis rather than as raw digits.
      await expect(
        block.getByTestId("chat-ui-metric").filter({ hasText: "Lifetime events" }),
      ).toContainText("1,234,567");

      const progress = block.getByTestId("chat-ui-progress").getByRole("progressbar");
      await expect(progress).toHaveAttribute("aria-valuenow", "62");
      await expect(progress).toHaveAttribute("aria-label", "Migration");
      await expect(block.getByTestId("chat-ui-progress")).toContainText("62%");

      const table = block.getByTestId("chat-ui-table").first();
      await expect(table.getByRole("columnheader", { name: "Owner" })).toBeVisible();
      await expect(table.locator("figcaption")).toHaveAttribute("title", "Recent work");
      const longCell = table.getByRole("cell", { name: /deliberately long/ });
      await expect(longCell).toHaveAttribute("title", /deliberately long/);
      // Phones get no hover: the cell wraps and keeps its whole value in the layout.
      await expect(longCell).toHaveCSS("white-space", "normal");
      expect(await longCell.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
        true,
      );
      await expect(
        block.getByTestId("chat-ui-table").filter({ hasText: "Runs by job" }),
      ).toContainText("No rows");
      const scroller = table.getByTestId("chat-ui-table-scroll");
      if (width === 390) {
        await expect
          .poll(() => scroller.evaluate((node) => node.scrollWidth > node.clientWidth + 1))
          .toBe(true);
        await scroller.focus();
        await scroller.press("ArrowRight");
        await expect.poll(() => scroller.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
        expect(
          await block.evaluate((node) => node.scrollWidth - node.clientWidth),
        ).toBeLessThanOrEqual(0);
      }

      const sparkline = block.getByTestId("chat-ui-sparkline");
      await expect(sparkline.getByRole("img")).toHaveAttribute("aria-label", /up from 3 to 7/);
      await expect(sparkline).toContainText("Builds per day");
      await expect(sparkline).toContainText("7");

      await expect(block.getByTestId("chat-ui-key-value")).toContainText("This ORC server");
      await expect(block.getByTestId("chat-ui-session-usage-figure")).toContainText(
        "120k input tokens · 75% cached",
      );
      const callout = block.getByTestId("chat-ui-callout");
      await expect(callout).toHaveAttribute("data-tone", "warn");
      await expect(callout).toContainText("Warning:");
      await expect(callout).toContainText("Heads up");

      const chart = block.getByTestId("chat-ui-chart");
      await expect(chart).toHaveAttribute("data-kind", "line");
      await expect(chart).toContainText("Chat");
      await expect(chart).toContainText("Terminal");
      await expect(chart.getByRole("img")).toHaveAttribute("aria-label", /Chat 4 to 6/);
      await expect(chart.getByRole("img")).toHaveAttribute("aria-label", /Terminal 2 to 5/);
      await expect(chart.locator("svg.recharts-surface")).toHaveCount(1);
      await chart.locator(".recharts-wrapper").hover({ position: { x: 120, y: 90 } });
      await expect(chart.locator(".recharts-tooltip-wrapper")).toContainText("Terminal");

      await expect(block.getByTestId("chat-ui-chart-empty")).toContainText(
        "No data recorded for this chart yet.",
      );
      await expect(block.getByTestId("chat-ui-html")).toHaveCount(1);
      await expect(page.getByTestId("chat-ui-invalid")).toHaveCount(0);
      await scroller.evaluate((node) => {
        node.scrollLeft = 0;
      });
      await page.mouse.move(4, 4);
      await block.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(500);
      await page.screenshot({ path: testInfo.outputPath(`presentation-${width}-${theme}.png`) });
      await chart.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await page.mouse.move(4, 4);
      await page.waitForTimeout(500);
      await chart.screenshot({ path: testInfo.outputPath(`chart-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
    });
  }
}

test("live scratchpad refreshes native and custom visuals without replacing the frame", async ({
  page,
  request,
}) => {
  const { id } = await apiPost<{ id: string }>(request, "/scratchpads", {
    kind: "doc",
    title: "Release",
    tags: ["chat-data"],
    content: JSON.stringify({ stage: "Build", percent: 25 }),
  });
  try {
    const spec = {
      root: "all",
      source: { padId: id },
      elements: {
        all: { type: "Stack", children: ["native", "html"] },
        native: {
          type: "Metric",
          props: { label: { $state: "/stage" }, value: { $state: "/percent" } },
        },
        html: {
          type: "Html",
          props: {
            html: `<style>output{color:var(--orc-progress)}</style><input aria-label="Draft"><output></output>
      <script>addEventListener("orc-data",e=>document.querySelector("output").textContent=e.detail.stage + " " + e.detail.percent)</script>`,
          },
        },
      },
    };
    await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const metric = page.getByTestId("chat-ui-metric");
    const frame = page.frameLocator('[data-testid="chat-ui-html"]');
    await expect(metric).toContainText("Build");
    await expect(frame.locator("output")).toHaveText("Build 25");
    await frame.getByLabel("Draft").fill("keep");
    await apiPost(request, "/mcp/tool", {
      name: "pad_update",
      args: { id, patch: { stage: "Test" } },
    });
    await expect(metric).toContainText("Test");
    await expect(frame.locator("output")).toHaveText("Test 25");
    await expect(frame.getByLabel("Draft")).toHaveValue("keep");
    await expect(page.getByTestId("chat-ui-expand")).toHaveCount(0);
    await frame.locator("body").evaluate((el) => {
      el.style.height = "580px";
    });
    await page.getByTestId("chat-ui-expand").click();
    await expect(page.getByTestId("chat-ui-expand")).toHaveAttribute("aria-expanded", "true");
    await page.getByTestId("chat-ui-fullscreen").click();
    await expect(frame.locator("output")).toHaveText("Test 25");
    await page.setViewportSize({ width: 1440, height: 900 });
    await apiPost(request, "/mcp/tool", {
      name: "pad_update",
      args: { id, patch: { percent: 90 } },
    });
    await expect(frame.locator("output")).toHaveText("Test 90");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-ui-fullscreen-dialog")).toHaveCount(0);
    await page.reload();
    await expect(metric).toContainText("90");
    await expect(frame.locator("output")).toHaveText("Test 90");
    await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
    const inspector = page.getByTestId("session-inspector");
    await inspector.getByTestId("inventory-open").first().click();
    await expect(inspector.getByTestId("chat-ui-metric")).toContainText("90");
    await apiPost(request, "/mcp/tool", {
      name: "pad_update",
      args: { id, patch: { percent: 95 } },
    });
    await expect(inspector.getByTestId("chat-ui-metric")).toContainText("95");
    await expect(page.getByTestId("chat-message").getByTestId("chat-ui-metric")).toContainText(
      "95",
    );
  } finally {
    await apiDelete(request, `/scratchpads/${id}?ttl_days=0`);
  }
});

test("inline HTML fits a compact row, repairs pastel contrast and caps growth", async ({
  page,
}) => {
  const html = `<style>body{background:white;color:black}
    .b{background:#d9f2e3;padding:8px;height:48px;box-sizing:border-box}
    small{color:#aaa}</style><div class="b">Step one <small>detail</small></div>`;
  const spec = {
    root: "row",
    elements: { row: { type: "Html", props: { html, height: "short" } } },
  };
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``);
  await page.setViewportSize({ width: 390, height: 844 });
  // Playwright media overrides also force the child frame, bypassing iframe color-scheme.
  await page.emulateMedia({ colorScheme: null });
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem("orc_theme", "dark");
  });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const frame = page.getByTestId("chat-ui-html");
  const row = frame.contentFrame().locator(".b");
  await expect(frame.contentFrame().locator("body")).not.toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  // The child can paint before Chromium propagates the iframe's color scheme.
  await expect
    .poll(() => row.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
    .toBe(true);
  await expect(row).toHaveCSS("background-color", "rgb(217, 242, 227)");
  await expect(row).toHaveCSS("color", "rgb(0, 0, 0)");
  await expect(row.locator("small")).toHaveCSS("color", "rgb(0, 0, 0)");
  await expect(frame).toHaveCSS("height", "48px");
  await row.evaluate((el) => {
    el.style.height = "800px";
  });
  await expect(frame).toHaveCSS("height", "240px");
  await row.evaluate((el) => {
    el.style.height = "60px";
  });
  await expect(frame).toHaveCSS("height", "60px");
});

test("inline HTML and unstyled SVG text follow the webchat theme in place", async ({
  page,
}, testInfo) => {
  const spec = {
    root: "preview",
    elements: {
      preview: {
        type: "Html",
        props: {
          title: "Service readiness",
          html: `<!doctype html>
            <main style="border:1px solid var(--orc-border);border-radius:8px;padding:16px">
              <p style="color:var(--orc-muted)">Service readiness</p>
              <svg width="100%" height="112" viewBox="0 0 360 112" role="img" aria-label="Deployment summary">
                <text data-testid="svg-heading" x="0" y="36" font-size="24" font-weight="600">All services ready</text>
                <text data-testid="svg-details" x="0" y="66" font-size="14">12 checks complete · 0 pending</text>
                <g fill="#46835e"><text data-testid="svg-accent" x="0" y="94" font-size="14">Passing</text></g>
              </svg>
            </main>`,
        },
      },
    },
  };
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const iframe = page.getByTestId("chat-ui-html");
  const frame = page.frameLocator('[data-testid="chat-ui-html"]');
  if ((await page.locator("html").getAttribute("data-theme")) !== "dark")
    await toggleThemeInPlace(page);
  for (const theme of ["dark", "light"] as const) {
    const tokens = await page.locator("html").evaluate((root) => {
      const style = getComputedStyle(root);
      return ["background", "foreground", "muted-foreground", "border"].map(
        (name) => `rgb(${style.getPropertyValue(`--${name}`).trim().split(/\s+/).join(", ")})`,
      );
    });
    const [background, foreground, muted, border] = tokens as [string, string, string, string];
    await expect(frame.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(frame.locator("html")).toHaveCSS("color-scheme", theme);
    await expect(frame.locator("body")).toHaveCSS("background-color", background);
    await expect(frame.getByTestId("svg-heading")).toHaveCSS("fill", foreground);
    await expect(frame.getByTestId("svg-details")).toHaveCSS("fill", foreground);
    await expect(frame.getByTestId("svg-accent")).toHaveCSS("fill", "rgb(70, 131, 94)");
    await expect(frame.getByText("Service readiness")).toHaveCSS("color", muted);
    await expect(frame.locator("main")).toHaveCSS("border-top-color", border);
    await iframe.screenshot({ path: testInfo.outputPath(`inline-html-${theme}.png`) });
    if (theme === "dark") await toggleThemeInPlace(page);
  }
});

test("inline HTML runs on an opaque origin with no ORC access and no scripted requests", async ({
  page,
}) => {
  const probes = await probeRequests(page);
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(presentationSpec)}\n\`\`\``);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const iframe = page.getByTestId("chat-ui-html");
  await expect(iframe).toHaveCount(1);
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(iframe).toHaveAttribute("loading", "lazy");
  const source = await iframe.getAttribute("srcdoc");
  expect(source).toContain("Content-Security-Policy");
  expect(source).toContain("connect-src 'none'");
  expect(source).not.toContain("allow-same-origin");

  const frame = page.frameLocator('[data-testid="chat-ui-html"]');
  await expect(frame.getByRole("paragraph")).toHaveText("script ran");
  const contentFrame = await (await iframe.elementHandle())?.contentFrame();
  if (!contentFrame) throw new Error("Inline HTML frame missing");
  const isolation = await isolationProbe(contentFrame);
  expect(isolation).toMatchObject({
    parentBlocked: true,
    storageBlocked: true,
    networkBlocked: true,
    popupBlocked: true,
    bridgeAbsent: true,
    origin: "null",
  });
  // A CSP violation proves the request was refused, not that the port was closed or CORS failed.
  expect(isolation.violations).toEqual(expect.arrayContaining(["connect-src", "img-src"]));
  expect(probes).toEqual([]);
  const inlineProbes = await contentFrame.evaluate(() => {
    const state = window as unknown as { __parent?: string; __storage?: string };
    return { parentProbe: state.__parent, storageProbe: state.__storage };
  });
  expect(inlineProbes).toEqual({ parentProbe: "blocked", storageProbe: "blocked" });
  await controlProbe(page, probes);
});

test("a sandboxed frame can still navigate itself, so its content is untrusted", async ({
  page,
}) => {
  const navigations: string[] = [];
  await page.route(`${PROBE_ORIGIN}/probe-nav/**`, (route) => {
    navigations.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Navigated</title><p>external page</p>",
    });
  });
  const navSpec = {
    root: "frame",
    elements: { frame: { type: "Html", props: { html: "<p>inline</p>", title: "Navigable" } } },
  };
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(navSpec)}\n\`\`\``);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const iframe = page.getByTestId("chat-ui-html");
  await expect(iframe).toHaveCount(1);
  const appUrl = page.url();
  const contentFrame = await (await iframe.elementHandle())?.contentFrame();
  if (!contentFrame) throw new Error("Inline HTML frame missing");
  await contentFrame.evaluate(() => {
    location.href = "http://probe.orc.test/probe-nav/page";
  });
  // The frame escapes its document by itself; only the surrounding app stays put.
  await expect.poll(() => navigations.length).toBe(1);
  await expect(
    page.frameLocator('[data-testid="chat-ui-html"]').getByText("external page"),
  ).toBeVisible();
  expect(page.url()).toBe(appUrl);
  expect(new URL(appUrl).origin).not.toBe(PROBE_ORIGIN);
  await expect(page.getByTestId("chat-ui-block")).toHaveCount(1);
});

test("session usage omits the figure when the session records none", async ({ page }, testInfo) => {
  await mockApi(
    page,
    [],
    `\`\`\`orc-ui\n${JSON.stringify({ root: "u", elements: { u: { type: "SessionUsage", props: { sessionId: "s1" } } } })}\n\`\`\``,
  );
  await page.route("**/api/sessions/live/s1/cache", (route) =>
    route.fulfill({
      json: {
        latest: null,
        totals: null,
        output_tokens: null,
        requests: null,
        compactions: null,
        timeline: null,
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const usage = page.getByTestId("chat-ui-session-usage");
  await expect(usage.getByTestId("chat-ui-session-usage-empty")).toHaveText(
    "This session has no recorded usage yet.",
  );
  await expect(usage.getByTestId("chat-ui-session-usage-figure")).toHaveCount(0);
  await expect(usage).not.toContainText("0 input tokens");
  await expect(usage).not.toContainText("% cached");
  await expect(usage.getByTestId("chat-ui-session-usage-help")).toHaveCount(0);
  await usage.screenshot({ path: testInfo.outputPath("session-usage-empty.png") });
});

test("charts stay still under reduced motion", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockApi(page, [], `\`\`\`orc-ui\n${JSON.stringify(presentationSpec)}\n\`\`\``);
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const chart = page.getByTestId("chat-ui-chart");
  await expect(chart.locator("svg.recharts-surface")).toHaveCount(1);
  await chart.locator(".recharts-wrapper").hover({ position: { x: 120, y: 90 } });
  await expect(chart.locator(".recharts-tooltip-wrapper")).toContainText("Chat");
  expect(errors).toEqual([]);
});

test("long rollout keeps the inspector name and distinguishes rejection from a failed run", async ({
  page,
  request,
}, testInfo) => {
  const { id: project_id } = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("Storefront"),
  });
  try {
    const { id: taskId } = await apiPost<{ id: string }>(request, "/tasks", {
      title: "Review staged checkout rollout",
      project_id,
      status: "todo",
      priority: "normal",
    });
    const name = "storefront-checkout-progressive-rollout-multi-region-validation";
    const approval = "approve_production_rollout_for_all_regions";
    const collect = "collect_regional_latency_samples";
    const compare = "compare_against_previous_release";
    const verify = "verify_regional_checkout_performance";
    const stages = [
      "intake",
      "scope",
      "checkout_audit",
      "baseline",
      "build",
      "unit_tests",
      "integration_suite",
      "package",
      "staging",
      "smoke_tests",
      "canary",
      collect,
      compare,
      "adjust_cache",
      verify,
      approval,
      "deploy",
      "monitor",
      "release_notes",
    ];
    const nodes = Object.fromEntries(
      stages.map((id) => [
        id,
        { kind: "human", max_visits: 3, prompt: `Review ${id.replaceAll("_", " ")}` },
      ]),
    );
    const edge = (from: string, to: string, outcome: string) => ({ from, to, when: { outcome } });
    const edges = stages.map((id, i) => edge(id, stages[i + 1] ?? "released", "pass"));
    edges.push(
      edge(compare, verify, "within_budget"),
      edge("adjust_cache", collect, "resample"),
      edge(approval, "rollback", "reject"),
      edge("monitor", "rollback", "degraded"),
    );
    const route = `/tasks/${taskId}/flow`;
    await apiPost(request, route, {
      start: true,
      definition: {
        name,
        entry: "intake",
        nodes: {
          ...nodes,
          released: { kind: "terminal", task_status: "done" },
          rollback: { kind: "terminal", task_status: "done" },
        },
        edges,
      },
    });
    const advance = (outcome: string, summary: string) =>
      apiPost(request, `${route}/resume`, { outcome, summary });
    for (const stage of stages.slice(0, stages.indexOf("adjust_cache")))
      await advance("pass", `${stage} reviewed`);
    await advance("resample", "Cache adjusted");
    await advance("pass", "New regional sample collected");
    await advance("within_budget", "Latency back within budget");
    const spec = { root: "task", elements: { task: { type: "FlowPreview", props: { taskId } } } };
    await mockApi(
      page,
      [],
      `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
      "How far along is the checkout rollout?",
      project_id,
    );
    await page.route(`**/api/sessions/live/${THREAD}/artifacts`, (r) =>
      r.fulfill({
        json: {
          chat_thread_id: THREAD,
          tasks: [],
          scratchpads: [],
          github_pulls: [],
          github_issues: [],
        },
      }),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
    const panel = page.getByTestId("task-run-progress");
    const current = panel.locator('[aria-current="step"]');
    await expect(current).toHaveAttribute("data-node-id", verify);
    await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
    await page.getByTestId("inventory-grouped").click();
    await page.getByTestId("session-inspector-flows-toggle").click();
    await advance(
      "pass",
      "P95 dropped from 410 ms to 185 ms after the second canary. All six regions are within budget.",
    );
    await expect(current).toHaveAttribute("data-node-id", approval);
    const label = page.getByTestId("inspector-flow-name");
    await expect(label).toHaveText(name);
    await expect(label).toBeVisible();
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("long-inspector.png") });
    await advance(
      "reject",
      "Rollout declined. The canary was rolled back to the previous release.",
    );
    await expect(panel).toHaveAttribute("data-flow-status", "completed");
    const decision = panel
      .getByTestId("flow-progress-step")
      .filter({ hasText: "approve production" });
    await expect(decision).toContainText("Rejected");
    await expect(panel.getByTestId("flow-progress-step")).toHaveCount(6);
    await page.screenshot({ path: testInfo.outputPath("rejected-desktop.png") });
    await page.getByTestId("session-inspector-toggle").filter({ visible: true }).click();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(decision.getByText("Rejected")).toBeInViewport();
      expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`rejected-${width}.png`) });
    }
  } finally {
    await apiDelete(request, `/projects/${project_id}?ttl_days=0`);
  }
});

for (const width of [1440, 390]) {
  test(`session inventory timeline and grouped references at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("orc_theme", "dark"));
    const chart = {
      root: "trend",
      elements: {
        trend: {
          type: "Chart",
          props: {
            title: "Checkout latency · p95 (ms)",
            kind: "area",
            labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
            series: [{ name: "Checkout", values: [380, 310, 325, 242, 216, 188] }],
          },
        },
      },
    };
    const content = [
      "The new cache cut checkout latency by **51%**. Saturday was the first day below the 200 ms target.",
      "",
      "[Review the change](https://github.com/example/storefront/pull/418) · [Web Vitals](https://web.dev/articles/vitals)",
      "",
      "```orc-ui",
      JSON.stringify(chart),
      "```",
    ].join("\n");
    await mockApi(
      page,
      [],
      content,
      "How did checkout perform after [the cache rollout](https://github.com/example/storefront/pull/418)?",
    );
    await page.route("**/sessions/live/*/artifacts", (route) =>
      route.fulfill({
        json: {
          chat_thread_id: THREAD,
          tasks: [{ id: "t1", title: "Verify mobile checkout", status: "doing" }],
          scratchpads: [{ id: "notes", title: "Rollout checklist" }],
          github_pulls: [],
          github_issues: [],
        },
      }),
    );
    await page.goto(`/chat?chatThread=${THREAD}&inspector=overview`);
    const inspector = page.getByTestId("session-inspector");
    await expect(inspector.getByTestId("inventory-recents")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(inspector.getByText("2 references")).toBeVisible();
    await expect(inspector.getByTestId("inventory-item")).toHaveCount(5);
    await expect(inspector.getByText("Checkout latency · p95 (ms)")).toBeVisible();
    if (width > 390) await expect(page.getByTestId("chat-ui-chart")).toBeVisible();
    for (const theme of ["dark", "light"]) {
      if (theme === "light") await toggleThemeInPlace(page);
      await page.screenshot({
        path: info.outputPath(`timeline-${theme}-${width}.png`),
        animations: "disabled",
      });
    }
    await inspector.getByTestId("inventory-open").first().click();
    await expect(inspector.getByTestId("chat-ui-chart")).toBeVisible();
    await page.screenshot({ path: info.outputPath(`detail-${width}.png`), animations: "disabled" });
    await inspector.getByTestId("inventory-fullscreen").click();
    await expect(page.getByTestId("inventory-dialog").getByTestId("chat-ui-chart")).toBeVisible();
    await page.keyboard.press("Escape");
    await inspector.getByTestId("inventory-back").click();
    await inspector.getByTestId("inventory-grouped").click();
    await inspector.getByText("Visuals", { exact: false }).first().click();
    await page.screenshot({
      path: info.outputPath(`grouped-${width}.png`),
      animations: "disabled",
    });
    await page.reload();
    await expect(inspector.getByTestId("inventory-grouped")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await inspector.getByTestId("inventory-recents").click();
    await inspector.getByTestId("inventory-jump").first().click();
    await expect(page).not.toHaveURL(/messageThread=/);
    if (width === 390) await expect(inspector).toBeHidden();
  });
}

test("inventory pins survive reload and older references load on demand", async ({ page }) => {
  await mockApi(page, [], "This is the release recommendation.");
  await page.route("**/sessions/live/*/artifacts", (route) =>
    route.fulfill({
      json: {
        chat_thread_id: THREAD,
        tasks: [],
        scratchpads: [],
        github_pulls: [],
        github_issues: [],
      },
    }),
  );
  await page.route(`**/api/chat/threads/${THREAD}{,?window=tail*}`, (route) =>
    route.fulfill({
      json: {
        id: THREAD,
        title: "Release review",
        config: ChatSettingsSchema.parse({ agent: "codex" }),
        updatedAt: Date.now(),
        cwd: "/fixture",
        host: null,
        runtimeId: null,
        sourceId: null,
        backend: "codex-cli",
        historyBefore: 20,
        messages: [
          {
            id: "now",
            role: "user",
            timestamp: Date.now(),
            content: "Keep the release notes here.",
          },
        ],
      },
    }),
  );
  const views: string[] = [];
  await page.route(`**/api/chat/threads/${THREAD}/history?**`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    views.push(query.get("view") ?? "chat");
    return route.fulfill({
      json: {
        before: null,
        messages: [
          {
            id: "earlier",
            role: "assistant",
            timestamp: Date.now() - 1000,
            content: "[Release plan](https://example.org/plan)",
          },
        ],
      },
    });
  });
  await page.goto(`/chat?chatThread=${THREAD}&inspector=overview`);
  const inspector = page.getByTestId("session-inspector");
  await expect(inspector.getByText("Release plan")).toBeVisible();
  expect(views.filter((view) => view === "inventory")).toEqual(["inventory"]);
  await page.getByTestId("chat-message-selection-menu").last().click();
  await page.getByTestId("chat-message-pin").click();
  await expect(inspector.getByText("Keep the release notes here.")).toBeVisible();
  await page.reload();
  await expect(inspector.getByText("Keep the release notes here.")).toBeVisible();
  await inspector
    .getByTestId("inventory-item")
    .filter({ hasText: "Release plan" })
    .getByTestId("inventory-jump")
    .click();
  await expect(
    page.getByTestId("chat-message").filter({ hasText: "Release plan" }),
  ).toBeInViewport();
  await expect(page).not.toHaveURL(/messageThread=/);
  expect(views).toContain("chat");
  await page.getByTestId("chat-message-selection-menu").last().click();
  await page.getByTestId("chat-message-pin").click();
  await expect(inspector.getByText("Keep the release notes here.")).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`inventory keeps its toggle visible through a long timeline at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 740 });
    await mockApi(
      page,
      [],
      Array.from({ length: 42 }, (_, i) => `[Reference ${i}](https://example.org/ref/${i})`).join(
        "\n",
      ),
    );
    await page.route("**/sessions/live/*/artifacts", (route) =>
      route.fulfill({
        json: {
          chat_thread_id: THREAD,
          tasks: [
            { id: "t1", title: "QA checklist", status: "doing", updated_at: Date.now() + 10000 },
          ],
          scratchpads: [],
          github_pulls: [],
          github_issues: [],
        },
      }),
    );
    await page.goto(`/chat?chatThread=${THREAD}&inspector=overview`);
    const inspector = page.getByTestId("session-inspector");
    const rows = inspector.getByTestId("inventory-item");
    await expect(rows.first()).toContainText("QA checklist");
    await expect(inspector.getByText("Session resources")).toHaveCount(0);
    const modes = inspector.getByTestId("inventory-modes");
    const top = (await modes.boundingBox())?.y;
    await rows.nth(14).scrollIntoViewIfNeeded();
    await rows.nth(29).scrollIntoViewIfNeeded();
    await rows.nth(42).scrollIntoViewIfNeeded();
    await expect(rows.last()).toContainText("Reference 0");
    await expect(modes).toBeInViewport({ ratio: 1 });
    expect(Math.abs(((await modes.boundingBox())?.y ?? 0) - (top ?? 0))).toBeLessThanOrEqual(8);
    await modes.getByTestId("inventory-grouped").click();
    await expect(inspector.getByTestId("session-inspector-tasks-toggle")).toBeVisible();
  });
}

test("a chat diagram draws once and keeps the page width steady while the chat re-renders", async ({
  page,
}) => {
  await mockApi(page, [], "Plan:\n\n```mermaid\nflowchart LR\n  Read --> Edit --> Ship\n```\n");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
  const diagram = page.locator('[data-streamdown="mermaid"] svg').first();
  await expect(diagram).toBeVisible();
  await page.evaluate(() => {
    const probe = { draws: 0, widths: new Set<number>() };
    (window as unknown as { __mermaidProbe: typeof probe }).__mermaidProbe = probe;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement && node.id.startsWith("dmermaid-")) probe.draws++;
    }).observe(document.body, { childList: true });
    const sample = () => {
      probe.widths.add(document.documentElement.clientWidth);
      requestAnimationFrame(sample);
    };
    sample();
  });
  for (const width of [1276, 1280, 1272, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(1500);
  const probe = await page.evaluate(() => {
    const { draws, widths } = (
      window as unknown as { __mermaidProbe: { draws: number; widths: Set<number> } }
    ).__mermaidProbe;
    return { draws, widths: [...widths].sort() };
  });
  expect(probe.draws).toBe(0);
  expect(probe.widths).toEqual([1272, 1276, 1280]);
  await expect(diagram).toBeVisible();
});

for (const [width, theme] of [
  [1440, "dark"],
  [390, "dark"],
  [390, "light"],
  [1440, "light"],
] as const) {
  test(`saved loop inspection and sample simulation at ${width}px in ${theme}`, async ({
    page,
    request,
  }, info) => {
    test.setTimeout(45000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript((value) => localStorage.setItem("orc_theme", value), theme);
    const { id: project_id } = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("handbook"),
    });
    const draft = (definition: unknown) =>
      apiPost<{ id: string; flow_id: string; errors: string[] }>(request, "/factory/drafts", {
        project_id,
        definition,
      });
    const save = (id: string) => apiPost(request, `/factory/drafts/${id}/save`, {});
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      const file = `loop-${name}-${width}-${theme}.png`;
      await page.screenshot({
        path: process.env.ORC_SCREENSHOT_DIR
          ? `${process.env.ORC_SCREENSHOT_DIR}/${file}`
          : info.outputPath(file),
      });
    };
    try {
      const done = { kind: "terminal" };
      const child = await draft({
        name: "read-section",
        entry: "read",
        nodes: { read: { kind: "human", prompt: "Accept this section?" }, done },
        edges: [{ from: "read", to: "done", when: { outcome: "approve" } }],
      });
      await save(child.id);
      const plan = await draft({
        name: "review-handbook",
        entry: "sections",
        nodes: {
          sections: {
            kind: "gate",
            loop: { for_each: "chapters", max_parallel: 2, max_retries: 1, collect: "reviews" },
          },
          review: { kind: "subflow", flow_id: child.flow_id },
          done,
        },
        edges: [
          { from: "sections", to: "review", when: { outcome: "body" } },
          { from: "sections", to: "done", when: { outcome: "done" } },
          { from: "review", to: "sections", when: { outcome: "passed" } },
        ],
      });
      expect(plan.errors).toEqual([]);
      const spec = {
        root: "preview",
        elements: { preview: { type: "FlowPreview", props: { draftId: plan.id } } },
      };
      await mockApi(
        page,
        [],
        `\`\`\`orc-ui\n${JSON.stringify(spec)}\n\`\`\``,
        "Review handbook chapters in pairs.",
        project_id,
      );
      await page.goto(`/tasks?chat=full&chatThread=${THREAD}`);
      await expect(page.getByTestId("loop-summary")).toContainText("Up to 2 in parallel");
      await expect(page.getByTestId("loop-summary")).toContainText("1 retry per item");
      await page.getByTestId("flow-expand").click();
      const full = page.getByTestId("flow-fullscreen");
      await expect(full.getByTestId("loop-summary")).toContainText("For each item in chapters");
      await capture("draft");
      await full.getByTestId("flow-collapse").click();
      await page.getByTestId("flow-simulate").click();
      const input = page.getByTestId("loop-input");
      const apply = page.getByTestId("loop-apply");
      const estimate = page.getByTestId("loop-estimate");
      await expect(estimate).toContainText("7 loop executions + up to 3 retries");
      const help = page.getByTestId("loop-input-help");
      const content = page.getByTestId("loop-input-help-content");
      if (width === 390) await help.click();
      else {
        await help.hover();
        await expect(content).toBeVisible();
        await page.mouse.move(0, 0);
        await help.focus();
      }
      await expect(content).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(content).toBeHidden();
      await input.fill("[");
      await apply.click();
      await expect(page.getByTestId("flow-simulation")).toContainText("Enter a JSON object");
      await input.fill(JSON.stringify({ chapters: Array(12).fill(1) }));
      await apply.click();
      await expect(estimate).toContainText("Loop exceeds");
      await input.fill('{"chapters":["Setup","Usage"]}');
      await apply.click();
      await expect(estimate).toContainText("5 loop executions + up to 2 retries");
      await page
        .getByTestId("flow-simulation")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      await capture("simulation");
      for (let i = 0; i < 2; i++) {
        await page.getByTestId("flow-simulate-outcome").filter({ hasText: "passed" }).click();
        await expect(page.getByTestId("flow-simulation-path")).toContainText(
          i === 0 ? "review → review" : "done",
        );
      }
      await expect(page.getByTestId("flow-simulation-result")).toContainText("completed");
      await save(plan.id);
      const run = await apiPost<FactoryRun>(request, "/factory/runs", {
        project_id,
        flow_id: plan.flow_id,
        key: tid("loop"),
        input: { chapters: ["Setup", "Usage", "Examples"] },
      });
      await page.goto(`/flows/runs/${run.id}`);
      const toggle = page.getByTestId("loop-toggle");
      await expect(toggle).toContainText("0/3 completed");
      await toggle.click();
      const visits = page.getByTestId("loop-visit");
      await expect(visits).toHaveCount(2);
      async function childAt(attempt: number) {
        const read = async () =>
          (await apiGet<FactoryRun>(request, `/factory/runs/${run.id}`)).steps.find(
            (step) => step.node_id === "review" && step.attempt === attempt,
          )?.child_id;
        await expect.poll(read).toBeTruthy();
        return apiGet<FactoryRun>(request, `/factory/runs/${await read()}`);
      }
      const approve = async (attempt: number) => {
        const child = await childAt(attempt);
        await apiPost(request, `/factory/runs/${child.id}/answer`, {
          step_id: child.steps[0]?.id,
          outcome: "approve",
        });
      };
      await apiPost(request, `/factory/runs/${(await childAt(2)).id}/cancel`, {});
      await expect(visits).toHaveCount(3);
      await expect(toggle).toContainText("1 retrying");
      await approve(1);
      await expect(toggle).toContainText("1/3 completed");
      await expect(visits).toHaveCount(4);
      await visits.filter({ hasText: "retry 1" }).click();
      await expect(page.getByTestId("factory-visit").first()).toContainText("Visit 3");
      await expect(page.getByTestId("factory-child").first()).toContainText((await childAt(3)).id);
      await page
        .getByTestId("loop-progress")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.mouse.move(0, 0);
      await capture("live");
      await approve(4);
      await approve(3);
      await expect(toggle).toContainText("3/3 completed");
      await page.reload();
      await expect(toggle).toContainText("3/3 completed");
      await toggle.click();
      await expect(visits).toHaveCount(4);
    } finally {
      await apiDelete(request, `/projects/${project_id}?ttl_days=0`);
    }
  });
}
