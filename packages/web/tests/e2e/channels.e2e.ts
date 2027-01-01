import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { settingsSection } from "./_chat-ui";
import {
  API_BASE,
  AUTH_HEADERS,
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  gotoView,
  tid,
  toggleThemeInPlace,
} from "./_helpers";

for (const width of [1440, 390]) {
  test(`Channels setup, recipient, nested routing and save/reopen at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await apiPatch(request, "/settings", { theme: "dark" });
    const failures: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));
    const project = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("channel-project"),
    });
    try {
      await gotoView(page, "settings");
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByTestId("channel-add").click();
      const addBounds = await page.getByTestId("channel-add").boundingBox();
      expect(addBounds && addBounds.x + addBounds.width <= width).toBe(true);
      const id = tid("telegram");
      await page.getByTestId("channel-id").fill(id);
      await page.getByTestId("channel-name").fill(`Telegram ${width}`);
      await page.getByTestId("channel-credential-token").fill("private-test-credential");
      await page.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const editor = page.getByTestId("channel-editor").filter({ visible: true });
      await editor.getByTestId("channel-recipients").click();
      await editor.getByRole("button", { name: "Add recipient", exact: true }).click();
      await page.getByTestId("channel-target-name").fill("Nir");
      await page.getByTestId("channel-target-chat").fill("123");
      await page.getByTestId("channel-target-users").fill("456");
      await editor.getByLabel("Any sender", { exact: true }).check();
      await expect(page.getByTestId("channel-target-users")).toHaveValue("456");
      await editor.getByLabel("Any sender", { exact: true }).uncheck();
      await expect(page.getByTestId("channel-target-users")).toHaveValue("456");
      await editor.getByLabel("Allow inbound", { exact: true }).check();
      await editor.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: `Edit Telegram ${width}`, exact: true }).click();
      await expect(page.getByTestId("channel-target-chat").filter({ visible: true })).toHaveValue(
        "123",
      );
      await editor.getByTestId("channel-target-apply").click();
      await editor.getByTestId("channel-routing").click();
      await editor.getByRole("button", { name: "Add routing rule", exact: true }).click();
      await editor.getByTestId("channel-route-name").fill("Private messages for Nir");
      await editor.getByTestId("channel-route-project").selectOption(project.id);
      const condition = {
        all: [
          { field: "kind", op: "is", value: "message" },
          { field: "is_direct", op: "is", value: true },
          {
            any: [
              { field: "sender", op: "is", value: "456" },
              { not: { field: "text", op: "contains", value: "ignore" } },
            ],
          },
        ],
      };
      const builder = editor.getByTestId("channel-condition-builder");
      await expect(editor.getByRole("button", { name: "Advanced JSON" })).toHaveCount(0);
      await builder.getByRole("button", { name: "Add group", exact: true }).click();
      const group = builder.getByTestId("channel-condition-group").nth(1);
      await group.getByLabel("Condition field", { exact: true }).selectOption("sender");
      await group.getByLabel("Condition value", { exact: true }).fill("456");
      await group.getByRole("button", { name: "Add condition", exact: true }).click();
      const textCondition = group.getByTestId("channel-condition-row").nth(1);
      await textCondition.getByLabel("Condition comparison").selectOption("not:contains");
      await textCondition.getByLabel("Condition value").fill("ignore");
      await editor.getByTestId("channel-route-apply").click();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      await page.reload();
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByRole("button", { name: `Edit Telegram ${width}`, exact: true }).click();
      await expect(
        page.getByTestId("channel-credential-token").filter({ visible: true }),
      ).toHaveValue("");
      const stored = (
        await apiGet<
          Array<{
            id: string;
            revision: number;
            targets: unknown[];
            routes: Array<{ condition: unknown }>;
          }>
        >(request, "/channels")
      ).find((c) => c.id === id);
      expect(stored?.revision).toBe(2);
      expect(stored?.targets).toHaveLength(1);
      expect(stored?.routes[0]?.condition).toEqual(condition);
      await editor.getByTestId("channel-commands").click();
      await editor.getByRole("button", { name: "Add custom command", exact: true }).click();
      await editor.getByTestId("channel-command-name").fill("summary");
      await editor.getByTestId("channel-command-description").fill("Summarize a task");
      await editor.getByTestId("channel-command-prompt").fill("Summarize task $ARGUMENTS");
      await editor.getByTestId("channel-command-editor").scrollIntoViewIfNeeded();
      const commandBounds = await editor.getByTestId("channel-command-prompt").boundingBox();
      expect(
        commandBounds && commandBounds.x >= 0 && commandBounds.x + commandBounds.width <= width,
      ).toBe(true);
      await page.screenshot({ path: `../../.claude/docs/channels-command-${width}.png` });
      await editor.getByTestId("channel-command-apply").click();
      await editor.getByTestId("channel-recipients").click();
      await editor.getByTestId("channel-enable-replies-me").click();
      await editor.getByTestId("channel-replies-project").selectOption(project.id);
      await expect(
        editor.getByTestId("channel-replies-agent").locator('option[value="cursor"]'),
      ).toHaveCount(1);
      await editor.getByTestId("channel-replies-agent").selectOption("default");
      await editor.getByTestId("channel-replies-model").fill("test-model");
      await editor.getByTestId("channel-replies-setup").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `../../.claude/docs/channels-replies-${width}.png` });
      await editor.getByTestId("channel-replies-apply").click();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const twoWay = (
        await apiGet<
          Array<{
            id: string;
            config: { commands: unknown[] };
            targets: Array<{ inbound: boolean; outbound: boolean; attention: boolean }>;
            routes: unknown[];
          }>
        >(request, "/channels")
      ).find((c) => c.id === id);
      expect(twoWay?.config.commands).toEqual([
        {
          command: "summary",
          description: "Summarize a task",
          prompt: "Summarize task $ARGUMENTS",
        },
      ]);
      expect(twoWay?.targets[0]).toMatchObject({ inbound: true, outbound: true, attention: true });
      expect(twoWay?.routes).toHaveLength(2);
      expect(twoWay?.routes[1]).toMatchObject({
        action: { agent: "default", model: "test-model", project_id: project.id },
      });
      await page.reload();
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByRole("button", { name: `Edit Telegram ${width}`, exact: true }).click();
      await editor.getByTestId("channel-commands").click();
      await expect(
        editor.getByRole("button", { name: "Edit /summary", exact: true }),
      ).toBeVisible();

      await expect(editor.getByText("Recipients (1)", { exact: true })).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await page.screenshot({ path: `../../.claude/docs/channels-${width}.png`, fullPage: true });
      await editor.getByTestId("channel-routing").click();
      await expect(editor.getByTestId("channel-route-default")).toContainText(
        "Show setup guidance; no agent starts.",
      );
      await editor.getByRole("button", { name: "Set default", exact: true }).click();
      await expect(editor.getByTestId("channel-condition-builder")).toHaveCount(0);
      await editor.getByTestId("channel-route-apply").click();
      await editor.getByRole("button", { name: "Move Replies to Nir up", exact: true }).click();
      await expect(editor.getByTestId("channel-route-row").first()).toContainText("Replies to Nir");
      await expect(
        editor.getByRole("button", { name: "Move Private messages for Nir down", exact: true }),
      ).toBeDisabled();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const ordered = (
        await apiGet<Array<{ id: string; routes: Array<{ name: string; condition: unknown }> }>>(
          request,
          "/channels",
        )
      ).find((c) => c.id === id);
      expect(ordered?.routes.map((route) => route.name)).toEqual([
        "Replies to Nir",
        "Private messages for Nir",
        "Otherwise",
      ]);
      expect(ordered?.routes[2]?.condition).toEqual({ always: true });
      await editor.getByRole("button", { name: "Move Replies to Nir down", exact: true }).click();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      await editor.getByTestId("channel-route-order").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `../../.claude/docs/channels-route-order-${width}.png` });
      await editor
        .getByRole("button", { name: "Edit rule Private messages for Nir", exact: true })
        .click();
      await expect(builder.getByLabel("Condition comparison").last()).toHaveValue("not:contains");
      await expect(builder.getByLabel("Group match").nth(1)).toHaveValue("any");
      const nested = builder.getByTestId("channel-condition-group").nth(1);
      const comparison = nested.getByLabel("Condition comparison").last();
      await comparison.focus();
      await comparison.selectOption("contains");
      await expect(comparison).toBeFocused();
      await comparison.selectOption("not:contains");
      const textValue = nested.getByLabel("Condition value").last();
      await textValue.fill("");
      await expect(editor.getByTestId("channel-route-apply")).toBeDisabled();
      await expect(builder).toBeVisible();
      await textValue.fill("ignore");
      await nested.getByLabel("Group match").selectOption("all");
      await nested.getByLabel("Exclude matches (NOT)").check();
      await editor.getByTestId("channel-route-apply").click();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const negated = (
        await apiGet<Array<{ id: string; routes: Array<{ condition: unknown }> }>>(
          request,
          "/channels",
        )
      ).find((c) => c.id === id);
      expect(negated?.routes[0]?.condition).toEqual({
        all: [condition.all[0], condition.all[1], { not: { all: condition.all[2]?.any } }],
      });
      await page.reload();
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByRole("button", { name: `Edit Telegram ${width}`, exact: true }).click();
      await editor.getByTestId("channel-routing").click();
      await editor
        .getByRole("button", { name: "Edit rule Private messages for Nir", exact: true })
        .click();
      await expect(builder.getByLabel("Group match").nth(1)).toHaveValue("all");
      await expect(builder.getByLabel("Exclude matches (NOT)").nth(1)).toBeChecked();
      await builder.getByLabel("Exclude matches (NOT)").nth(1).uncheck();
      await builder.getByLabel("Group match").nth(1).selectOption("any");
      await builder.screenshot({ path: `../../.claude/docs/channels-conditions-${width}.png` });
      await editor.getByTestId("channel-condition-builder").scrollIntoViewIfNeeded();
      const ruleBounds = await editor.getByTestId("channel-condition-builder").boundingBox();
      expect(ruleBounds && ruleBounds.x >= 0 && ruleBounds.x + ruleBounds.width <= width).toBe(
        true,
      );
      await page.screenshot({
        path: `../../.claude/docs/channels-routing-${width}.png`,
        fullPage: false,
      });
      await toggleThemeInPlace(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await builder.screenshot({
        path: `../../.claude/docs/channels-conditions-light-${width}.png`,
      });
      await expect(builder.getByLabel("Group match").first()).toHaveValue("all");
      await toggleThemeInPlace(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      expect(failures).toEqual([]);
    } finally {
      await apiDelete(request, `/projects/${project.id}?ttl_days=0`);
    }
  });
}

for (const width of [1440, 390]) {
  test(`Remove channel connection with confirmation at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    await apiPatch(request, "/settings", { theme: "dark" });
    await gotoView(page, "settings");
    await settingsSection(page, "connections", { connectionsTab: "channels" });
    await page.getByTestId("channel-add").click();
    const id = tid("channel-remove");
    try {
      await page.getByTestId("channel-id").fill(id);
      await page.getByTestId("channel-name").fill(`Remove me ${width}`);
      await page.getByTestId("channel-credential-token").fill("private-remove-token");
      await page.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const editor = page.getByTestId("channel-editor").filter({ visible: true });
      await editor.getByTestId("channel-remove").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `../../.claude/docs/channels-remove-control-${width}.png` });
      await editor.getByTestId("channel-remove").click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("Remove connection");
      await page.screenshot({ path: `../../.claude/docs/channels-remove-confirm-${width}.png` });
      await dialog.getByTestId("confirm-dialog-cancel").click();
      await expect(page.getByTestId(`channel-row-${id}`)).toBeVisible();
      await toggleThemeInPlace(page);
      await editor.getByTestId("channel-remove").scrollIntoViewIfNeeded();
      await page.screenshot({
        path: `../../.claude/docs/channels-remove-control-light-${width}.png`,
      });
      await editor.getByTestId("channel-remove").click();
      await expect(dialog).toContainText("Remove connection");
      await page.screenshot({
        path: `../../.claude/docs/channels-remove-confirm-light-${width}.png`,
      });
      await dialog.getByTestId("confirm-dialog-cancel").click();
      await expect(page.getByTestId(`channel-row-${id}`)).toBeVisible();
      await toggleThemeInPlace(page);
      await editor.getByTestId("channel-remove").click();
      await page.getByTestId("confirm-dialog-confirm").click();
      await expect(
        page.getByRole("status").filter({ hasText: "Connection removed." }),
      ).toBeVisible();
      await expect(page.getByTestId(`channel-row-${id}`)).toHaveCount(0);
      const remaining = await apiGet<Array<{ id: string }>>(request, "/channels");
      expect(remaining.some((channel) => channel.id === id)).toBe(false);
    } finally {
      await apiDelete(request, `/channels/${encodeURIComponent(id)}`).catch(() => {});
    }
  });
}

