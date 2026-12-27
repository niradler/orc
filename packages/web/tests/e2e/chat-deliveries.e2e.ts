import { spawnSync } from "node:child_process";
import { ChatSettingsSchema } from "@orcai/core/chat";
import {
  type SessionDelivery,
  SessionMessageSchema,
  sessionMessageContext,
} from "@orcai/core/session-messages";
import { expect, type Page, test } from "@playwright/test";
import { holdChatStream } from "./_chat-stream";
import { API_SECRET, repoRoot } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
const defaults = ChatSettingsSchema.parse({});

test.beforeEach(async ({ page, request }) => {
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await request.patch("/api/settings", { headers, data: { chat: defaults } });
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
});

function seedThread(thread: unknown): void {
  const seeded = spawnSync(
    "bun",
    [
      "-e",
      'import {getSqlite} from "./packages/db/src/client.ts";import {ChatStore} from "./packages/db/src/chat.ts";new ChatStore(getSqlite()).save(JSON.parse(process.argv[1]));',
      JSON.stringify(thread),
    ],
    { cwd: repoRoot(), env: process.env, encoding: "utf8", timeout: 10000 },
  );
  expect(seeded.status, seeded.stderr).toBe(0);
}

function makeThread(id: string, title: string, messages: unknown[], updatedAt = Date.now()) {
  return {
    id,
    title,
    config: defaults,
    cwd: "/tmp",
    host: null,
    runtimeId: null,
    backend: "codex-cli",
    sourceId: null,
    updatedAt,
    messages,
  };
}

async function openChatThread(page: Page, threadId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(`/chat?chatThread=${encodeURIComponent(threadId)}&project=all`);
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await expect(page.getByTestId("chat-messages")).toBeVisible();
}

