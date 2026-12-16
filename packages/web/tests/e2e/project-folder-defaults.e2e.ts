import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import { API_SECRET, apiDelete, apiPost, tid } from "./_helpers";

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

test("a new terminal in a project starts in the project's folder", async ({ page }) => {
  await page.goto(`/terminals?project=${projectId}`);
  await page.getByTestId("terminal-new").click();
  await expect(page.getByTestId("terminal-cwd")).toHaveValue(scope);
});
