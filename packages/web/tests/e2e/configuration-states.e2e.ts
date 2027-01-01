import { expect, test } from "@playwright/test";
import { olderConnections } from "./_chat-ui";
import { gotoView } from "./_helpers";

const pages = [
  {
    name: "Knowledge bases",
    view: "knowledge",
    endpoint: "/kb/bases",
    empty: { knowledge_bases: [] },
  },
  { name: "Memories", view: "memories", endpoint: "/memories", empty: { memories: [], total: 0 } },
  { name: "Skills", view: "skills", endpoint: "/skills", empty: { skills: [], broken: [] } },
  {
    name: "Packages",
    view: "packages",
    endpoint: "/agent-packages",
    empty: { packages: [], broken: [] },
  },
  { name: "Agents", view: "agents", endpoint: "/agents", empty: { agents: [], broken: [] } },
  { name: "Projects", view: "projects", endpoint: "/projects", empty: { projects: [] } },
  {
    name: "Settings",
    view: "settings",
    endpoint: "/ssh",
    empty: { supported: true, host: null, remote_port: 7700, locked: false, hosts: [] },
  },
  {
    name: "Rules",
    view: "rules",
    endpoint: "/rules",
    empty: { enabled: true, events: {}, adapters: [], history: [], decisions: [], actions: [] },
  },
] as const;

for (const scenario of pages) {
  test(`${scenario.name} distinguishes loading, request failure and an empty successful result`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let state: "loading" | "failed" | "empty" = "loading";
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() !== "GET" || url.pathname !== `/api${scenario.endpoint}`) {
        await route.continue();
        return;
      }
      if (state === "loading") await released;
      await route.fulfill({
        status: state === "empty" ? 200 : 503,
        contentType: "application/json",
        body: JSON.stringify(
          state === "empty" ? scenario.empty : { error: "Temporary validation outage" },
        ),
      });
    });
    const loading = page.getByTestId("loading-skeleton").or(page.getByTestId("page-loading"));
    const failed = page
      .getByTestId("error-state")
      .or(page.getByTestId("page-error"))
      .or(page.getByTestId("rules-error"))
      .or(page.getByTestId("package-error"));
    const empty = page.getByTestId("empty-state").or(page.getByTestId("page-empty"));
    try {
      await gotoView(page, scenario.view);
      if (scenario.view === "settings") {
        await olderConnections(page);
        await page.getByTestId("ssh-host-change").click();
      }
      await expect(loading.first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`${scenario.view}-loading.png`) });
      state = "failed";
      release();
      await expect(failed.first()).toBeVisible({ timeout: 15_000 });
      await expect(empty).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${scenario.view}-failed.png`) });
      state = "empty";
      await page.reload();
      if (scenario.view === "settings") {
        await olderConnections(page);
        await expect(page.getByTestId("hosts-settings")).toBeVisible();
        await expect(page.getByTestId("ssh-settings")).toBeHidden();
        await page.getByTestId("ssh-host-change").click();
        const ssh = page.getByTestId("ssh-settings");
        await expect(ssh.getByTestId("ssh-host-picker")).toBeVisible();
        await expect(ssh.getByTestId("page-empty")).toContainText("No Host entries");
      } else await expect(empty.first()).toBeVisible();
      await expect(failed).toHaveCount(0);
      await expect(loading).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${scenario.view}-empty.png`) });
      expect(errors).toEqual([]);
    } finally {
      release();
    }
  });
}