test("renders child-outcome and relay deliveries as collapsed cards, expands body, and opens child session", async ({
  page,
}) => {
  const now = Date.now();
  const childId = crypto.randomUUID();
  const failedChildId = crypto.randomUUID();
  const waitingChildId = crypto.randomUUID();
  const stoppedChildId = crypto.randomUUID();
  const parentId = crypto.randomUUID();

  seedThread(
    makeThread(
      childId,
      "Fix auth retry race",
      [
        {
          id: `${childId}-u1`,
          role: "user",
          content: "Fix the auth retry race in session-auth.ts",
          timestamp: now - 120_000,
        },
        {
          id: `${childId}-a1`,
          role: "assistant",
          content: "Resolved the token refresh lock race and verified all 18 tests pass.",
          timestamp: now - 110_000,
        },
      ],
      now - 110_000,
    ),
  );

  const legacyNotice = SessionMessageSchema.parse({
    id: "01J00000000000000000000051",
    project_id: null,
    target_session_id: parentId,
    target_native_id: null,
    target_backend: "codex",
    sender_kind: "system",
    sender_session_id: stoppedChildId,
    sender_native_id: null,
    sender_backend: "codex",
    sender_label: "child session Legacy cleanup",
    body: [
      `[orc child-session id=${stoppedChildId} outcome=stopped]`,
      'Child session "Legacy cleanup" stopped.',
      "",
      "Last reply:",
      "Stopped after cleaning 2 stale lock files.",
      "",
      `Read more with session_status {"session_id":"${stoppedChildId}"}; reply with session_send.`,
    ].join("\n"),
    position: 0,
    hop: 0,
    state: "delivered",
    delivered_via: "chat",
    delivery_error: null,
    request_id: null,
    created_at: now - 50_000,
    updated_at: now - 50_000,
    delivered_at: now - 50_000,
  });

  const finishedDelivery: SessionDelivery = {
    id: "del-1",
    kind: "child_outcome",
    session_id: childId,
    title: "Fix auth retry race",
    outcome: "finished",
    summary: "Resolved the token refresh lock race and verified all 18 tests pass.",
    body: [
      "### Auth retry fix",
      "",
      "Replaced the unsynchronized refresh promise with a single-flight lock.",
      "",
      "- Added regression test for concurrent 401 bursts",
      "- Verified 18/18 unit tests pass",
    ].join("\n"),
    timestamp: now - 90_000,
  };

  const failedDelivery: SessionDelivery = {
    id: "del-2",
    kind: "child_outcome",
    session_id: failedChildId,
    title: "Migrate billing fixtures",
    outcome: "failed",
    summary: "Typecheck failed in packages/api/src/billing.ts (TS2322)",
    body: "Build failed with `TS2322` on line 84 while migrating billing fixtures.",
    timestamp: now - 80_000,
  };

  const waitingDelivery: SessionDelivery = {
    id: "del-3",
    kind: "child_outcome",
    session_id: waitingChildId,
    title: "Deploy staging preview",
    outcome: "waiting",
    waiting_for: "approval",
    summary: "Waiting for human approval",
    body: "Child session is paused waiting for human approval to run `bun run deploy:staging`.",
    timestamp: now - 70_000,
  };

  const relayDelivery: SessionDelivery = {
    id: "del-4",
    kind: "relay",
    session_id: null,
    title: "human relay (ORC web)",
    summary: "Prioritize the billing failure before starting staging deploy.",
    body: "Prioritize the billing failure before starting staging deploy. Keep the staging worker paused until CI is green.",
    sender_kind: "human",
    timestamp: now - 60_000,
  };

  seedThread(
    makeThread(
      parentId,
      "Factory coordinator",
      [
        {
          id: `${parentId}-u1`,
          role: "user",
          content: "Fan out the auth fix, billing migration, and staging preview.",
          timestamp: now - 180_000,
        },
        {
          id: `${parentId}-a1`,
          role: "assistant",
          content: "Started three worker sessions and waiting for their outcomes.",
          timestamp: now - 170_000,
        },
        {
          id: `${parentId}-d1`,
          role: "user",
          content: "ORC delivered a message...",
          deliveries: [finishedDelivery, failedDelivery],
          timestamp: now - 80_000,
        },
        {
          id: `${parentId}-d2`,
          role: "user",
          content: "ORC delivered a message...",
          deliveries: [waitingDelivery],
          timestamp: now - 70_000,
        },
        {
          id: `${parentId}-d3`,
          role: "user",
          content: "ORC delivered a message...",
          deliveries: [relayDelivery],
          timestamp: now - 60_000,
        },
        {
          id: `${parentId}-d4`,
          role: "user",
          content: sessionMessageContext([legacyNotice]),
          timestamp: now - 50_000,
        },
        {
          id: `${parentId}-a2`,
          role: "assistant",
          content: "Auth retry is green; I will inspect the billing TypeScript error next.",
          timestamp: now - 40_000,
        },
      ],
      now - 40_000,
    ),
  );

  await openChatThread(page, parentId, 1440, 900);

  const cards = page.getByTestId("chat-delivery-card");
  await expect(cards).toHaveCount(5);

  for (let i = 0; i < 5; i++) {
    await expect(cards.nth(i)).toHaveAttribute("data-expanded", "false");
    await expect(cards.nth(i).getByTestId("chat-delivery-body")).toHaveCount(0);
  }

  await expect(cards.nth(0)).toHaveAttribute("data-outcome", "finished");
  await expect(cards.nth(0).getByTestId("chat-delivery-outcome")).toHaveText("Finished");
  await expect(cards.nth(1)).toHaveAttribute("data-outcome", "failed");
  await expect(cards.nth(1).getByTestId("chat-delivery-outcome")).toHaveText("Failed");
  await expect(cards.nth(2)).toHaveAttribute("data-outcome", "waiting");
  await expect(cards.nth(2).getByTestId("chat-delivery-outcome")).toHaveText("Waiting · approval");
  await expect(cards.nth(3)).toHaveAttribute("data-outcome", "relay");
  await expect(cards.nth(3).getByTestId("chat-delivery-outcome")).toHaveText("Relay");
  await expect(cards.nth(4)).toHaveAttribute("data-outcome", "stopped");
  await expect(cards.nth(4).getByTestId("chat-delivery-outcome")).toHaveText("Stopped");

  const screenshotDir = process.env.ORC_SCREENSHOT_DIR;
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/deliveries-desktop.png` });
  }

  await cards.nth(0).getByTestId("chat-delivery-toggle").click();
  await expect(cards.nth(0)).toHaveAttribute("data-expanded", "true");
  await expect(cards.nth(0).getByTestId("chat-delivery-body")).toContainText("single-flight lock");

  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/deliveries-desktop-expanded.png` });
  }

  await openChatThread(page, parentId, 390, 844);
  await expect(page.getByTestId("chat-delivery-card")).toHaveCount(5);
  const overflows = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/deliveries-phone.png` });
  }

  const link = page
    .getByTestId("chat-delivery-card")
    .first()
    .getByTestId("chat-delivery-session-link");
  await expect(link).toHaveAttribute("href", `/chat?chatThread=${encodeURIComponent(childId)}`);
  await link.click();
  await expect(page.getByTestId("chat-messages")).toContainText(
    "Resolved the token refresh lock race and verified all 18 tests pass.",
  );
});

test("shows queued agent messages in the pending disclosure with Deliver now and Cancel", async ({
  page,
}) => {
  const now = Date.now();
  const threadId = crypto.randomUUID();
  const childId = crypto.randomUUID();

  seedThread(
    makeThread(
      threadId,
      "Coordinator with pending child notes",
      [
        {
          id: `${threadId}-u1`,
          role: "user",
          content: "Run the release checklist",
          timestamp: now - 30_000,
        },
        {
          id: `${threadId}-a1`,
          role: "assistant",
          content: "Working through the checklist.",
          timestamp: now - 20_000,
        },
      ],
      now - 20_000,
    ),
  );

  let queuedMessages = [
    {
      id: "01J00000000000000000000081",
      project_id: null,
      target_session_id: threadId,
      target_native_id: null,
      target_backend: "codex",
      sender_kind: "system",
      sender_session_id: childId,
      sender_native_id: null,
      sender_backend: "codex",
      sender_label: "child session Build worker",
      body: "[orc child-session id=pw-queue-child outcome=finished]\nDone.",
      delivery: {
        kind: "child_outcome",
        session_id: childId,
        title: "Build worker",
        outcome: "finished",
        summary: "Compiled CLI and web bundles cleanly",
      },
      position: 0,
      hop: 0,
      state: "queued",
      delivered_via: null,
      delivery_error: null,
      request_id: null,
      created_at: now - 5_000,
      updated_at: now - 5_000,
      delivered_at: null,
    },
  ];
  let cancelledId: string | null = null;

  await page.route(`**/api/sessions/live/${threadId}/messages`, (route) =>
    route.fulfill({ json: { messages: queuedMessages } }),
  );
  await page.route("**/api/session-messages/*/cancel", (route) => {
    const id = route.request().url().split("/").slice(-2)[0] ?? null;
    cancelledId = id;
    queuedMessages = queuedMessages.filter((entry) => entry.id !== id);
    return route.fulfill({ json: { id, state: "cancelled" } });
  });

  await openChatThread(page, threadId, 1440, 900);

  const queue = page.getByTestId("chat-message-queue");
  await expect(queue).toBeVisible();
  await expect(page.getByTestId("chat-pending-count")).toContainText("1 pending");
  await page.getByTestId("chat-queue-toggle").click();

  const row = page.getByTestId("chat-queued-session-message");
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("chat-queued-session-sender")).toHaveText("Build worker");
  await expect(row.getByTestId("chat-queued-session-summary")).toContainText(
    "Compiled CLI and web bundles cleanly",
  );
  await expect(row.getByTestId("chat-queued-deliver-now")).toBeVisible();
  await expect(row.getByTestId("chat-queued-deliver-now")).toBeDisabled();

  const screenshotDir = process.env.ORC_SCREENSHOT_DIR;
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/deliveries-queue-desktop.png` });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const phoneQueueOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(phoneQueueOverflow).toBe(false);
  await page.setViewportSize({ width: 1440, height: 900 });

  await row.getByTestId("chat-queued-session-cancel").click();
  await expect.poll(() => cancelledId).toBe("01J00000000000000000000081");
  await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);
});

