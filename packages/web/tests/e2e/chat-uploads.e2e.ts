import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { mockResumedChat, NOTIFY_CHAT_THREAD } from "./_agent-notifications";
import { openChatHistory, setWorkspaceFolder } from "./_chat-ui";
import { openFinalFormStep, revealFormField } from "./_form-ui";
import { apiDelete, apiGet, apiPatch, apiPost, gotoView, tid } from "./_helpers";

test.beforeEach(async ({ page }) => {
  // Upload fixtures use mock chat; installed model-discovery processes must not
  // outlive the test and keep its temporary workspace open on Windows.
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
});

test("image comparisons stay with the original draft when opening another chat", async ({
  page,
}) => {
  await mockResumedChat(page, "saved-session");
  await page.route("**/api/chat/threads{,?window=tail*}", (route) =>
    route.fulfill({
      json: {
        threads: [
          {
            id: NOTIFY_CHAT_THREAD,
            title: "Migrate billing tables",
            agent: "codex",
            updatedAt: Date.now(),
          },
        ],
      },
    }),
  );
  await gotoView(page, "tasks");
  await page.goto("/tasks?project=all&chat=full");
  const gate = await page.evaluateHandle(() => {
    const read = File.prototype.arrayBuffer;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    File.prototype.arrayBuffer = async function () {
      started.resolve();
      await release.promise;
      return read.call(this);
    };
    return { started: started.promise, release: release.resolve };
  });
  await page.getByTestId("chat-file-input").setInputFiles(
    ["first", "other"].map((content) => ({
      name: "image.png",
      mimeType: "image/png",
      buffer: Buffer.from(content),
    })),
  );
  await gate.evaluate((gate) => gate.started);
  await openChatHistory(page);
  await page
    .locator(`[data-history-id="chat:${NOTIFY_CHAT_THREAD}"]`)
    .getByTestId("chat-resume-thread")
    .click();
  await expect(page.getByTestId("chat-message").last()).toContainText("Resumed.");
  await gate.evaluate((gate) => gate.release());
  await openChatHistory(page);
  const draft = page.locator('[data-history-id^="draft:"]').getByTestId("chat-session-select");
  await expect(draft).toBeVisible();
  await expect(page.getByTestId("chat-remove-attachment")).toHaveCount(0);
  await draft.click();
  await expect(page.getByTestId("chat-remove-attachment")).toHaveCount(2);
});

