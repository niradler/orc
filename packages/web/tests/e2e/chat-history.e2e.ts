import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSettingsSchema } from "@orcai/core/chat";
import { writeRegistration } from "@orcai/core/live-session";
import { expect, test } from "@playwright/test";
import { showSessionSection } from "./_chat-ui";
import { API_SECRET, apiGet, apiPost, gotoView } from "./_helpers";

const tempDirs: string[] = [];

test.afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

for (const width of [1440, 390]) {
  test(`saved chat renders the latest page and loads older messages on scroll at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const id = crypto.randomUUID();
    const other = crypto.randomUUID();
    const messages = Array.from({ length: 140 }, (_, i) => ({
      id: crypto.randomUUID(),
      role: i % 2 ? "assistant" : "user",
      timestamp: Date.now() - 140 + i,
      content: `Saved turn ${i}.`,
    }));
    await page.addInitScript(
      ({ id, other, secret }) => {
        localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
        localStorage.setItem("orc_chat_tabs", JSON.stringify({ threads: [id, other], active: id }));
      },
      { id, other, secret: API_SECRET },
    );
    for (const target of [id, other]) {
      await page.route(`**/api/chat/threads/${target}{,?window=tail*}`, (route) =>
        route.fulfill({
          json: {
            id: target,
            title: target === id ? "Saved history" : "Other history",
            config: ChatSettingsSchema.parse({ agent: "codex" }),
            cwd: "/demo",
            backend: "codex-cli",
            host: null,
            runtimeId: null,
            sourceId: null,
            updatedAt: Date.now(),
            messages:
              target === id ? messages : [{ ...messages[0], id: other, content: "Other chat." }],
          },
        }),
      );
      await page.route(`**/api/chat/threads/${target}/live`, (route) =>
        route.fulfill({ status: 204 }),
      );
    }
    let catalogReads = 0;
    await page.route("**/api/chat/models?**", (route) => {
      if (new URL(route.request().url()).searchParams.get("threadId") === id) catalogReads++;
      return route.fulfill({ json: { models: [{ id: "demo", label: "Demo" }], warning: null } });
    });
    const url = `/chat?chatThread=${id}`;
    await page.goto(url);
    const rows = page.getByTestId("chat-message");
    await expect(rows).toHaveCount(60);
    await expect(rows.last()).toContainText("Saved turn 139.");
    const viewport = page.getByTestId("chat-messages").filter({ visible: true });
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    const anchor = page.getByText("Saved turn 80.", { exact: true });
    await expect(rows).toHaveCount(120);
    await expect(anchor).toBeInViewport();
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(rows).toHaveCount(140);
    await expect(page.getByTestId("chat-load-older")).toHaveCount(0);
    await page.goto(`${url}&messageThread=${id}&message=${messages[2]?.id}`);
    await expect(page.getByText("Saved turn 2.", { exact: true })).toBeInViewport();
    await expect(rows).toHaveCount(140);
    await expect(page.getByTestId("chat-load-older")).toHaveCount(0);
    await expect(viewport).toHaveAttribute("data-pinned", "false");
    await page.setViewportSize({ width, height: 780 });
    await expect(page.getByText("Saved turn 2.", { exact: true })).toBeInViewport();
    const input = page.getByTestId("chat-input").filter({ visible: true });
    await input.fill("Keep this draft");
    const select = async (title: string) => {
      if (width === 390)
        await page.getByTestId("chat-sessions-button").filter({ visible: true }).click();
      await showSessionSection(page, "recents");
      await page.getByTestId("chat-session-select").filter({ hasText: title }).click();
    };
    await select("Other history");
    await expect(rows).toHaveCount(1);
    await expect(input).toHaveValue("");
    expect(catalogReads).toBeGreaterThan(0);
    const readsBeforeReturn = catalogReads;
    await select("Saved history");
    await expect(rows).toHaveCount(60);
    await expect(input).toHaveValue("Keep this draft");
    await expect(rows.last()).toContainText("Saved turn 139.");
    expect(catalogReads).toBe(readsBeforeReturn);
  });

  test(`500-turn native history pages, continues and reopens at ${width}px`, async ({
    page,
    request,
  }) => {
    // This multi-stage import renders 1,105 turns; four loaded shards can spend
    // most of the ordinary 60-second case budget rendering the history alone.
    test.setTimeout(120_000);
    const cwd = mkdtempSync(join(tmpdir(), "orc-chat-history-"));
    tempDirs.push(cwd);
    const externalId = crypto.randomUUID();
    const transcript = join(cwd, "history.jsonl");
    writeFileSync(
      transcript,
      Array.from({ length: 1105 }, (_, index) =>
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: index % 2 ? "assistant" : "user",
            content: [
              {
                type: index % 2 ? "output_text" : "input_text",
                text:
                  index === 500
                    ? "<orc-context>not for display</orc-context>\nHistory turn 500."
                    : `History turn ${index}.`,
              },
            ],
          },
        }),
      ).join("\n"),
    );
    writeRegistration({
      backend: "codex",
      externalId,
      pid: process.pid,
      title: `Large history ${externalId}`,
      cwd,
      transcriptPath: transcript,
      status: "stopped",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await apiPost(request, "/sessions/live/sync", {});
    const live = await apiGet<{ sessions: { id: string; session_id: string }[] }>(
      request,
      "/sessions/live?active=false",
    );
    const source = live.sessions.find((item) => item.session_id === externalId);
    expect(source).toBeDefined();
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "sessions");
    const prepared = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/api/chat/threads") &&
        response.request().method() === "POST",
      { timeout: 30_000 },
    );
    await page.goto(`/chat?project=all&sessionLive=${source?.id}`);
    await expect(page.getByTestId("open-chat-resume")).toHaveCount(0);
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("session-view")).toHaveCount(0);
    const thread = await (await prepared).json();
    expect(thread.historyBefore).toBe(605);
    expect(thread.messages).toHaveLength(15);
    expect(thread.messages[0].content).toBe("History turn 1090.");
    await expect(page.getByTestId("chat-message")).toHaveCount(15);
    await expect(page.getByTestId("chat-panel")).not.toContainText("Resumed native session.");
    const viewport = page.getByTestId("chat-messages").filter({ visible: true });
    await expect
      .poll(
        async () => {
          await viewport.evaluate((element) => {
            element.scrollTop = 0;
          });
          return page.getByTestId("chat-message").count();
        },
        { timeout: 90_000, intervals: [250] },
      )
      .toBe(1105);
    await expect(page.getByTestId("chat-load-older")).toHaveCount(0);
    const bodies = page.getByTestId("chat-message-content");
    await viewport.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(bodies.first()).toHaveText("History turn 0.");
    await expect.poll(() => bodies.count()).toBeLessThan(100);
    await viewport.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(bodies.last()).toHaveText("History turn 1104.");
    await expect.poll(() => bodies.count()).toBeLessThan(100);
    await viewport.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(bodies.first()).toHaveText("History turn 0.");
    await expect(viewport).not.toContainText("not for display");
    await page
      .getByTestId("chat-input")
      .filter({ visible: true })
      .fill("Continue after importing 500 turns");
    await page.getByTestId("chat-send-button").filter({ visible: true }).click();
    await expect(page.getByTestId("chat-message")).toHaveCount(1107);
    // The live assistant row is mounted before the final reply is persisted.
    await expect(page.getByTestId("chat-panel").filter({ visible: true })).toHaveAttribute(
      "data-streaming",
      "false",
    );
    const saved = await apiGet<{ messages: unknown[] }>(request, `/chat/threads/${thread.id}`);
    expect(saved.messages).toHaveLength(502);
    await page.reload();
    if (width === 390)
      await page.getByTestId("chat-sessions-button").filter({ visible: true }).click();
    await showSessionSection(page, "recents");
    await page
      .getByTestId("chat-session-select")
      .filter({ hasText: `Large history ${externalId}` })
      .click();
    const reopened = await apiGet<{ messages: unknown[] }>(
      request,
      `/chat/threads/${thread.id}?window=tail`,
    );
    await expect
      .poll(() => page.getByTestId("chat-message").count())
      .toBeGreaterThanOrEqual(reopened.messages.length);
    expect(await page.getByTestId("chat-message").count()).toBeLessThan(200);
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(page.getByTestId("chat-load-older").filter({ visible: true })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}