test("enables and triggers Deliver now on a live steerable turn even with sendWhileRunning=queue", async ({
  page,
  request,
}) => {
  await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ sendWhileRunning: "queue" }) },
  });

  const threadId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const messageId = "01J00000000000000000000082";
  seedThread({
    ...makeThread(threadId, "Steerable queue test", [
      { id: "m-init", role: "user", content: "Start session", timestamp: Date.now() - 10_000 },
      { id: "m-init-reply", role: "assistant", content: "Ready.", timestamp: Date.now() - 9_000 },
    ]),
    capabilities: {
      version: 1,
      source: "adapter",
      resume: true,
      modelSelection: true,
      images: true,
      toolOutput: true,
      approvals: true,
      questions: true,
      livePermissions: true,
      interrupt: true,
      steering: true,
      mcp: true,
      fork: true,
      rollback: false,
      approvalFeedback: true,
      permissionModes: ["default", "plan", "acceptEdits", "bypassPermissions"],
    },
  });

  let deliveredId: string | null = null;
  let queuedMessages = [
    {
      id: messageId,
      project_id: null,
      target_session_id: threadId,
      target_native_id: null,
      target_backend: "claude",
      sender_kind: "system",
      sender_session_id: childId,
      sender_native_id: null,
      sender_backend: "claude",
      sender_label: "child session Test worker",
      body: "[orc child-session id=live-child outcome=finished]\nReady.",
      delivery: {
        kind: "child_outcome",
        session_id: childId,
        title: "Test worker",
        outcome: "finished",
        summary: "Unit suite passed",
      },
      position: 0,
      hop: 0,
      state: "queued",
      delivered_via: null,
      delivery_error: null,
      request_id: null,
      created_at: Date.now() - 2_000,
      updated_at: Date.now() - 2_000,
      delivered_at: null,
    },
  ];

  await page.route(`**/api/sessions/live/${threadId}/messages`, (route) =>
    route.fulfill({ json: { messages: queuedMessages } }),
  );
  await page.route(`**/api/session-messages/${messageId}/deliver`, (route) => {
    deliveredId = messageId;
    queuedMessages = [];
    return route.fulfill({ json: { id: messageId, state: "delivered", delivered_via: "steer" } });
  });

  await openChatThread(page, threadId, 1440, 900);

  const panel = page.getByTestId("chat-panel");
  const release = await holdChatStream(page);
  try {
    await panel.getByTestId("chat-input").fill("Respond after 2500ms. Reply with: RUNNING.");
    await panel.getByTestId("chat-send-button").click();
    await expect(panel).toHaveAttribute("data-streaming", "true");

    await expect(page.getByTestId("chat-message-queue")).toBeVisible();
    await page.getByTestId("chat-queue-toggle").click();
    const deliverButton = page.getByTestId("chat-queued-deliver-now");
    await expect(deliverButton).toBeEnabled();
    await deliverButton.click();
    await expect.poll(() => deliveredId).toBe(messageId);
  } finally {
    await release();
  }
});

