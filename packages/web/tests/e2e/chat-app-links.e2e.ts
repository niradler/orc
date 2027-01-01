import { ChatSettingsSchema } from "@orcai/core/chat";
import { expect, test } from "@playwright/test";
import { apiDelete, apiPost, tid } from "./_helpers";
import { mockPreviewBridge } from "./_preview-demo";
import { HOME, mockSessionHome } from "./_session-home-demo";

const CHAT_PAGE = `/chat?project=all&chatThread=${HOME.chatA}`;

for (const width of [1440, 390]) {
  test(`chat links to the app's own origin open in the app at ${width}px`, async ({
    page,
    request,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await mockSessionHome(page);
    await mockPreviewBridge(page);
    const pad = await apiPost<{ id: string; title: string }>(request, "/scratchpads", {
      title: tid("link-pad"),
      author: "pw-agent",
      kind: "doc",
      content: "# Linked pad\n\nOpened from a chat link.",
    });
    try {
      await page.goto(CHAT_PAGE);
      const origin = new URL(page.url()).origin;
      const path = `/knowledge/scratchpads/${pad.id}`;
      const now = Date.now();
      await page.route(`**/api/chat/threads/${HOME.chatA}{,?window=tail*}`, (r) =>
        r.fulfill({
          json: {
            id: HOME.chatA,
            title: "Link routing",
            config: ChatSettingsSchema.parse({ agent: "claude" }),
            cwd: "/home/demo/acme-shop",
            host: null,
            runtimeId: null,
            sourceId: null,
            backend: "claude-code",
            updatedAt: now,
            messages: [
              { id: "m-q", role: "user", content: "Show the pad.", timestamp: now },
              {
                id: "m-a",
                role: "assistant",
                content: `Open [the pad](${origin}${path}), the [relative pad](${path}) or [example](https://example.com/orders).`,
                timestamp: now,
              },
            ],
          },
        }),
      );
      await page.reload();
      const message = page.locator('[data-testid="chat-message"][data-role="assistant"]').last();
      const absolute = message.getByRole("link", { name: "the pad", exact: true });
      await expect(absolute).toBeVisible();
      await page.screenshot({ path: info.outputPath(`app-links-chat-${width}.png`) });

      await absolute.click({ modifiers: ["ControlOrMeta"] });
      expect(
        await page.evaluate(
          () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands,
        ),
      ).toContainEqual(["externalUrl", origin + path]);
      await absolute.click();
      await expect(page).toHaveURL(new RegExp(`/knowledge/scratchpads/${pad.id}`));
      await expect(page.getByTestId("scratchpad-page")).toBeVisible();
      await expect(page.getByTestId("scratchpad-title")).toHaveText(pad.title);
      expect(await page.evaluate(() => window.location.search)).not.toContain("inspector=browser");
      const commands = await page.evaluate(
        () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands ?? [],
      );
      expect(commands.filter((command) => command[0] === "open")).toEqual([]);
      await page.screenshot({ path: info.outputPath(`app-link-pad-${width}.png`) });

      await page.goBack();
      const relative = message.getByRole("link", { name: "relative pad", exact: true });
      await expect(relative).toBeVisible();
      await relative.click();
      await expect(page).toHaveURL(new RegExp(`/knowledge/scratchpads/${pad.id}`));
      await expect(page.getByTestId("scratchpad-page")).toBeVisible();

      await page.goBack();
      await message.getByRole("link", { name: "example", exact: true }).click();
      // The phone inspector has no Browser tab; the open command is the shared contract.
      if (width === 1440) await expect(page).toHaveURL(/inspector=browser/);
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as Window & { __previewCommands?: unknown[][] }).__previewCommands ?? [],
          ),
        )
        .toContainEqual(["open", expect.any(String), "https://example.com/orders"]);
    } finally {
      await apiDelete(request, `/scratchpads/${pad.id}`);
    }
  });
}