test("Slack setup shows its own credentials and native onboarding", async ({ page }) => {
  await gotoView(page, "settings");
  await settingsSection(page, "connections", { connectionsTab: "channels" });
  await page.getByRole("combobox", { name: "New channel provider" }).selectOption("slack");
  await page.getByTestId("channel-add").click();
  await expect(page.getByTestId("channel-credential-bot_token")).toBeVisible();
  await expect(page.getByTestId("channel-credential-app_token")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy Slack app manifest" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pair my Telegram" })).toHaveCount(0);
  await page.screenshot({ path: "../../.claude/docs/channels-slack-setup.png" });
});

for (const width of [1440, 390]) {
  test(`Slack user session setup shows session credentials and self-pairing guidance at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoView(page, "settings");
    await settingsSection(page, "connections", { connectionsTab: "channels" });
    await page.getByRole("combobox", { name: "New channel provider" }).selectOption("slack-user");
    await page.getByTestId("channel-add").click();
    await expect(page.getByTestId("channel-credential-token")).toBeVisible();
    await expect(page.getByTestId("channel-credential-token")).toHaveAttribute(
      "placeholder",
      "Enter user token (xoxc)",
    );
    await expect(page.getByTestId("channel-credential-cookie")).toBeVisible();
    await expect(page.getByTestId("channel-credential-cookie")).toHaveAttribute(
      "placeholder",
      "Enter session cookie (d)",
    );
    await expect(page.getByTestId("channel-slack-user-fill")).toBeVisible();
    await expect(page.getByTestId("channel-slack-user-help")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy Slack app manifest" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Pair my Slack" })).toBeVisible();
    const providers = await apiGet<
      Array<{ id: string; credentials: Array<{ key: string; env: string; env_set: boolean }> }>
    >(request, "/channels/providers");
    const slackUser = providers.find((provider) => provider.id === "slack-user");
    for (const [key, env] of [
      ["token", "ORC_SLACK_USER_TOKEN"],
      ["cookie", "ORC_SLACK_USER_COOKIE"],
    ] as const) {
      const envSet = slackUser?.credentials.find((field) => field.key === key)?.env_set;
      if (envSet) {
        await page.getByRole("button", { name: `Use ${env}` }).click();
        const input = page.getByTestId(`channel-credential-${key}`);
        await expect(input).toHaveValue(`env:${env}`);
        await expect(input).toHaveAttribute("readonly", "");
        await expect(page.getByRole("button", { name: "Enter a value" }).first()).toBeVisible();
        if (key === "token")
          await page.screenshot({
            path: `../../.claude/docs/channels-slack-user-env-${width}.png`,
          });
        await page.getByRole("button", { name: "Enter a value" }).first().click();
      } else {
        await expect(page.getByRole("button", { name: `Use ${env}` })).toHaveCount(0);
      }
    }
    await page.screenshot({
      path: `../../.claude/docs/channels-slack-user-setup-${width}.png`,
    });
    const id = tid("slack-reader");
    await page.getByTestId("channel-id").fill(id);
    await page.getByTestId("channel-name").fill(`Slack reader ${width}`);
    const access = page.getByTestId("channel-read-access");
    await expect(access).toHaveValue("off");
    await access.selectOption("chosen");
    await page.getByTestId("channel-read-chats").fill("C0123456789, D0123456789,");
    const save = async () => {
      await page.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
    };
    const savedChats = async () =>
      (
        await apiGet<Array<{ id: string; config: { read_chats?: string[] } }>>(request, "/channels")
      ).find((connection) => connection.id === id)?.config.read_chats;
    try {
      await save();
      await expect.poll(savedChats).toEqual(["C0123456789", "D0123456789"]);
      await access.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`channel-reading-chosen-${width}.png`) });
      await page.reload();
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByRole("button", { name: `Edit Slack reader ${width}`, exact: true }).click();
      await expect(access).toHaveValue("chosen");
      await expect(page.getByTestId("channel-read-chats")).toHaveValue("C0123456789, D0123456789");
      await access.selectOption("all");
      await expect(page.getByTestId("channel-read-everything")).toContainText(
        "Agents in every project can read",
      );
      await access.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`channel-reading-all-${width}.png`) });
      await save();
      await expect.poll(savedChats).toEqual(["*"]);
      await access.selectOption("chosen");
      await page.getByTestId("channel-read-chats").fill("");
      await page.getByTestId("channel-save").click();
      await expect(page.getByText("Agent reading has no chosen conversations")).toBeVisible();
      await page.getByTestId("channel-read-chats").fill("#ops");
      await page.getByTestId("channel-save").click();
      await expect(page.getByText('Agent reading cannot use "#ops"')).toBeVisible();
      await expect.poll(savedChats).toEqual(["*"]);
      await page.getByText("Provider configuration (advanced)").click();
      const json = page.getByLabel("Provider configuration JSON");
      await json.fill('{"read_chats":["C0987654321"]}');
      await expect(page.getByTestId("channel-read-chats")).toHaveValue("C0987654321");
      await json.fill("{");
      await expect(page.getByTestId("channel-save")).toBeDisabled();
      await access.selectOption("off");
      await save();
      await expect.poll(savedChats).toEqual([]);
    } finally {
      await apiDelete(request, `/channels/${id}`);
    }
  });

  test(`GitHub and Telegram explain agent reading at ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const id = tid("github-reader");
    const created = await request.put(`${API_BASE}/channels/${id}`, {
      headers: AUTH_HEADERS,
      data: {
        id,
        name: `GitHub reader ${width}`,
        provider: "github",
        enabled: false,
        config: { repository: "Acme/App", transport: "webhook", read_chats: ["ACME/app"] },
        credentials: { token: "fixture", webhook_secret: "fixture-secret-0123456789abcdef-0123" },
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    try {
      await gotoView(page, "settings");
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByRole("button", { name: `Edit GitHub reader ${width}`, exact: true }).click();
      const access = page.getByTestId("channel-read-access");
      await expect(access).toHaveValue("chosen");
      await expect(page.getByTestId("channel-read-chats")).toHaveValue("acme/app");
      await access.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`channel-reading-github-${width}.png`) });
      await access.selectOption("all");
      await expect(page.getByTestId("channel-read-everything")).toContainText("repository");

      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByLabel("New channel provider").selectOption("telegram");
      await page.getByTestId("channel-add").click();
      const unavailable = page.getByTestId("channel-read-unavailable");
      await expect(unavailable).toContainText("bot");
      await expect(access.filter({ visible: true })).toHaveCount(0);
      await unavailable.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`channel-reading-telegram-${width}.png`) });
    } finally {
      await apiDelete(request, `/channels/${id}`);
    }
  });
}