for (const width of [1440, 390]) {
  test(`repeated image pastes keep distinct content only at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "tasks");
    await page.goto("/tasks?project=all&chat=full");
    const input = page.getByTestId("chat-input");
    await input.fill("Compare the two screenshots");
    const paste = (images: string[], send = false) =>
      input.evaluate(
        (element, { images, send }) => {
          for (const image of images) {
            const data = new DataTransfer();
            data.items.add(new File([image], "image.png", { type: "image/png" }));
            element.dispatchEvent(
              new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
            );
          }
          if (send)
            document.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')?.click();
        },
        { images, send },
      );
    const attachments = page.getByTestId("chat-remove-attachment");
    await paste(["first", "first", "first", "other"]);
    await expect(attachments).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath(`paste-${width}.png`) });
    await attachments.first().click();
    await paste(["first"]);
    await expect(attachments).toHaveCount(2);
    await expect(input).toHaveValue("Compare the two screenshots");
    await paste(["first", "third"], true);
    await expect(page.getByTestId("chat-message-attachments").locator("li")).toHaveCount(3);
    await expect(attachments).toHaveCount(0);
  });

  test(`file-only drafts stay reachable through session history at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "tasks");
    await page.goto("/tasks?project=all&chat=full");
    await page.getByTestId("chat-file-input").setInputFiles({
      name: "draft.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("keep this draft"),
    });
    const newSession = page.getByTestId("chat-history-new");
    if (!(await newSession.isVisible())) await openChatHistory(page);
    await newSession.click();
    await expect(page.getByTestId("chat-attachments")).toHaveCount(0);
    await expect(page.getByTestId("chat-sessions-dialog")).toBeHidden();
    if (!(await page.getByTestId("chat-session-select").isVisible())) await openChatHistory(page);
    await page.getByTestId("chat-session-select").click();
    await expect(page.getByTestId("chat-attachments")).toContainText("draft.txt");
    await expect(page.getByTestId("chat-input")).toHaveValue("");
    await page.getByTestId("chat-remove-attachment").click();
  });
  test(`chat files upload to the workspace, persist in history and keep drafts at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    const cwd = mkdtempSync(join(tmpdir(), "orc-web-uploads-"));
    const project = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("uploads"),
      scope: cwd,
      upload_directory: "incoming",
    });
    try {
      await apiPatch(request, "/settings", { theme: "dark" });
      await page.setViewportSize({ width, height: 900 });
      await gotoView(page, "tasks");
      await page.goto(`/tasks?project=${project.id}&chat=full`);
      await setWorkspaceFolder(page, cwd);
      await page.getByTestId("chat-input").fill("Read the uploaded report");
      let uploadRequests = 0;
      page.on("request", (req) => {
        if (req.url().endsWith("/chat/uploads")) uploadRequests++;
      });
      const bytes = Buffer.from([0, 255, 1, 10]);
      const attach = page.getByTestId("chat-attach-button");
      if (width < 640) expect((await attach.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      const chooser = page.waitForEvent("filechooser");
      await attach.click();
      await (await chooser).setFiles([
        { name: "report.bin", mimeType: "application/octet-stream", buffer: bytes },
        { name: "report.bin", mimeType: "application/octet-stream", buffer: Buffer.from("second") },
      ]);
      await expect(page.getByTestId("chat-attachments")).toContainText("report.bin");
      expect(uploadRequests).toBe(0);
      await expect(page.getByTestId("chat-input")).toHaveValue("Read the uploaded report");
      await expect(attach).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`uploads-staged-${width}.png`) });
      await page.getByTestId("chat-send-button").click();
      await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
      await expect(page.getByTestId("chat-message-attachments")).toContainText("report.bin");
      expect(uploadRequests).toBe(1);
      const id = new URL(page.url()).searchParams.get("chatThread");
      const threads = await apiGet<Array<{ id: string }>>(request, "/chat/threads");
      const threadId = id || threads[0]?.id;
      const thread = await apiGet<ChatThread>(request, `/chat/threads/${threadId}`);
      const files = thread.messages[0]?.attachments ?? [];
      expect(files).toHaveLength(2);
      expect(files[0]?.path).toContain(join(cwd, "incoming", thread.id));
      expect(files[0]?.path).not.toBe(files[1]?.path);
      expect(readFileSync(files[0]?.path ?? "")).toEqual(bytes);
      await page.reload();
      await expect(page.getByTestId("chat-message-attachments")).toContainText("report.bin");
      await apiPatch(request, "/settings", { theme: "light" });
      await page.reload();
      // setInputFiles can bypass a disabled input while the linked thread is restoring.
      await expect(page.getByTestId("chat-message-attachments")).toContainText("report.bin");
      await expect(page.getByTestId("chat-input")).toBeEnabled();
      await page.getByTestId("chat-file-input").setInputFiles({
        name: "follow-up.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("more data"),
      });
      await page.getByTestId("chat-send-button").click();
      await expect(page.getByTestId("chat-message-attachments")).toHaveCount(2);
      await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
      await page.screenshot({ path: testInfo.outputPath(`uploads-history-light-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    } finally {
      await page.goto("about:blank");
      await apiDelete(request, `/projects/${project.id}?ttl_days=0`);
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}

test("project upload directory saves, reopens and clears to the workspace default", async ({
  page,
  request,
}) => {
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("upload-setting"),
  });
  try {
    await gotoView(page, "projects");
    const row = page.locator(`[data-testid="project-row"][data-project-id="${project.id}"]`);
    for (const value of ["incoming-files", ""]) {
      await row.click();
      const field = page.getByTestId("edit-project-upload-directory");
      await revealFormField(page, field);
      await field.fill(value);
      await openFinalFormStep(page);
      await page.getByTestId("edit-project-submit").click();
      await expect(page.getByTestId("edit-project-dialog")).toBeHidden();
      expect(
        (await apiGet<{ upload_directory: string | null }>(request, `/projects/${project.id}`))
          .upload_directory,
      ).toBe(value || null);
      await row.click();
      await revealFormField(page, field);
      await expect(field).toHaveValue(value);
      await page.keyboard.press("Escape");
    }
  } finally {
    await apiDelete(request, `/projects/${project.id}?ttl_days=0`);
  }
});

