import { expect, test } from "@playwright/test";
import { API_BASE, AUTH_HEADERS, apiDelete, apiGet, apiPost, gotoView, tid } from "./_helpers";

test("skill history shows dated changes and can reveal full versions", async ({ page }) => {
  await page.route("**/api/skills/orc-sdlc/history**", (route) =>
    route.fulfill({
      json: {
        changes: [
          {
            id: "history-test",
            action: "skill.updated",
            reason: "Update instructions",
            author: "Codex",
            created_at: 1700000000,
            previous_raw: "Unchanged heading\nOld instruction\n",
            raw: "Unchanged heading\nNew instruction\n",
          },
        ],
      },
    }),
  );
  await gotoView(page, "skills");
  await page
    .locator('[data-testid="skill-row"][data-skill-name="orc-sdlc"]')
    .getByTestId("skill-open")
    .click();
  const revision = page.getByTestId("skill-history-change");
  await expect(revision.locator("time")).toHaveAttribute("datetime", "2023-11-14T22:13:20.000Z");
  await revision.locator("summary").click();
  await expect(revision.getByTestId("skill-change-diff")).toContainText("- Old instruction");
  await expect(revision.getByTestId("skill-change-diff")).toContainText("+ New instruction");
  await expect(revision.getByTestId("skill-change-diff")).not.toContainText("Unchanged heading");
  await expect(revision.getByTestId("skill-change-full")).toHaveCount(0);
  await revision.getByRole("button", { name: "Show full skill" }).click();
  await expect(revision.getByTestId("skill-change-full")).toContainText("Unchanged heading");
  await revision.getByRole("button", { name: "Hide full skill" }).click();
  await expect(revision.getByTestId("skill-change-full")).toHaveCount(0);
});

test("reverting the latest instruction edit in history restores the previous instructions", async ({
  page,
  request,
}) => {
  const name = tid("pw-skill-revert");
  const source = (body: string) =>
    `---\nname: ${name}\ndescription: Revert fixture\n---\n${body}\n`;
  await apiPost(request, "/skills", { name, content: source("Baseline instructions.") });
  try {
    const original = await apiGet<{ content: string }>(request, `/skills/${name}?ref=SKILL.md`);
    const seeded = await request.put(`${API_BASE}/skills/${name}/instructions`, {
      headers: AUTH_HEADERS,
      data: {
        project_id: null,
        content: source("Agent instructions."),
        expected_content: original.content,
        reason: "Agent refinement",
        author: "agent",
      },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);

    await gotoView(page, "skills");
    await page.getByTestId("skill-search-input").fill(name);
    await page
      .locator(`[data-testid="skill-row"][data-skill-name="${name}"]`)
      .getByTestId("skill-open")
      .click();
    const changes = page.getByTestId("skill-history-change");
    await expect(changes).toHaveCount(1);

    for (const [body, count] of [
      ["First human instructions.", 2],
      ["Second human instructions.", 3],
    ] as const) {
      await page.getByTestId("markdown-mode-edit").click();
      await page.getByTestId("skill-file-content").fill(source(body));
      await page.getByTestId("document-save").click();
      await expect(page.getByTestId("document-save-status")).toHaveText("Saved");
      await expect(changes).toHaveCount(count);
    }
    await page.getByTestId("markdown-mode-read").click();
    await expect(page.getByTestId("markdown-preview")).toContainText("Second human instructions.");

    await page.getByTestId("skill-revert-reason").fill("Second edit was wrong");
    const latest = changes.first();
    await latest.locator("summary").click();
    await expect(latest.getByTestId("skill-change-diff")).toContainText(
      "+ Second human instructions.",
    );
    await latest.getByTestId("skill-revert-change").click();

    await expect(changes).toHaveCount(4);
    await expect(changes.first().locator("summary")).toContainText("skill.reverted");
    await expect(page.getByTestId("markdown-preview")).toContainText("First human instructions.");
    await expect(page.getByTestId("markdown-preview")).not.toContainText(
      "Second human instructions.",
    );
    const reverted = await apiGet<{ content: string }>(request, `/skills/${name}?ref=SKILL.md`);
    expect(reverted.content).toBe(source("First human instructions."));
  } finally {
    await apiDelete(request, `/skills/${name}`);
  }
});
