import type { ChannelView } from "@orc/core/channels";
import { expect, test } from "@playwright/test";
import { settingsSection } from "./_chat-ui";
import {
  AUTH_HEADERS,
  apiGet,
  apiPatch,
  apiPost,
  gotoView,
  tid,
  toggleThemeInPlace,
} from "./_helpers";

for (const width of [1440, 390]) {
  test(`@sanity Assistant channel replies preserve authorization and ordered routes at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await apiPatch(request, "/settings", { theme: "dark" });
    const project = await apiPost<{ id: string }>(request, "/projects", { name: tid("release") });
    const other = await apiPost<{ id: string }>(request, "/projects", { name: tid("private") });
    const profile = tid("review");
    await apiPost(request, "/agents", {
      id: profile,
      content:
        "---\nname: Reviewer\ndescription: Review project changes.\n---\nReview project changes.",
    });
    const instance = tid("reviewer");
    const saved = await request.put(`/api/agent-instances/${instance}`, {
      headers: AUTH_HEADERS,
      data: { definition: { id: instance, profile } },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    const id = tid("telegram");
    const name = `Release chat ${width}`;
    const channel = await request.put(`/api/channels/${id}`, {
      headers: AUTH_HEADERS,
      data: {
        id,
        name,
        provider: "telegram",
        enabled: false,
        targets: [
          {
            id: "me",
            name: "Release team",
            chat_id: "123",
            user_ids: ["456"],
            project_ids: [project.id],
            inbound: true,
            outbound: true,
            attention: false,
          },
        ],
        routes: [
          {
            id: "skip",
            name: "Skip noise",
            condition: { field: "text", op: "is", value: "skip" },
            action: { type: "ignore" },
          },
          {
            id: "legacy",
            name: "Chat default",
            condition: { field: "text", op: "is", value: "legacy" },
            action: {
              type: "agent",
              agent: "default",
              project_id: project.id,
              model: "existing-model",
            },
          },
          {
            id: "fallback",
            name: "Otherwise",
            condition: { always: true },
            action: { type: "ignore" },
          },
        ],
      },
    });
    expect(channel.status(), await channel.text()).toBe(200);
    const read = async () =>
      (await apiGet<ChannelView[]>(request, "/channels")).find((c) => c.id === id);
    const before = await read();
    const open = async () => {
      await gotoView(page, "settings");
      await settingsSection(page, "channels");
      await page.getByRole("button", { name: `Edit ${name}`, exact: true }).click();
    };
    await open();
    const editor = page.getByTestId("channel-editor").filter({ visible: true });
    const control = (suffix: string) => editor.getByTestId(`channel-${suffix}`);
    const start = async () => {
      await control("recipients").click();
      await control("enable-replies-me").click();
    };
    const save = async () => {
      const response = page.waitForResponse(
        (r) => r.request().method() === "PUT" && r.url().endsWith(`/channels/${id}`),
      );
      await control("save").click();
      const savedConnection = await response;
      expect(savedConnection.ok(), await savedConnection.text()).toBe(true);
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
    };
    const capture = async (state: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await page.screenshot({
        path: test.info().outputPath(`channel-assistant-${width}-${state}.png`),
        animations: "disabled",
      });
    };
    await start();
    await expect(control("replies-agent")).toHaveValue("assistant:assistant");
    await expect(control("replies-model")).toBeHidden();
    await expect(control("replies-project")).toHaveValue(project.id);
    await expect(control("replies-project").locator(`option[value="${other.id}"]`)).toHaveCount(0);
    await control("replies-context-help").click();
    await expect(page.getByRole("tooltip")).toContainText("/search");
    await control("replies-permissions").focus();
    await control("replies-setup").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await capture("setup");
    await control("replies-apply").click();
    await save();
    const after = await read();
    expect(after?.targets[0]?.project_ids).toEqual([project.id]);
    expect(after?.routes.filter((r) => r.id !== "replies-me")).toEqual(before?.routes);
    expect(after?.routes[2]?.action).toEqual({
      type: "agent",
      agent: "default",
      instance_id: "assistant",
      permissions: "read_only",
      project_id: project.id,
      session: "continue",
    });
    await control("routing").click();
    await control("preview-toggle").click();
    await control("preview-chat").fill("123");
    await control("preview-text").fill("How is the rollout?");
    await control("preview-sender").fill("789");
    await control("preview-run").click();
    await expect(control("preview-result")).toContainText("approved list");
    await control("preview-sender").fill("456");
    await control("preview-run").click();
    await expect(control("preview-result")).toContainText("ORC Assistant");
    await editor
      .getByRole("button", { name: "Edit rule Replies to Release team", exact: true })
      .click();
    await control("route-action").selectOption(`assistant:${instance}`);
    await control("route-session").selectOption("message");
    await expect(control("route-editor")).toContainText("No conversation history");
    await control("route-session").selectOption("thread");
    await control("route-permissions").selectOption("ask");
    await control("route-apply").click();
    await editor.getByRole("button", { name: "Move Replies to Release team up" }).click();
    await save();
    await page.reload();
    await open();
    await start();
    await expect(control("replies-agent")).toHaveValue(`assistant:${instance}`);
    await expect(control("replies-permissions")).toHaveValue("ask");
    await control("replies-apply").click();
    await save();
    const updated = await read();
    expect(updated?.routes.map((r) => r.id)).toEqual(["skip", "replies-me", "legacy", "fallback"]);
    expect(updated?.routes[1]?.action).toEqual({
      type: "agent",
      agent: "default",
      instance_id: instance,
      permissions: "ask",
      project_id: project.id,
      session: "thread",
    });
    await control("routing").click();
    await toggleThemeInPlace(page);
    await control("route-order").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await capture("rules");
  });
}
