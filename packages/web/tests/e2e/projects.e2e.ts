import { expect, test } from "@playwright/test";
import { openFinalFormStep, revealFormField } from "./_form-ui";
import { apiDelete, apiGet, apiPost, gotoView, tid } from "./_helpers";

interface Project {
  id: string;
  name: string;
  status: string;
  git_remote_url: string | null;
  workspace?: {
    setup_script: string | null;
    dev_script: string | null;
    port_base: number | null;
    port_count: number;
    env: { name: string; value: string | null; secret: boolean }[];
  };
}

test.describe("Projects CRUD", () => {
  test("saves, reopens, changes and clears an optional project Git remote URL", async ({
    page,
    request,
  }) => {
    const name = tid("pw-project-remote");
    await gotoView(page, "projects");
    await page.getByTestId("new-project-button").click();
    await revealFormField(page, page.getByTestId("project-name-input"));
    await page.getByTestId("project-name-input").fill(name);
    const newProjectPick = page.getByTestId("project-pick-folder");
    await revealFormField(page, newProjectPick);
    await newProjectPick.click();
    await expect(page.getByTestId("folder-picker-dialog")).toBeVisible();
    await page.getByTestId("remote-folder-cancel").click();
    await expect(page.getByTestId("folder-picker-dialog")).toBeHidden();
    await revealFormField(page, page.getByTestId("project-first-task"));
    await page.getByTestId("project-first-task").uncheck();
    await revealFormField(page, page.getByTestId("project-git-remote-url"));
    await page.getByTestId("project-git-remote-url").fill("https://github.com/acme/project.git");
    await openFinalFormStep(page);
    await page.getByTestId("project-submit").click();
    const row = page.locator(`[data-testid="project-row"][data-project-name="${name}"]`);
    await expect(row).toBeVisible();
    const id = await row.getAttribute("data-project-id");
    try {
      await page.reload();
      await row.click();
      const remote = page.getByTestId("edit-project-git-remote-url");
      await revealFormField(page, remote);
      await expect(remote).toHaveValue("https://github.com/acme/project.git");
      const pickFolder = page.getByTestId("edit-project-pick-folder");
      await revealFormField(page, pickFolder);
      await pickFolder.click();
      await expect(page.getByTestId("folder-picker-dialog")).toBeVisible();
      await expect(page.getByTestId("remote-folder-selection")).not.toHaveValue("");
      await page.getByTestId("remote-folder-cancel").click();
      await expect(page.getByTestId("folder-picker-dialog")).toBeHidden();
      await expect(pickFolder).toBeFocused();
      await page.screenshot({ path: "../../.claude/docs/project-git-remote-desktop.png" });
      await remote.fill("git@github.com:acme/project.git");
      await openFinalFormStep(page);
      await page.getByTestId("edit-project-submit").click();
      await expect(page.getByTestId("edit-project-dialog")).not.toBeVisible();
      await row.click();
      await expect(remote).toHaveValue("git@github.com:acme/project.git");
      await revealFormField(page, remote);
      await remote.fill("");
      await openFinalFormStep(page);
      await page.getByTestId("edit-project-submit").click();
      await expect(page.getByTestId("edit-project-dialog")).not.toBeVisible();
      await page.reload();
      await row.click();
      await expect(remote).toHaveValue("");
      expect(
        (await apiGet<Project>(request, `/projects/${id}?ttl_days=0`)).git_remote_url,
      ).toBeNull();
    } finally {
      await apiDelete(request, `/projects/${id}?ttl_days=0`);
    }
  });
  test("saves workspace scripts, ports and a masked secret", async ({ page, request }) => {
    const name = tid("pw-project-workspace");
    await gotoView(page, "projects");
    await page.getByTestId("new-project-button").click();
    await revealFormField(page, page.getByTestId("project-name-input"));
    await page.getByTestId("project-name-input").fill(name);
    await revealFormField(page, page.getByTestId("project-first-task"));
    await page.getByTestId("project-first-task").uncheck();
    await revealFormField(page, page.getByTestId("project-setup-script"));
    await page.getByTestId("project-setup-script").fill("bun install");
    await page.getByTestId("project-dev-script").fill("bun run dev --port $ORC_PORT");
    await page.getByTestId("project-port-base").fill("4100");
    await page.getByTestId("project-port-count").fill("4");
    await page.locator("summary", { hasText: "Workspace environment variables" }).click();
    await page.getByTestId("project-env-add").click();
    await page.getByLabel("Variable 1 name").fill("API_TOKEN");
    await page.getByLabel("Variable 1 value").fill("super-secret");
    await page.getByLabel("Secret").check();
    await openFinalFormStep(page);
    await page.getByTestId("project-submit").click();
    const row = page.locator(`[data-testid="project-row"][data-project-name="${name}"]`);
    await expect(row).toBeVisible();
    const id = await row.getAttribute("data-project-id");
    try {
      const saved = await apiGet<Project>(request, `/projects/${id}?ttl_days=0`);
      expect(saved.workspace).toMatchObject({
        setup_script: "bun install",
        dev_script: "bun run dev --port $ORC_PORT",
        port_base: 4100,
        port_count: 4,
        env: [{ name: "API_TOKEN", value: null, secret: true }],
      });
      await page.reload();
      await row.click();
      await revealFormField(page, page.getByTestId("project-setup-script"));
      await expect(page.getByTestId("project-setup-script")).toHaveValue("bun install");
      await expect(page.getByTestId("project-dev-script")).toHaveValue(
        "bun run dev --port $ORC_PORT",
      );
      await expect(page.getByTestId("project-port-base")).toHaveValue("4100");
      await expect(page.getByTestId("project-port-count")).toHaveValue("4");
      await expect(page.getByLabel("Variable 1 name")).toHaveValue("API_TOKEN");
      await expect(page.getByLabel("Variable 1 value")).toHaveValue("");
    } finally {
      await apiDelete(request, `/projects/${id}?ttl_days=0`);
    }
  });
  test("create via UI, then delete via UI", async ({ page, request }) => {
    const name = tid("pw-proj");
    await gotoView(page, "projects");
    await expect(page.getByTestId("view-title")).toHaveText(/projects/i);

    // Create
    await page.getByTestId("new-project-button").click();
    await revealFormField(page, page.getByTestId("project-name-input"));
    await page.getByTestId("project-name-input").fill(name);
    await revealFormField(page, page.getByTestId("project-first-task"));
    await page.getByTestId("project-first-task").uncheck();
    await openFinalFormStep(page);
    await page.getByTestId("project-submit").click();

    // Row appears
    const row = page.locator(`[data-testid="project-row"][data-project-name="${name}"]`);
    await expect(row).toBeVisible();
    const projectId = await row.getAttribute("data-project-id");

    // Delete via UI. Deletion archives first, so it leaves the Active filter.
    await page.getByTestId("projects-filter-active").click();
    await row.getByTestId("project-delete").click();
    await page.getByTestId("confirm-dialog-confirm").click();

    await expect(row).toHaveCount(0);
    await page.getByTestId("projects-filter-archived").click();
    const archivedRow = page.locator(`[data-testid="project-row"][data-project-name="${name}"]`);
    await expect(archivedRow).toBeVisible();
    await expect(archivedRow.getByTestId("project-deletes")).toContainText("deletes in 30 days");
    await archivedRow.getByTestId("project-restore").click();
    await expect(archivedRow.getByTestId("project-deletes")).toHaveCount(0);
    if (projectId) await apiDelete(request, `/projects/${projectId}?ttl_days=0`);
  });

  test("update via API reflects in UI", async ({ page, request }) => {
    const name = tid("pw-proj-u");
    const created = await apiPost<Project>(request, "/projects", {
      name,
      status: "active",
    });
    try {
      await gotoView(page, "projects");
      const row = page.locator(`[data-testid="project-row"][data-project-id="${created.id}"]`);
      await expect(row).toContainText(name);
    } finally {
      await apiDelete(request, `/projects/${created.id}?ttl_days=0`);
    }
  });

  test("edit project name via UI updates in table", async ({ page, request }) => {
    const name = tid("pw-proj-edit");
    const updatedName = `${name}-renamed`;
    const created = await apiPost<Project>(request, "/projects", {
      name,
      status: "active",
    });

    try {
      await gotoView(page, "projects");

      // Click the row to open the edit dialog
      const row = page.locator(`[data-testid="project-row"][data-project-id="${created.id}"]`);
      await expect(row).toBeVisible();
      await row.click();

      const editDialog = page.getByTestId("edit-project-dialog");
      await expect(editDialog).toBeVisible();

      // Clear and type the new name
      const nameInput = editDialog.getByTestId("edit-project-name-input");
      await nameInput.clear();
      await nameInput.fill(updatedName);

      await openFinalFormStep(page);
      await editDialog.getByTestId("edit-project-submit").click();

      // The row in the table should now show the new name
      const updatedRow = page.locator(
        `[data-testid="project-row"][data-project-name="${updatedName}"]`,
      );
      await expect(updatedRow).toBeVisible();
      await expect(editDialog).not.toBeVisible();
    } finally {
      await apiDelete(request, `/projects/${created.id}?ttl_days=0`);
    }
  });

  test("archive a project via the UI, then restore it", async ({ page, request }) => {
    const name = tid("pw-proj-archive");
    const created = await apiPost<Project>(request, "/projects", { name, status: "active" });
    try {
      await gotoView(page, "projects");
      await page.getByTestId("projects-filter-active").click();
      const row = page.locator(`[data-testid="project-row"][data-project-id="${created.id}"]`);
      await expect(row).toBeVisible();

      await row.getByTestId("project-select").check();
      await page.getByTestId("projects-bulk-archived").click();
      await expect(row).toHaveCount(0);

      await page.getByTestId("projects-filter-archived").click();
      await expect(row).toBeVisible();
      await row.getByTestId("project-select").check();
      await page.getByTestId("projects-bulk-active").click();
      await expect(row).toHaveCount(0);

      await page.getByTestId("projects-filter-active").click();
      await expect(row).toBeVisible();
      expect((await apiGet<Project>(request, `/projects/${created.id}`)).status).toBe("active");
    } finally {
      await apiDelete(request, `/projects/${created.id}?ttl_days=0`);
    }
  });

  test("project status filter tab works", async ({ page, request }) => {
    const activeName = tid("pw-proj-active");
    const archivedName = tid("pw-proj-archived");
    const activeProj = await apiPost<Project>(request, "/projects", {
      name: activeName,
      status: "active",
    });
    const archivedProj = await apiPost<Project>(request, "/projects", {
      name: archivedName,
      status: "archived",
    });

    try {
      await gotoView(page, "projects");

      // Click "Active" tab
      await page.getByRole("tab", { name: /^active/i }).click();

      await expect(
        page.locator(`[data-testid="project-row"][data-project-id="${activeProj.id}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`[data-testid="project-row"][data-project-id="${archivedProj.id}"]`),
      ).toHaveCount(0);

      // Click "Archived" tab
      await page.getByRole("tab", { name: /^archived/i }).click();

      await expect(
        page.locator(`[data-testid="project-row"][data-project-id="${archivedProj.id}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`[data-testid="project-row"][data-project-id="${activeProj.id}"]`),
      ).toHaveCount(0);
    } finally {
      await apiDelete(request, `/projects/${activeProj.id}?ttl_days=0`);
      await apiDelete(request, `/projects/${archivedProj.id}?ttl_days=0`);
    }
  });
});
