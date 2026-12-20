import {
  CHAT_QUESTION_DISMISS_ANSWER,
  ChatSettingsSchema,
  type ChatThread,
} from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { chooseChatAgent, openChatActions, openChatSettings, settingsSection } from "./_chat-ui";
import { API_SECRET, gotoView } from "./_helpers";

for (const { width, mainChat } of [
  { width: 390, mainChat: false },
  { width: 1440, mainChat: false },
  { width: 1440, mainChat: true },
]) {
  const title = mainChat
    ? "chat answers approvals/questions on the Chat page"
    : `chat answers approvals/questions and exposes quiet continuation icons at ${width}px`;
  test(title, async ({ page, request }, testInfo) => {
    const config = ChatSettingsSchema.parse({ agent: "codex", permissionMode: "default" });
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { chat: config },
    });
    const thread: ChatThread = {
      id: "10000000-0000-4000-8000-000000000001",
      title: "Interactive validation",
      config,
      backend: "codex-cli",
      runtimeId: "native-icons",
      sourceId: "source-icons",
      cwd: "/fixture",
      host: null,
      messages: [],
      updatedAt: Date.now(),
    };
    await page.addInitScript(
      ({ thread, dismissAnswer }) => {
        const original = window.fetch.bind(window);
        const encoder = new TextEncoder();
        let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
        const emit = (event: unknown) =>
          stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        const state = {
          body: {} as Record<string, unknown>,
          permission: {} as Record<string, unknown>,
          answer: {} as Record<string, unknown>,
        };
        Object.assign(window, { chatInteractionTest: state });
        window.fetch = async (input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            location.href,
          );
          if (url.pathname === "/api/chat/stream") {
            state.body = JSON.parse(String(init?.body));
            thread.config.permissionMode = state.body
              .permissionMode as typeof thread.config.permissionMode;
            return new Response(
              new ReadableStream({
                start(controller) {
                  stream = controller;
                  emit({
                    type: "thread",
                    thread: { ...thread, runtimeId: null },
                    runId: "10000000-0000-4000-8000-000000000002",
                  });
                  emit({
                    type: "permission_request",
                    data: {
                      requestId: "approval-1",
                      tool: `command_${"tool".repeat(60)}`,
                      command: `echo harmless ${"/very-long-command-without-spaces".repeat(30)}`,
                    },
                  });
                  emit({
                    type: "question_request",
                    data: {
                      requestId: "question-1",
                      questions: [
                        {
                          id: "color",
                          header: "Color preference for the deployment preview environment",
                          question: `Choose a color for deployment ${"preview-build-".repeat(12)}final.`,
                          options: [
                            { label: "Blue", description: `Use blue for ${"a".repeat(180)}.` },
                          ],
                        },
                        {
                          id: "colors",
                          header: "Colors",
                          question: "Choose colors",
                          multiSelect: true,
                          options: [
                            { label: "Red", description: "Use red" },
                            { label: "Blue", description: "Use blue" },
                          ],
                        },
                      ],
                    },
                  });
                },
              }),
              { headers: { "Content-Type": "text/event-stream" } },
            );
          }
          if (url.pathname.endsWith("/permission")) {
            state.permission = JSON.parse(String(init?.body));
            emit({ type: "request_resolved", requestId: "approval-1" });
            return Response.json({ ok: true });
          }
          if (url.pathname.endsWith("/answer")) {
            state.answer = JSON.parse(String(init?.body));
            const answers = (state.answer.answers ?? {}) as Record<string, string[]>;
            const line = (id: string, label: string) => {
              const values = answers[id] ?? [];
              const text = values.includes(dismissAnswer)
                ? "(dismissed)"
                : values.join(", ") || "(no answer)";
              return `${label}: ${text}`;
            };
            const message = {
              id: "answer-message",
              role: "user" as const,
              content: [line("color", "Choose a color"), line("colors", "Choose colors")].join(
                "\n",
              ),
              timestamp: Date.now(),
            };
            thread.messages.push(message);
            emit({ type: "interjection", message });
            emit({
              type: "thread",
              thread: { ...thread, messages: thread.messages.slice(-1) },
              runId: "10000000-0000-4000-8000-000000000002",
            });
            emit({ type: "turn", turn: { startedAt: Date.now() } });
            emit({ type: "request_resolved", requestId: "question-1" });
            emit({ type: "text", text: "Blue accepted" });
            emit({ type: "session", runtimeId: thread.runtimeId });
            emit({ type: "done" });
            stream?.close();
            thread.messages.push({
              id: "answer",
              role: "assistant",
              content: "Blue accepted",
              timestamp: Date.now(),
            });
            return Response.json({ ok: true, message });
          }
          if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
          return original(input, init);
        };
      },
      { thread, dismissAnswer: CHAT_QUESTION_DISMISS_ANSWER },
    );
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    const terminal = {
      id: "icon-terminal",
      kind: "codex",
      name: "Codex",
      cwd: "/fixture",
      host: null,
      status: "running",
      pid: 4242,
      exit_code: null,
      live_session_id: "source-icons",
      created_at: new Date().toISOString(),
    };
    await page.route(/\/api\/terminals(?:\?.*)?$/, (route) =>
      route.fulfill({
        json:
          route.request().method() === "POST"
            ? terminal
            : {
                enabled: true,
                ready: true,
                reason: null,
                host: null,
                launchers: ["codex", "shell"],
                terminals: [terminal],
              },
      }),
    );
    await page.route("**/api/sessions/live?**", (route) =>
      route.fulfill({
        json: {
          sessions: [
            {
              id: "source-icons",
              agent: "codex",
              session_id: "native-icons",
              host: null,
              cwd: "/fixture",
              status: "stopped",
              project_id: null,
              task: null,
            },
          ],
        },
      }),
    );
    await page.route("**/api/chat/threads{,?window=tail}", (route) =>
      route.fulfill({ json: thread }),
    );
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await gotoView(page, "activity");
    await page.goto(mainChat ? "/chat" : "/?chat=open");
    if (mainChat) {
      await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-chat-surface", "page");
    }
    await openChatSettings(page, "customize");
    await page.getByTestId("chat-permission-mode").selectOption("bypassPermissions");
    await page.keyboard.press("Escape");
    await page.getByTestId("chat-input").filter({ visible: true }).fill("Approval and question");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-permission").filter({ visible: true })).toContainText(
      "echo harmless",
    );
    const permission = page.getByTestId("chat-permission").filter({ visible: true });
    await expect
      .poll(() => permission.evaluate((card) => card.scrollWidth - card.clientWidth))
      .toBe(0);
    const containment = await permission.evaluate((card) => {
      const panel = card.closest('[data-testid="chat-panel"]');
      if (!panel) throw new Error("Missing chat panel");
      const composer = panel.querySelector('[data-testid="chat-input"]');
      if (!composer) throw new Error("Missing composer");
      const bounds = card.getBoundingClientRect();
      const column = composer.getBoundingClientRect();
      const panelBounds = panel.getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        columnLeft: column.left,
        columnRight: column.right,
        panelLeft: panelBounds.left,
        panelRight: panelBounds.right,
      };
    });
    expect(containment.left).toBeGreaterThanOrEqual(containment.panelLeft);
    expect(containment.right).toBeLessThanOrEqual(containment.panelRight);
    expect(containment.left).toBeGreaterThanOrEqual(containment.columnLeft - 40);
    expect(containment.right).toBeLessThanOrEqual(containment.columnRight + 40);
    if (process.env.ORC_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ORC_SCREENSHOT_DIR}/approval-${width}-${mainChat ? "page" : "pane"}.png`,
      });
    const question = page.getByTestId("chat-question");
    await expect(question).toBeVisible();
    await expect
      .poll(() => question.evaluate((form) => form.scrollWidth - form.clientWidth))
      .toBe(0);
    // Collapsing only folds the card: the request stays pending and the transcript is readable.
    await page.getByTestId("chat-question-collapse").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question-collapsed")).toBeVisible();
    await expect(page.getByTestId("chat-question")).toBeHidden();
    await expect(page.getByTestId("chat-question-expand")).toBeFocused();
    // The bar and the expanded card sit below the transcript instead of over it.
    const messagesBox = await page.getByTestId("chat-messages").boundingBox();
    const barBox = await page.getByTestId("chat-question-collapsed").boundingBox();
    expect(messagesBox && barBox && barBox.y >= messagesBox.y + messagesBox.height - 2).toBe(true);
    expect(barBox?.width ?? 0).toBeLessThanOrEqual(messagesBox?.width ?? 0);
    await page.screenshot({ path: testInfo.outputPath(`chat-question-collapsed-${width}.png`) });
    await page.getByTestId("chat-question-expand").click();
    await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeVisible();
    await expect(page.getByTestId("chat-question-collapsed")).toHaveCount(0);
    const expandedBox = await page.getByTestId("chat-question").boundingBox();
    const expandedMessages = await page.getByTestId("chat-messages").boundingBox();
    expect(
      expandedMessages &&
        expandedBox &&
        expandedBox.y >= expandedMessages.y + expandedMessages.height - 2,
    ).toBe(true);
    expect(expandedBox?.width).toBe(barBox?.width);
    await expect(page.getByTestId("chat-send-outcome").filter({ visible: true })).toHaveText(
      `command_${"tool".repeat(60)} permission pending · sends queue`,
    );
    // A running turn owns the session: resuming it in a terminal waits for idle.
    await openChatActions(page);
    await expect(
      page.getByTestId("chat-continue-terminal").filter({ visible: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.getByTestId("chat-permission-allow").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-permission")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath(`chat-question-expanded-${width}.png`) });
    // Several questions become a tabbed wizard: one step at a time, answers kept.
    await expect(page.getByTestId("chat-question-step")).toHaveText("Question 1 of 2");
    await expect(page.getByTestId("chat-question-tab-0")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("chat-question-submit")).toBeDisabled();
    await page.getByTestId("chat-question-answer").filter({ visible: true }).fill("Blue");
    const next = page.getByTestId("chat-question-next");
    await expect(next).toBeEnabled();
    await next.click();
    await expect(page.getByTestId("chat-question-step")).toHaveText("Question 2 of 2");
    await expect(page.getByTestId("chat-question-tab-1")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("chat-question-next")).toHaveCount(0);
    const checkboxes = page.locator('input[type="checkbox"]').filter({ visible: true });
    await expect(checkboxes).toHaveCount(2);
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    // Tabs jump back and forth without losing the answers; arrows move between tabs.
    await page.getByTestId("chat-question-tab-0").click();
    await expect(page.getByTestId("chat-question-answer").filter({ visible: true })).toBeVisible();
    await page.getByTestId("chat-question-tab-0").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("chat-question-tab-1")).toBeFocused();
    await expect(page.getByTestId("chat-question-tab-1")).toHaveAttribute("aria-selected", "true");
    await expect(checkboxes.nth(0)).toBeChecked();
    await expect(checkboxes.nth(1)).toBeChecked();
    await page.screenshot({ path: testInfo.outputPath(`chat-question-${width}.png`) });
    await page.getByTestId("chat-question-submit").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeEnabled();
    const state = await page.evaluate(
      () =>
        (
          window as unknown as {
            chatInteractionTest: { body: unknown; permission: unknown; answer: unknown };
          }
        ).chatInteractionTest,
    );
    expect(state.body).toMatchObject({ permissionMode: "bypassPermissions" });
    expect(state.permission).toEqual({ requestId: "approval-1", decision: "approved" });
    expect(state.answer).toEqual({
      requestId: "question-1",
      answers: { color: ["Blue"], colors: ["Red", "Blue"] },
    });
    // The answer recorded cleanly: no error banner behind the vanished form.
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    if (mainChat) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      return;
    }
    await openChatActions(page);
    const toTerminal = page.getByTestId("chat-continue-terminal").filter({ visible: true });
    await expect(toTerminal).toHaveAttribute("aria-label", "Continue in terminal");
    await toTerminal.focus();
    if (await page.getByTestId("chat-actions-menu").isVisible()) {
      await expect(toTerminal).toHaveText("Continue in terminal");
    } else {
      await expect(page.getByTestId("action-help-content")).toContainText("Continue in terminal");
      await expect(toTerminal).toHaveText("");
    }
    await expect(toTerminal).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`chat-interactions-${width}.png`) });
    await toTerminal.click();
    await expect(page).toHaveURL(/sessionTerminal=icon-terminal/);
    await expect(page.getByTestId("terminal-viewport").filter({ visible: true })).toBeVisible();
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeHidden();
    await page.getByTestId("chat-terminal-back").click();
    await expect(page).not.toHaveURL(/sessionTerminal=/);
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

for (const width of [390, 1440]) {
  test(`chat approvals allow for the session, deny with a reason and review a plan at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    const config = ChatSettingsSchema.parse({ agent: "claude", permissionMode: "plan" });
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { chat: config },
    });
    const thread: ChatThread = {
      id: "10000000-0000-4000-8000-000000000021",
      title: "Approval cards",
      config,
      backend: "claude",
      runtimeId: "native-approvals",
      sourceId: "source-approvals",
      cwd: "/fixture",
      host: null,
      messages: [],
      updatedAt: Date.now(),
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
    };
    await page.addInitScript(
      ({ thread }) => {
        const original = window.fetch.bind(window);
        const encoder = new TextEncoder();
        let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
        const emit = (event: unknown) =>
          stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        const state = { calls: [] as unknown[] };
        Object.assign(window, { chatApprovalTest: state });
        const requests = [
          { requestId: "approval-2", tool: "Bash", command: '{"command":"npm install"}' },
          {
            requestId: "plan-1",
            tool: "ExitPlanMode",
            command: "{}",
            input: { plan: "## Add a health check\n\n- Edit `server.ts`\n- Add a test" },
            allowSession: false,
          },
        ];
        window.fetch = async (input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            location.href,
          );
          if (url.pathname === "/api/chat/stream") {
            return new Response(
              new ReadableStream({
                start(controller) {
                  stream = controller;
                  emit({
                    type: "thread",
                    thread: { ...thread, runtimeId: null },
                    runId: "10000000-0000-4000-8000-000000000022",
                  });
                  emit({ type: "capabilities", capabilities: thread.capabilities });
                  emit({
                    type: "permission_request",
                    data: {
                      requestId: "approval-1",
                      tool: "Bash",
                      command: '{"command":"npm test"}',
                      allowSession: true,
                    },
                  });
                },
              }),
              { headers: { "Content-Type": "text/event-stream" } },
            );
          }
          if (url.pathname.endsWith("/permission-mode")) {
            const body = JSON.parse(String(init?.body));
            state.calls.push({ mode: body.mode });
            thread.config.permissionMode = body.mode;
            return Response.json(thread);
          }
          if (url.pathname.endsWith("/permission")) {
            const body = JSON.parse(String(init?.body));
            state.calls.push(body);
            emit({ type: "request_resolved", requestId: body.requestId });
            const next = requests.shift();
            if (next) emit({ type: "permission_request", data: next });
            else {
              emit({ type: "text", text: "Plan approved" });
              emit({ type: "session", runtimeId: thread.runtimeId });
              emit({ type: "done" });
              stream?.close();
            }
            return Response.json({ ok: true });
          }
          if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
          return original(input, init);
        };
      },
      { thread, dismissAnswer: CHAT_QUESTION_DISMISS_ANSWER },
    );
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.route("**/api/chat/threads{,?window=tail}", (route) =>
      route.fulfill({ json: thread }),
    );
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "activity");
    await page.goto("/?chat=open");
    await page.getByTestId("chat-input").filter({ visible: true }).fill("Plan a health check");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    const visible = (id: string) => page.getByTestId(id).filter({ visible: true });
    await expect(visible("chat-permission")).toContainText("npm test");
    await visible("chat-permission-allow-session").click();
    await expect(visible("chat-permission")).toContainText("npm install");
    await visible("chat-permission-deny-reason").click();
    await visible("chat-approval-feedback").fill("use bun install");
    await page.screenshot({ path: testInfo.outputPath(`chat-deny-reason-${width}.png`) });
    await visible("chat-approval-feedback-send").click();
    await expect(visible("chat-plan-review")).toContainText("Add a health check");
    await expect(visible("chat-plan-review").locator("h2")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`chat-plan-review-${width}.png`) });
    await visible("chat-plan-approve-edits").click();
    await expect(visible("chat-messages").getByText("Plan approved")).toBeVisible();
    const state = await page.evaluate(
      () => (window as unknown as { chatApprovalTest: { calls: unknown[] } }).chatApprovalTest,
    );
    expect(state.calls).toEqual([
      { requestId: "approval-1", decision: "session" },
      { requestId: "approval-2", decision: "denied", feedback: "use bun install" },
      { mode: "acceptEdits" },
      { requestId: "plan-1", decision: "approved" },
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });

  test(`chat question can be dismissed without picking an option at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    const config = ChatSettingsSchema.parse({ agent: "codex", permissionMode: "default" });
    await request.patch("/api/settings", {
      headers: { Authorization: `Bearer ${API_SECRET}` },
      data: { chat: config },
    });
    const thread: ChatThread = {
      id: "10000000-0000-4000-8000-000000000011",
      title: "Dismiss validation",
      config,
      backend: "codex-cli",
      runtimeId: "native-dismiss",
      sourceId: "source-dismiss",
      cwd: "/fixture",
      host: null,
      messages: [],
      updatedAt: Date.now(),
    };
    await page.addInitScript(
      ({ thread, dismissAnswer }) => {
        const original = window.fetch.bind(window);
        const encoder = new TextEncoder();
        let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
        const emit = (event: unknown) =>
          stream?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        const state = { answer: {} as Record<string, unknown> };
        Object.assign(window, { chatDismissTest: state });
        window.fetch = async (input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            location.href,
          );
          if (url.pathname === "/api/chat/stream") {
            return new Response(
              new ReadableStream({
                start(controller) {
                  stream = controller;
                  emit({
                    type: "thread",
                    thread: { ...thread, runtimeId: null },
                    runId: "10000000-0000-4000-8000-000000000012",
                  });
                  emit({
                    type: "question_request",
                    data: {
                      requestId: "question-dismiss-1",
                      questions: [
                        {
                          id: "color",
                          header: "Color",
                          question: "Choose a color",
                          options: [
                            { label: "Blue", description: "Use blue" },
                            { label: "Green", description: "Use green" },
                          ],
                        },
                        {
                          id: "colors",
                          header: "Colors",
                          question: "Choose colors",
                          multiSelect: true,
                          options: [{ label: "Red", description: "Use red" }],
                        },
                      ],
                    },
                  });
                },
              }),
              { headers: { "Content-Type": "text/event-stream" } },
            );
          }
          if (url.pathname.endsWith("/answer")) {
            state.answer = JSON.parse(String(init?.body));
            const answers = (state.answer.answers ?? {}) as Record<string, string[]>;
            const line = (id: string, label: string) => {
              const values = answers[id] ?? [];
              const text = values.includes(dismissAnswer)
                ? "(dismissed)"
                : values.join(", ") || "(no answer)";
              return `${label}: ${text}`;
            };
            const message = {
              id: "dismiss-message",
              role: "user" as const,
              content: [line("color", "Choose a color"), line("colors", "Choose colors")].join(
                "\n",
              ),
              timestamp: Date.now(),
            };
            thread.messages.push(message);
            emit({ type: "interjection", message });
            emit({
              type: "thread",
              thread: { ...thread, messages: thread.messages.slice(-1) },
              runId: "10000000-0000-4000-8000-000000000012",
            });
            emit({ type: "turn", turn: { startedAt: Date.now() } });
            emit({ type: "request_resolved", requestId: "question-dismiss-1" });
            emit({ type: "text", text: "Continuing without an answer" });
            emit({ type: "session", runtimeId: thread.runtimeId });
            emit({ type: "done" });
            stream?.close();
            thread.messages.push({
              id: "dismissed",
              role: "assistant",
              content: "Continuing without an answer",
              timestamp: Date.now(),
            });
            return Response.json({ ok: true, message });
          }
          if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
          return original(input, init);
        };
      },
      { thread, dismissAnswer: CHAT_QUESTION_DISMISS_ANSWER },
    );
    await page.route("**/api/chat/models?**", (route) =>
      route.fulfill({ json: { models: [], warning: null } }),
    );
    await page.route("**/api/chat/threads{,?window=tail}", (route) =>
      route.fulfill({ json: thread }),
    );
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "activity");
    await page.goto("/?chat=open");
    await page.getByTestId("chat-input").filter({ visible: true }).fill("Ask me something");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeVisible();
    // Nothing is selected yet: answering stays blocked, but dismissing is available.
    await expect(page.getByTestId("chat-question-submit").filter({ visible: true })).toBeDisabled();
    await page.getByTestId("chat-question-help").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question-help-content")).toContainText(
      "type your own answer",
    );
    await page.keyboard.press("Escape");
    await page.screenshot({ path: testInfo.outputPath(`chat-question-dismiss-${width}.png`) });
    await page.getByTestId("chat-question-dismiss").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-question").filter({ visible: true })).toBeHidden();
    await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeEnabled();
    const state = await page.evaluate(
      () => (window as unknown as { chatDismissTest: { answer: unknown } }).chatDismissTest,
    );
    expect(state.answer).toEqual({
      requestId: "question-dismiss-1",
      answers: {
        color: [CHAT_QUESTION_DISMISS_ANSWER],
        colors: [CHAT_QUESTION_DISMISS_ANSWER],
      },
    });
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test("permission defaults persist through Settings reload", async ({ page }) => {
  await gotoView(page, "settings");
  await settingsSection(page, "chat");
  const selector = page.getByTestId("chat-permission-mode");
  await selector.selectOption("bypassPermissions");
  await page.getByTestId("chat-settings-save").click();
  await expect(page.getByTestId("chat-settings-feedback")).toContainText("saved");
  await page.reload();
  await expect(selector).toHaveValue("bypassPermissions");
  await selector.selectOption("default");
  await page.getByTestId("chat-settings-save").click();
});

for (const width of [1440, 390]) {
  test(`child session report policy persists through Settings reload at ${width}px`, async ({
    page,
    request,
  }) => {
    const auth = { Authorization: `Bearer ${API_SECRET}` };
    const initial = (await (await request.get("/api/settings", { headers: auth })).json()) as {
      chat?: { spawnNotify?: string };
    };
    try {
      await page.setViewportSize({ width, height: 900 });
      await gotoView(page, "settings");
      await settingsSection(page, "chat");
      await page.getByTestId("chat-spawn-notify").selectOption("final");
      await page.getByTestId("chat-settings-save").click();
      await expect(page.getByTestId("chat-settings-feedback")).toContainText("Chat defaults saved");
      await page.reload();
      await settingsSection(page, "chat");
      await expect(page.getByTestId("chat-spawn-notify")).toHaveValue("final");
    } finally {
      await request.patch("/api/settings", {
        headers: auth,
        data: { chat: { ...initial.chat, spawnNotify: initial.chat?.spawnNotify } },
      });
    }
  });
}

test("switching to an ACPX agent keeps its native permission policy", async ({ page, request }) => {
  await request.patch("/api/settings", {
    headers: { Authorization: `Bearer ${API_SECRET}` },
    data: { chat: ChatSettingsSchema.parse({ permissionMode: "bypassPermissions" }) },
  });
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  let sent: Record<string, unknown> | undefined;
  await page.route("**/api/chat/stream", (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({
      contentType: "text/event-stream",
      body: 'data: {"type":"text","text":"Native policy"}\n\ndata: {"type":"done"}\n\n',
    });
  });
  await gotoView(page, "activity");
  await page.goto("/?chat=open");
  await chooseChatAgent(page, "gemini");
  await page.getByTestId("chat-input").filter({ visible: true }).fill("Use native policy");
  await page.getByTestId("chat-send-button").filter({ visible: true }).click();
  await expect(page.getByTestId("chat-input").filter({ visible: true })).toBeEnabled();
  expect(sent).toMatchObject({ agent: "gemini" });
  expect(sent).not.toHaveProperty("permissionMode");
});
