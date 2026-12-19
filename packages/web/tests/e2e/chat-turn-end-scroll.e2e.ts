import { ChatSettingsSchema, type ChatThread } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { API_SECRET, gotoView } from "./_helpers";

test("a finished reply stays at the bottom when the stored copy replaces it", async ({ page }) => {
  const thread: ChatThread = {
    id: "10000000-0000-4000-8000-0000000000e1",
    title: "Turn end scroll",
    config: ChatSettingsSchema.parse({ agent: "codex" }),
    backend: "codex-cli",
    runtimeId: null,
    sourceId: null,
    cwd: "/fixture",
    host: null,
    messages: [],
    updatedAt: Date.now(),
  };
  const answer = Array.from(
    { length: 40 },
    (_, line) => `${line + 1}. Output line ${line + 1}`,
  ).join("\n");
  await page.addInitScript(
    ({ secret, thread, answer }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      const original = window.fetch.bind(window);
      const encoder = new TextEncoder();
      window.fetch = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.href,
        );
        if (url.pathname === "/api/chat/stream") {
          return new Response(
            new ReadableStream({
              start(controller) {
                const emit = (event: unknown) =>
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
                emit({ type: "thread", thread, runId: "10000000-0000-4000-8000-0000000000e2" });
                emit({ type: "turn", turn: { startedAt: Date.now() } });
                emit({ type: "text", text: answer });
                Object.assign(window, {
                  finishTurn: () => {
                    thread.messages.push(
                      {
                        id: "stored-prompt",
                        role: "user",
                        content: "Count to forty",
                        timestamp: Date.now(),
                      },
                      {
                        id: "stored-reply",
                        role: "assistant",
                        content: answer,
                        timestamp: Date.now(),
                      },
                    );
                    emit({ type: "done" });
                    controller.close();
                  },
                });
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (url.pathname === `/api/chat/threads/${thread.id}`) return Response.json(thread);
        return original(input, init);
      };
    },
    { secret: API_SECRET, thread, answer },
  );
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoView(page, "activity");
  await page.goto("/chat");
  await page.getByTestId("chat-input").filter({ visible: true }).fill("Count to forty");
  await page.getByTestId("chat-send-button").filter({ visible: true }).click();
  const viewport = page.getByTestId("chat-messages").filter({ visible: true });
  await expect(viewport.getByText("Output line 40", { exact: true })).toBeVisible();
  await page.evaluate(() => (window as unknown as { finishTurn: () => void }).finishTurn());
  await expect(viewport.locator('[data-message-id="stored-reply"]')).toBeVisible();
  await expect(viewport.locator('[data-message-id="stored-reply"]')).not.toHaveCSS(
    "content-visibility",
    "auto",
  );
  await expect
    .poll(() =>
      viewport.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
      ),
    )
    .toBeLessThanOrEqual(4);
  await expect(viewport).toHaveAttribute("data-pinned", "true");
});