test("queued attachments remain bound to their message and can warn before losing a staged selection", async ({
  page,
  request,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-upload-queue-"));
  try {
    await gotoView(page, "tasks");
    await page.goto("/tasks?chat=full");
    await setWorkspaceFolder(page, cwd);
    await page.getByTestId("chat-input").fill("Respond after 1000ms");
    await page.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
    await page.getByTestId("chat-file-input").setInputFiles({
      name: "queued.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("queued attachment"),
    });
    await page.getByTestId("chat-input").fill("Read the queued file");
    await page.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("chat-message-attachments")).toContainText("queued.txt");
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    const threadId = new URL(page.url()).searchParams.get("chatThread");
    expect(threadId).not.toBeNull();
    const thread = await apiGet<ChatThread>(request, `/chat/threads/${threadId}`);
    const message = thread.messages.find((entry) => entry.attachments?.length);
    expect(message?.content).toBe("Read the queued file");
    expect(readFileSync(message?.attachments?.[0]?.path ?? "", "utf8")).toBe("queued attachment");
    await page.getByTestId("chat-input").fill("Respond after 10000ms");
    await page.getByTestId("chat-send-button").click();
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "true");
    await page.getByTestId("chat-file-input").setInputFiles({
      name: "restored.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("after reload"),
    });
    await page.getByTestId("chat-input").fill("Read restored attachment");
    await page.getByTestId("chat-send-button").click();
    await page.getByTestId("chat-cancel-button").click();
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    await expect(page.getByTestId("chat-pending-count")).toContainText("Paused");
    await page.reload();
    await expect(page.getByTestId("chat-pending-count")).toContainText("Paused");
    await page.getByTestId("chat-queue-toggle").click();
    await page.getByTestId("chat-queued-force").click();
    await expect(page.getByTestId("chat-message-attachments").last()).toContainText("restored.txt");
    await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
    const restored = await apiGet<ChatThread>(request, `/chat/threads/${threadId}`);
    const attachments = restored.messages.filter(
      (m) => m.role === "user" && m.content === "Read restored attachment",
    );
    expect(attachments).toHaveLength(1);
    expect(readFileSync(attachments[0]?.attachments?.[0]?.path ?? "", "utf8")).toBe("after reload");
    await page
      .getByTestId("chat-file-input")
      .setInputFiles({ name: "staged.txt", mimeType: "text/plain", buffer: Buffer.from("staged") });
    const dialog = page.waitForEvent("dialog");
    const reload = page.reload();
    await (await dialog).dismiss();
    await reload.catch(() => {});
    await expect(page.getByTestId("chat-attachments")).toContainText("staged.txt");
    await page.getByRole("button", { name: "Remove staged.txt", exact: true }).click();
  } finally {
    await page.goto("about:blank");
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("oversized files preserve the draft and an admission error keeps files with the queued message", async ({
  page,
}) => {
  await gotoView(page, "tasks");
  await page.goto("/tasks?chat=full");
  await page.getByTestId("chat-input").fill("Keep my draft");
  await page.getByTestId("chat-file-input").setInputFiles({
    name: "too-large.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(20_000_001),
  });
  await expect(page.getByTestId("chat-panel")).toContainText("20 MB");
  await expect(page.getByTestId("chat-input")).toHaveValue("Keep my draft");
  await page
    .getByTestId("chat-file-input")
    .setInputFiles({ name: "keep.txt", mimeType: "text/plain", buffer: Buffer.from("keep") });
  let uploads = 0;
  let resent: Buffer | null = null;
  await page.route("**/api/chat/uploads", async (route) => {
    uploads++;
    if (uploads === 1)
      return route.fulfill({ status: 400, json: { error: "Upload folder is not writable" } });
    resent = route.request().postDataBuffer();
    return route.fallback();
  });
  await page.getByTestId("chat-send-button").click();
  await expect(page.getByTestId("chat-panel")).toContainText("Upload folder is not writable");
  // The rejected send returns to the queue with its file attached; forcing it
  // re-uploads the same file instead of losing it.
  await expect(page.getByTestId("chat-pending-count")).toContainText("Paused");
  if ((await page.getByTestId("chat-message-queue").getAttribute("open")) === null)
    await page.getByTestId("chat-queue-toggle").click();
  await expect(page.getByTestId("chat-queued-content")).toContainText("Keep my draft");
  await page.getByTestId("chat-queued-force").click();
  await expect(page.getByTestId("chat-panel")).toHaveAttribute("data-streaming", "false");
  await expect(page.getByTestId("chat-message-content").last()).toContainText("Keep my draft");
  expect(uploads).toBe(2);
  expect(resent?.toString("utf8")).toContain("keep.txt");
});
