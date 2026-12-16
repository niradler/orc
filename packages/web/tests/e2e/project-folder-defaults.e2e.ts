import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import { API_SECRET, apiDelete, apiGet, apiPost, tid } from "./_helpers";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-project-folder-")));
const scope = join(root, "project-home");
const elsewhere = join(root, "last-used");
let projectId = "";

test.beforeAll(async ({ request }) => {
  mkdirSync(scope);
  mkdirSync(elsewhere);
  projectId = (await apiPost<{ id: string }>(request, "/projects", { name: tid("folder"), scope }))
    .id;
});

test.afterAll(async ({ request }) => {
  await apiDelete(request, `/projects/${projectId}`);
  rmSync(root, { recursive: true, force: true });
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ({ secret, last }) => {
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      localStorage.setItem(
        "orc_folder_history",
        JSON.stringify({ local: { last, recent: [last] } }),
      );
    },
    { secret: API_SECRET, last: elsewhere },
  );
});

test("a new chat in a project starts in the project's folder", async ({ page }) => {
  await page.goto(`/chat?project=${projectId}`);
  await expect(page.getByTestId("chat-workspace-folder-name")).toHaveText(basename(scope));
});

test("a project on another host does not put its folder in a local chat", async ({ page }) => {
  await page.route(/\/api\/projects(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const body = await (await route.fetch()).json();
    body.projects.push({
      ...body.projects.find((project: { id: string }) => project.id === projectId),
      id: "remote-project",
      name: "remote",
      scope: "/home/remote/remote-repo",
      host: "elsewhere-box",
    });
    await route.fulfill({ json: body });
  });
  const loaded = page.waitForResponse(/\/api\/projects(?:\?.*)?$/);
  await page.goto("/chat?project=remote-project");
  await loaded;
  await expect(page.getByRole("banner").first()).toContainText("remote");
  await page.waitForTimeout(500);
  await expect(page.getByTestId("chat-workspace-folder-name")).toHaveText(basename(elsewhere));
});

test("a new terminal in a project starts in the project's folder", async ({ page, request }) => {
  await page.goto(`/terminals?project=${projectId}`);
  await page.getByTestId("terminal-new").click();
  await expect(page.getByTestId("terminal-cwd")).toHaveValue(scope);
  await page.getByTestId("terminal-launch-shell").click();
  await expect(page).toHaveURL(/\/terminals\/[^/?]+/);
  const id = new URL(page.url()).pathname.split("/").pop() ?? "";
  const { terminals } = await apiGet<{
    terminals: { id: string; cwd: string; project_id: string | null }[];
  }>(request, "/terminals");
  expect(terminals.find((terminal) => terminal.id === id)).toMatchObject({
    cwd: scope,
    project_id: projectId,
  });
  await apiDelete(request, `/terminals/${id}`);
});

test("the terminal folder follows a project list that loads after the menu opens", async ({
  page,
}) => {
  await page.route(/\/api\/projects(?:\?.*)?$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.goto(`/terminals?project=${projectId}&new=1`);
  await expect(page.getByTestId("terminal-cwd")).toHaveValue(elsewhere);
  await expect(page.getByTestId("terminal-cwd")).toHaveValue(scope);
});
