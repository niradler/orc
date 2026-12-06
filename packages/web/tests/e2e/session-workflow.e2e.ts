import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NotificationPage } from "@orc/core/notifications";
import { expect, test } from "@playwright/test";
import { LIVE_REGISTRY_DIR, writeRegistration } from "../../../core/src/live-session";
import { pauseBrowserClock } from "./_clock";
import { API_BASE, AUTH_HEADERS, apiDelete, apiGet, apiPost, gotoView, tid } from "./_helpers";

for (const width of [1440, 390]) {
  test(`@sanity agent journey preserves scope, task association and resume actions at ${width}px`, async ({
    page,
    request,
    context,
  }, testInfo) => {
    const cwd = mkdtempSync(join(tmpdir(), "orc-session-workflow-"));
    const externalId = crypto.randomUUID();
    let projectId: string | undefined;
    let taskId: string | undefined;
    let secondTaskId: string | undefined;
    try {
      const projectName = tid("session-workflow");
      execFileSync("git", ["init", cwd], { timeout: 10000, stdio: "pipe" });
      execFileSync(
        "git",
        ["-C", cwd, "remote", "add", "origin", `https://example.invalid/${projectName}.git`],
        { timeout: 10000 },
      );
      const project = await apiPost<{ id: string }>(request, "/projects", {
        name: projectName,
        scope: cwd,
      });
      projectId = project.id;
      const task = await apiPost<{ id: string; title: string }>(request, "/tasks", {
        title: tid("Review terminal continuity"),
        project_id: project.id,
        status: "blocked",
      });
      taskId = task.id;
      const secondTask = await apiPost<{ id: string; title: string }>(request, "/tasks", {
        title: "Verify restored session",
        project_id: project.id,
      });
      secondTaskId = secondTask.id;
      const title = tid("Native conversation");
      const transcript = join(cwd, "session.jsonl");
      writeFileSync(
        transcript,
        `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect the terminal workflow" }] } })}\n`,
      );
      mkdirSync(LIVE_REGISTRY_DIR, { recursive: true });
      const registration = {
        backend: "codex",
        externalId,
        pid: process.pid,
        title,
        cwd,
        transcriptPath: transcript,
        status: "running" as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      writeRegistration(registration);
      await apiPost(request, "/sessions/live/sync", {});
      const live = await apiGet<{ sessions: { id: string; session_id: string }[] }>(
        request,
        "/sessions/live?active=false",
      );
      const session = live.sessions.find((item) => item.session_id === externalId);
      expect(session).toBeDefined();
      await page.setViewportSize({ width, height: 950 });
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await gotoView(page, "sessions");
      await page.goto(`/chat?project=${project.id}&sessionList=show`);
      const row = page.locator(
        `[data-testid="chat-history-row"][data-history-id="native:${session?.id}"]`,
      );
      await expect(row).toBeVisible();
      await page.goto(`/chat?project=${project.id}&sessionView=${session?.id}`);
      const detail = page.getByTestId("session-view");
      await expect(detail.getByTestId("transcript-turn")).toContainText(
        "Inspect the terminal workflow",
      );
      await expect(detail.getByTestId("open-chat-resume")).toHaveText("Continue in chat");
      await detail.getByTestId("copy-resume").click();
      await expect(detail.getByTestId("resume-feedback")).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
        `codex resume ${externalId}`,
      );
      await detail.getByTestId("link-task").click();
      const picker = page.getByTestId("session-task-dialog");
      await picker.getByTestId("session-task-search").fill(task.title);
      await picker.getByTestId("session-task-option").click();
      await expect(picker).toBeHidden();
      await expect(detail.getByTestId("detail-open-task")).toHaveText(task.title);
      await expect(detail).toContainText("Blocked");
      await detail.getByTestId("link-task").click();
      await picker.getByTestId("session-task-search").fill(secondTask.title);
      await picker.getByTestId("session-task-option").click();
      await expect(picker).toBeHidden();
      await page.goto(`/chat?project=${project.id}&sessionView=${session?.id}&inspector=overview`);
      const attached = page.getByTestId("session-inspector-tasks");
      await attached.locator("summary").click();
      await expect(attached.getByTestId("session-inspector-tasks-link")).toHaveCount(2);
      await attached.screenshot({ path: testInfo.outputPath(`session-two-tasks-${width}.png`) });
      await attached
        .getByTestId("session-inspector-tasks-link")
        .filter({ hasText: secondTask.title })
        .click();
      const linked = page.getByTestId("task-session-row").filter({ hasText: title });
      await expect(linked).toBeVisible();
      await page.getByTestId("task-sessions").screenshot({
        path: testInfo.outputPath(`task-attached-session-${width}.png`),
      });
      await page.goto(`/chat?project=${project.id}&sessionView=${session?.id}`);
      const firstTask = detail.getByTestId("detail-open-task").filter({ hasText: task.title });
      await expect(firstTask).toBeVisible();

      let releaseTasks = () => {};
      const taskModule = new Promise<void>((resolve) => {
        releaseTasks = resolve;
      });
      let taskModuleRequests = 0;
      await page.route("**/assets/Tasks-*.js", async (route) => {
        taskModuleRequests++;
        await taskModule;
        await route.continue();
      });
      await pauseBrowserClock(page);
      try {
        if (width === 1440) {
          await page.getByTestId("chat-session-search").fill(title);
          await expect(row).toHaveCount(1);
          await expect(row.locator('select[data-testid="link-task"]')).toHaveCount(0);
        }
        await firstTask.click();
        await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}.*project=${project.id}`));
        await expect.poll(() => taskModuleRequests).toBe(1);
        // Let the pending search debounce expire while the real destination module is loading.
        await page.clock.runFor(400);
        await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}.*project=${project.id}`));
      } finally {
        releaseTasks();
        await page.clock.resume();
      }
      const taskSession = page.getByTestId("task-session-row").filter({ hasText: title });
      await expect(taskSession).toBeVisible();
      await taskSession.getByTestId("task-session-link").click();
      await expect(page).toHaveURL(/\/chat\?/);
      await page.goto(`/chat?project=${project.id}&sessionView=${session?.id}`);
      await expect(detail.getByTestId("transcript-turn")).toContainText(
        "Inspect the terminal workflow",
      );
      await detail.getByTestId("link-task").click();
      await expect(picker.getByTestId("session-task-unlink")).toHaveCount(2);
      await expect(picker.getByTestId("session-task-option")).toHaveCount(0);
      await expect(picker.getByText("No recent tasks available to attach.")).toBeVisible();
      await picker.screenshot({
        path: testInfo.outputPath(`session-attachment-picker-${width}.png`),
      });
      await picker
        .getByTestId("session-task-unlink")
        .and(picker.getByRole("button", { name: `Detach ${task.title}` }))
        .click();
      await expect(picker).toBeHidden();
      await expect(firstTask).toHaveCount(0);
      // Keep the viewer open: the URL names it, and Escape would clear that.
      await page.reload();
      await expect(firstTask).toHaveCount(0);
      await expect(detail.getByTestId("detail-open-task")).toHaveText(secondTask.title);
      await expect(detail.getByTestId("copy-resume")).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`session-workflow-${width}.png`),
        fullPage: true,
      });
      await page.goto(`/chat?project=${project.id}&sessionList=show`);
      writeRegistration({ ...registration, status: "stopped", updatedAt: Date.now() });
      await apiPost(request, "/sessions/live/sync", {});
      await page.getByTestId("session-list-refresh").click();
      await expect(
        page.locator("[data-history-id]").filter({ hasText: title }).first(),
      ).toBeVisible();
      await page.goto(`/chat?project=${project.id}&sessionView=${session?.id}`);
      // An ended session keeps its stored conversation readable.
      await expect(detail.getByTestId("transcript-turn")).toContainText(
        "Inspect the terminal workflow",
      );
      // The native observer publishes completion after a delay. Dismiss this
      // fixture's notification before another test measures the inbox count.
      await expect
        .poll(async () => {
          const inbox = await apiGet<NotificationPage>(request, "/notifications?limit=100");
          const completion = inbox.notifications.find(
            (item) => item.type === "agent.finished" && item.source_id === session?.id,
          );
          if (!completion) return false;
          const response = await request.patch(`${API_BASE}/notifications/${completion.id}`, {
            headers: AUTH_HEADERS,
            data: { dismissed: true },
          });
          return response.ok();
        })
        .toBe(true);
    } finally {
      try {
        if (taskId) await apiDelete(request, `/tasks/${taskId}`);
        if (secondTaskId) await apiDelete(request, `/tasks/${secondTaskId}`);
        if (projectId) await apiDelete(request, `/projects/${projectId}?ttl_days=0`);
      } finally {
        try {
          rmSync(join(LIVE_REGISTRY_DIR, `codex-${externalId}.json`), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
          });
        } finally {
          rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
      }
    }
  });
}