for (const width of [1440, 390]) {
  test(`Slack rules: time window, keywords, thread sessions, read-only strangers at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const failures: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));
    const project = await apiPost<{ id: string }>(request, "/projects", {
      name: tid("slack-rules-project"),
    });
    const id = tid("slack");
    try {
      await gotoView(page, "settings");
      await settingsSection(page, "connections", { connectionsTab: "channels" });
      await page.getByLabel("New channel provider").selectOption("slack");
      await page.getByTestId("channel-add").click();
      await page.getByTestId("channel-id").fill(id);
      await page.getByTestId("channel-name").fill(`Slack ${width}`);
      await page.getByTestId("channel-credential-bot_token").fill("xoxb-private-test");
      await page.getByTestId("channel-credential-app_token").fill("xapp-private-test");
      await page.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const editor = page.getByTestId("channel-editor").filter({ visible: true });
      await editor.getByTestId("channel-recipients").click();
      await editor.getByRole("button", { name: "Add recipient", exact: true }).click();
      await page.getByTestId("channel-target-id").fill("anyone");
      await page.getByTestId("channel-target-name").fill("Any DM");
      await editor.getByLabel("Any chat", { exact: true }).check();
      await editor.getByLabel("Any sender", { exact: true }).check();
      await editor.getByLabel("Allow inbound", { exact: true }).check();
      await expect(page.getByTestId("channel-target-chat")).toBeDisabled();
      await page.getByTestId("channel-target-editor").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `../../.claude/docs/channels-any-dm-${width}.png` });
      await editor.getByTestId("channel-target-apply").click();
      await editor.getByTestId("channel-routing").click();
      await editor.getByRole("button", { name: "Add routing rule", exact: true }).click();
      await editor.getByTestId("channel-route-name").fill("Ops deploys in work hours");
      await expect(editor.getByTestId("channel-route-action")).toHaveValue("assistant:assistant");
      await editor.getByTestId("channel-route-action").selectOption("agent");
      await editor.getByTestId("channel-route-project").selectOption(project.id);
      const builder = editor.getByTestId("channel-condition-builder");
      await builder.getByRole("button", { name: "Add group", exact: true }).click();
      const group = builder.getByTestId("channel-condition-group").nth(1);
      await group.getByLabel("Condition field", { exact: true }).selectOption("time");
      const time = group.getByTestId("channel-condition-time");
      await time.getByLabel("From").fill("08:30");
      await time.getByLabel("To").fill("19:00");
      await time.getByRole("button", { name: "Fri", exact: true }).click();
      await time.getByLabel("Time zone").fill("Asia/Jerusalem");
      await group.getByRole("button", { name: "Add condition", exact: true }).click();
      const keywords = group.getByTestId("channel-condition-row").last();
      await keywords.getByLabel("Condition comparison").selectOption("contains_any");
      await keywords.getByLabel("Condition value").fill("deploy, rollback");
      await editor.getByTestId("channel-route-session").selectOption("thread");
      await editor.getByTestId("channel-route-agent-settings").press("Enter");
      await editor.getByTestId("channel-route-run-permissions").selectOption("read_only");
      await expect(editor.getByTestId("channel-route-run-model")).toBeDisabled();
      await editor.getByTestId("channel-route-editor").scrollIntoViewIfNeeded();
      await page.screenshot({
        path: `../../.claude/docs/channels-slack-rule-${width}.png`,
        fullPage: true,
      });
      await editor.getByTestId("channel-route-apply").click();
      await editor.getByTestId("channel-save").click();
      await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();
      const stored = (
        await apiGet<
          Array<{
            id: string;
            targets: Array<{ chat_id: string; user_ids: string[]; inbound: boolean }>;
            routes: Array<{ condition: unknown; action: Record<string, unknown> }>;
          }>
        >(request, "/channels")
      ).find((c) => c.id === id);
      expect(stored?.targets[0]).toMatchObject({ chat_id: "*", user_ids: ["*"], inbound: true });
      expect(stored?.routes[0]?.action).toMatchObject({
        type: "agent",
        project_id: project.id,
        session: "thread",
        permissions: "read_only",
      });
      expect(JSON.stringify(stored?.routes[0]?.condition)).toContain(
        '{"time":{"days":[1,2,3,4],"from":"08:30","to":"19:00","tz":"Asia/Jerusalem"}}',
      );
      expect(JSON.stringify(stored?.routes[0]?.condition)).toContain(
        '{"field":"text","op":"contains_any","value":["deploy","rollback"]}',
      );
      await expect(editor.getByTestId("channel-route-row").first()).toContainText(
        "New session per thread",
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      expect(failures).toEqual([]);
    } finally {
      await apiDelete(request, `/channels/${id}`).catch(() => {});
      await apiDelete(request, `/projects/${project.id}?ttl_days=0`).catch(() => {});
    }
  });
}

test("GitHub comments use the shared inbound rules on desktop and phone @sanity", async ({
  page,
  request,
}) => {
  const id = tid("github");
  const project = await apiPost<{ id: string }>(request, "/projects", {
    name: tid("demo-reviews"),
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await apiPatch(request, "/settings", { theme: "dark" });
    await gotoView(page, "settings");
    await settingsSection(page, "connections", { connectionsTab: "channels" });
    await page.getByTestId("channel-provider").selectOption("github");
    await page.getByTestId("channel-add").click();
    const editor = page.getByTestId("channel-editor");
    await editor.getByTestId("channel-id").fill(id);
    const setup = editor.getByTestId("channel-github-setup-help");
    const instructions = page.getByTestId("channel-github-setup-help-content");
    await expect(page.getByTestId("channel-setup-steps")).toHaveCount(0);
    await setup.hover();
    await expect(instructions.locator("li")).toHaveCount(3);
    await expect(instructions).toContainText("Use a GitHub token");
    await setup.press("Escape");
    await expect(instructions).toBeHidden();
    await editor.getByTestId("channel-github-repository").fill("demo/workspace");
    await editor.getByTestId("channel-credential-token").fill("synthetic-token");
    await expect(editor.getByTestId("channel-github-transport")).toHaveValue("webhook");
    await expect(editor.getByTestId("channel-github-webhook-url")).toHaveValue(
      new RegExp(`/webhooks/github-channels/${id}$`),
    );
    await editor
      .getByTestId("channel-credential-webhook_secret")
      .fill("synthetic-local-webhook-secret-0000000");
    await editor.getByTestId("channel-recipients").click();
    await editor.getByTestId("channel-target-add").click();
    await expect(editor.getByTestId("channel-target-chat")).toHaveValue("demo/workspace");
    await editor.getByTestId("channel-target-name").fill("Demo maintainer");
    await editor.getByTestId("channel-target-users").fill("42");
    await editor.getByTestId("channel-target-thread").fill("17");
    await editor.getByTestId("channel-commands").click();
    await expect(editor.getByTestId("channel-commands-panel")).toBeVisible();
    await expect(editor.getByTestId("channel-recipients-panel")).toBeHidden();
    await editor.getByTestId("channel-recipients").click();
    await expect(editor.getByTestId("channel-target-thread")).toHaveValue("17");
    await editor.getByLabel("Allow inbound", { exact: true }).check();
    await editor.getByTestId("channel-target-apply").click();
    await editor.getByTestId("channel-routing").click();
    await editor.getByTestId("channel-route-add").click();
    await editor.getByTestId("channel-route-name").fill("Summarize review requests");
    await editor.getByTestId("channel-route-action").selectOption("agent");
    const condition = editor.getByTestId("channel-condition-row").first();
    await condition.getByLabel("Condition field").selectOption("text");
    await condition.getByLabel("Condition comparison").selectOption("starts_with");
    await condition.getByLabel("Condition value").fill("/orc summarize");
    await editor.getByTestId("channel-route-project").selectOption(project.id);
    const screenshotDir = process.env.ORC_SCREENSHOT_DIR;
    if (screenshotDir) {
      await editor
        .getByTestId("channel-route-editor")
        .evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: `${screenshotDir}/rules-editor-desktop.png` });
    }
    await editor.getByTestId("channel-route-apply").click();
    await editor.getByTestId("channel-save").click();
    await expect(page.getByRole("status").filter({ hasText: "Connection saved" })).toBeVisible();

    const stored = (await apiGet<Array<{ id: string }>>(request, "/channels")).find(
      (channel) => channel.id === id,
    );
    expect(stored).toMatchObject({
      config: { repository: "demo/workspace" },
      credentials: { token: { configured: true, source: "stored" } },
      targets: [{ chat_id: "demo/workspace", user_ids: ["42"], inbound: true, outbound: true }],
      routes: [
        { name: "Summarize review requests", action: { type: "agent", project_id: project.id } },
      ],
    });
    const probe = {
      chat: "demo/workspace",
      sender: "42",
      thread: "17",
      is_direct: false,
      is_mention: true,
    };
    for (const [text, matches] of [
      ["/orc summarize issue", true],
      ["/orc explain issue", false],
    ] as const) {
      const result = await apiPost<{ authorized: boolean; route_id: string | null }>(
        request,
        `/channels/${id}/route-test`,
        { ...probe, text },
      );
      expect(result.authorized).toBe(true);
      expect(!!result.route_id).toBe(matches);
    }
    const screenshots = process.env.ORC_SCREENSHOT_DIR;
    await editor.getByTestId("channel-routing").scrollIntoViewIfNeeded();
    if (screenshots) {
      await editor.getByTestId("channel-connection-tab").click();
      await setup.hover();
      await expect(instructions).toBeVisible();
      await page.screenshot({ path: `${screenshots}/github-setup-info-desktop.png` });
      await setup.press("Escape");
      await editor.getByTestId("channel-routing").click();
      await editor
        .getByTestId("channel-route-row")
        .first()
        .evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${screenshots}/github-channel-rule-desktop.png` });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await settingsSection(page, "connections", { connectionsTab: "channels" });
    await page.getByRole("button", { name: "Edit GitHub comments", exact: true }).click();
    await expect(editor.getByTestId("channel-github-repository")).toHaveValue("demo/workspace");
    await expect(editor.getByTestId("channel-credential-token")).toHaveValue("");
    await setup.click();
    // The scroll that revealed the button can reach the tooltip after activation.
    await setup.evaluate((button) => button.ownerDocument.dispatchEvent(new Event("scroll")));
    await expect(instructions).toBeVisible();
    if (screenshots) {
      await page.screenshot({ path: `${screenshots}/github-setup-info-phone.png` });
    }
    await setup.press("Escape");
    await expect(instructions).toBeHidden();
    await editor.getByTestId("channel-connection-tab").focus();
    await editor.getByTestId("channel-connection-tab").press("ArrowRight");
    await expect(editor.getByTestId("channel-recipients")).toHaveAttribute("aria-selected", "true");
    await editor.getByTestId("channel-recipients").press("ArrowRight");
    await expect(editor.getByTestId("channel-routing")).toHaveAttribute("aria-selected", "true");
    await expect(editor.getByTestId("channel-route-row").first()).toBeVisible();
    await expect(editor.getByTestId("channel-route-row").first()).toContainText(
      "Summarize review requests",
    );
    await editor.getByTestId("channel-preview-toggle").press("Enter");
    await editor.getByTestId("channel-preview-sender").fill("42");
    await editor.getByTestId("channel-preview-thread").fill("18");
    await editor.getByTestId("channel-preview-text").fill("/orc summarize this issue");
    await editor.getByTestId("channel-preview-run").click();
    await expect(editor.getByTestId("channel-preview-result")).toContainText(
      "No inbound recipient",
    );
    await editor.getByTestId("channel-preview-thread").fill("17");
    await editor.getByTestId("channel-preview-run").click();
    await expect(editor.getByTestId("channel-preview-result")).toContainText(
      "Matched Summarize review requests",
    );
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(390);
    const dbPath = process.env.PW_DB_PATH;
    if (!dbPath) throw new Error("Run with the isolated Playwright API harness");
    const fixture = {
      text: "/orc summarize this issue",
      origin: { url: "https://github.com/demo/workspace/issues/17#issuecomment-42" },
    };
    execFileSync(
      "bun",
      [
        "-e",
        `
      import { Database } from "bun:sqlite";
      const [path, id, payload] = process.argv.slice(1);
      const db = new Database(path);
      db.query("INSERT INTO channel_retries VALUES (?,?,?,?)").run(id,"demo-retry",payload,Date.now());
      db.close();
    `,
        dbPath,
        id,
        JSON.stringify(fixture),
      ],
      { timeout: 5000, windowsHide: true },
    );
    await page.reload();
    await settingsSection(page, "connections", { connectionsTab: "channels" });
    await page.getByRole("button", { name: "Edit GitHub comments", exact: true }).click();
    await editor.getByTestId("channel-routing").click();
    await editor.getByTestId("channel-retry-list").press("Enter");
    await expect(editor.getByText("Enable and connect GitHub to retry.")).toBeVisible();
    await expect(editor.getByRole("link", { name: fixture.text })).toHaveAttribute(
      "href",
      fixture.origin.url,
    );
    if (screenshots) {
      await editor
        .getByTestId("channel-retry-list")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${screenshots}/github-retries-phone.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
      await editor
        .getByTestId("channel-retry-list")
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${screenshots}/github-retries-desktop.png` });
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await expect(editor.getByTestId("channel-retry")).toBeDisabled();
    if (screenshots) {
      await editor
        .getByTestId("channel-routing")
        .evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${screenshots}/channel-tabs-phone.png` });
    }
  } finally {
    await apiDelete(request, `/channels/${id}`).catch(() => {});
    await apiDelete(request, `/projects/${project.id}`).catch(() => {});
  }
});
