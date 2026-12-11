import { expect, type Page, test } from "@playwright/test";
import { AUTH_HEADERS, apiPost, gotoView, tid } from "./_helpers";

async function capture(page: Page, name: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
}

test("@sanity a discussion forwards only an explicitly selected answer and reopens on mobile", async ({
  page,
  request,
}) => {
  const profile = tid("discussion");
  await apiPost(request, "/agents", {
    id: profile,
    content:
      "---\nname: Expert\ndescription: Discuss a proposed change.\n---\nConsider the question.",
  });
  for (const id of ["planner", "critic"]) {
    const result = await request.put(`/api/agent-instances/${id}`, {
      headers: AUTH_HEADERS,
      data: { definition: { id, profile, allowedPeers: id === "critic" ? ["planner"] : [] } },
    });
    expect(result.status(), await result.text()).toBe(200);
  }
  await gotoView(page, "skills");
  await page.goto("/packages/agents");
  await page.getByTestId("discussion-toggle").click();
  await page.getByTestId("discussion-help").focus();
  await expect(page.getByRole("tooltip")).toContainText("Choose who answers");
  await page.locator('[data-testid="discussion-member"][value="planner"]').check();
  await expect(page.getByTestId("discussion-help-content")).toBeHidden();
  await page.locator('[data-testid="discussion-member"][value="critic"]').check();
  const speaker = page.getByTestId("discussion-speaker");
  const prompt = page.getByTestId("discussion-prompt");
  const send = page.getByTestId("discussion-send");
  await expect(speaker).toHaveValue("planner");
  await prompt.fill("Reply with exactly: Review the migration.");
  await send.click();
  const turns = page.getByTestId("discussion-turn");
  await expect(turns.first()).toContainText("planner Review the migration");
  await expect(speaker).toHaveValue("critic");
  const quote = page.getByTestId("discussion-quote");
  await expect(quote).toHaveValue("");
  await quote.selectOption("0");
  await prompt.fill("Reply with exactly: Verify rollback.");
  await send.click();
  await expect(turns.last()).toContainText("critic Verify rollback");
  await expect(turns.last()).toContainText("Included answer 1");
  await capture(page, "discussion-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(turns).toHaveCount(2);
  await expect(turns.last()).toContainText("critic Verify rollback");
  await expect(quote).toHaveValue("");
  await capture(page, "discussion-phone");
});
