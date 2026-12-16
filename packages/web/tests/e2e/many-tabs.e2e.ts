import type { HumanRequest } from "@orcai/core/human-requests";
import type { NotificationPage } from "@orcai/core/notifications";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { API_BASE, AUTH_HEADERS, apiGet, apiPost, gotoView, tid } from "./_helpers";

async function ask(request: APIRequestContext, title: string): Promise<HumanRequest> {
  return apiPost<HumanRequest>(request, "/human-requests", {
    kind: "question",
    title,
    prompt: "Every open tab should hear this",
    origin: { backend: "test", session_id: tid("tabs"), request_id: title },
  });
}

test("should load nine tabs and keep every one live from one update stream", async ({
  context,
  request,
}) => {
  test.setTimeout(120_000);
  for (const item of (await apiGet<NotificationPage>(request, "/notifications?limit=100"))
    .notifications)
    await request.patch(`${API_BASE}/notifications/${item.id}`, {
      headers: AUTH_HEADERS,
      data: { dismissed: true },
    });
  let streams = 0;
  context.on("request", (sent) => {
    if (new URL(sent.url()).pathname.endsWith("/events")) streams++;
  });
  const pages: Page[] = [];
  for (let index = 0; index < 9; index++) {
    const page = await context.newPage();
    await gotoView(page, "tasks");
    await expect(page.getByRole("banner").first()).toBeVisible();
    pages.push(page);
  }
  expect(streams).toBe(1);
  const created = [await ask(request, "First tab update")];
  try {
    for (const page of pages)
      await expect(page.getByTestId("notification-unread").first()).toHaveText("1");
    await pages[0].close();
    await expect.poll(() => streams, { message: "a remaining tab takes over" }).toBe(2);
    created.push(await ask(request, "Second tab update"));
    for (const page of pages.slice(1))
      await expect(page.getByTestId("notification-unread").first()).toHaveText("2");
  } finally {
    for (const item of created)
      await apiPost(request, `/human-requests/${item.id}/cancel`, { version: item.version });
  }
});

test("focusing another tab after sleep reconnects the shared stream", async ({ context }) => {
  let streams = 0;
  context.on("request", (sent) => {
    if (new URL(sent.url()).pathname.endsWith("/events")) streams++;
  });
  const leader = await context.newPage();
  await leader.clock.install();
  await gotoView(leader, "tasks");
  await expect(leader.getByRole("banner").first()).toBeVisible();
  const follower = await context.newPage();
  await gotoView(follower, "tasks");
  await expect(follower.getByRole("banner").first()).toBeVisible();
  expect(streams).toBe(1);
  await leader.clock.fastForward(30_000);
  await follower.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => streams).toBe(2);
});