test("shows a notify card inline at its chronological position and keeps it after the claim", async ({
  page,
  request,
}) => {
  const now = Date.now();
  const threadId = crypto.randomUUID();
  seedThread(
    makeThread(
      threadId,
      "Notify inline",
      [
        {
          id: `${threadId}-u1`,
          role: "user",
          content: "Morning check-in",
          timestamp: now - 60_000,
        },
        {
          id: `${threadId}-a1`,
          role: "assistant",
          content: "Standing by.",
          timestamp: now - 59_000,
        },
      ],
      now - 59_000,
    ),
  );
  const sent = await request.post("/api/session-messages", {
    headers,
    data: {
      session_id: threadId,
      body: "## Nightly digest\n\nThree PRs merged overnight.",
      mode: "notify",
      title: "Nightly digest",
      summary: "Three PRs merged",
      links: [
        { kind: "task", id: "task-notify-1", label: "Digest task" },
        { kind: "url", url: "https://example.com/report", label: "Report" },
      ],
    },
  });
  expect(sent.status(), await sent.text()).toBe(200);
  const messageId = (await sent.json()).message.id as string;

  await openChatThread(page, threadId, 1440, 900);
  const notices = page.getByTestId("chat-notices");
  await expect(notices).toHaveCount(1);
  const card = notices.getByTestId("chat-delivery-card");
  await expect(card).toHaveAttribute("data-kind", "notify");
  await expect(card.getByTestId("chat-delivery-title")).toHaveText("Nightly digest");
  await expect(card.getByTestId("chat-delivery-outcome")).toHaveText("Notice");
  await expect(card.getByTestId("chat-delivery-summary")).toHaveText("Three PRs merged");
  const order = await page
    .locator('[data-testid="chat-message"], [data-testid="chat-notices"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
  expect(order).toEqual(["chat-message", "chat-message", "chat-notices"]);
  await expect(page.getByTestId("chat-message-queue")).toHaveCount(0);

  await card.getByTestId("chat-delivery-toggle").click();
  await expect(card.getByTestId("chat-delivery-body")).toContainText("Three PRs merged overnight.");
  const links = card.getByTestId("chat-delivery-link");
  await expect(links).toHaveCount(2);
  await expect(links.nth(0)).toHaveAttribute("href", "/tasks/task-notify-1");
  await expect(links.nth(1)).toHaveAttribute("href", "https://example.com/report");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    ),
  ).toBe(false);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Mirror the production lifecycle: a claimed notice stays "delivering" until
  // the turn settles (settleNotes delivers on send, releases back to queued on
  // failure), so completing the claim also delivers it.
  const claimed = spawnSync(
    "bun",
    [
      "-e",
      'import {getSqlite} from "./packages/db/src/client.ts";import {SessionMessageStore} from "./packages/db/src/session-messages.ts";const store=new SessionMessageStore(getSqlite());const messages=store.claimNotify([process.argv[1]]);store.deliver(messages.map((m)=>m.id),"chat");console.log(JSON.stringify(messages.map((m)=>m.id)));',
      threadId,
    ],
    { cwd: repoRoot(), env: process.env, encoding: "utf8", timeout: 10000 },
  );
  expect(claimed.status, claimed.stderr).toBe(0);
  expect(JSON.parse(claimed.stdout)).toEqual([messageId]);
  const inbox = await request.get(`/api/sessions/live/${threadId}/messages`, { headers });
  const stored = ((await inbox.json()).messages as { id: string; state: string }[]).find(
    (message) => message.id === messageId,
  );
  expect(stored?.state).toBe("delivered");
  await page.reload();
  await expect(page.getByTestId("chat-notices").getByTestId("chat-delivery-title")).toHaveText(
    "Nightly digest",
  );
  expect(await page.getByTestId("chat-message").count()).toBe(2);
});

test("@sanity a pressed button changes the job and wakes the agent once with the result", async ({
  page,
  request,
}, info) => {
  const created = await request.post("/api/jobs", {
    headers,
    data: {
      name: "Nightly backup",
      command: "echo ok",
      trigger_type: "cron",
      cron_expr: "0 2 * * *",
      enabled: false,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id: jobId } = await created.json();
  const threadId = crypto.randomUUID();
  const now = Date.now();
  const block = {
    root: "b",
    elements: {
      b: {
        type: "Button",
        props: { label: "Enable job", variant: "primary" },
        on: { press: { action: "job.setEnabled", params: { id: jobId, enabled: true } } },
      },
    },
  };
  seedThread(
    makeThread(threadId, "Nightly backup", [
      { id: `${threadId}-u`, role: "user", content: "Is the backup on?", timestamp: now - 2000 },
      {
        id: `${threadId}-a`,
        role: "assistant",
        content: `The backup job is off. Turn it on?\n\n\`\`\`orc-ui\n${JSON.stringify(block)}\n\`\`\``,
        timestamp: now - 1000,
      },
    ]),
  );
  try {
    await openChatThread(page, threadId, 1440, 900);
    const other = await page.context().newPage();
    await openChatThread(other, threadId, 1440, 900);
    await expect(other.getByTestId("chat-ui-button")).toBeVisible();
    await page.getByTestId("chat-ui-button").click();
    await expect(page.getByTestId("chat-ui-action-result")).toHaveText("Job enabled");

    const card = page.getByTestId("chat-delivery-card");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-kind", "ui_action");
    await expect(card.getByTestId("chat-delivery-title")).toHaveText("Button: Job enabled");
    const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]').last();
    await expect(answer).not.toContainText("The backup job is off");
    await page.screenshot({ path: info.outputPath("button-result-desktop.png") });
    const job = await (await request.get(`/api/jobs/${jobId}`, { headers })).json();
    expect(job.enabled).toBe(true);

    await page.reload();
    await expect(page.getByTestId("chat-delivery-card")).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: info.outputPath("button-result-phone.png") });
    const { messages } = await (
      await request.get(`/api/sessions/live/${threadId}/messages`, { headers })
    ).json();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ state: "delivered", delivery: { kind: "ui_action" } });
    await other.close();
  } finally {
    await request.delete(`/api/jobs/${jobId}`, { headers });
  }
});
