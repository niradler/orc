import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { API_SECRET, repoRoot } from "./_helpers";

const headers = { Authorization: `Bearer ${API_SECRET}` };
test("follow a standing goal to its evidence", async ({ page, request }) => {
  const post = async (path: string, data: unknown = {}) => {
    const response = await request.post(`/api/${path}`, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  const thread = await post("chat/assistant/thread");
  const project = await post("projects", { name: "harbor-dispatch" });
  const task = await post("tasks", {
    title: "North route dispatch",
    project_id: project.id,
    status: "doing",
    progress: 45,
    body: "Confirm the morning delivery window.",
  });
  expect(
    (await request.patch(`/api/tasks/${task.id}`, { headers, data: { progress: 45 } })).ok(),
  ).toBe(true);
  const goal = execFileSync(
    "bun",
    [
      "-e",
      `
    import {getSqlite} from "./packages/db/src/client.ts";
    import {createStandingGoal,runHeartbeat} from "./packages/runner/src/standing-goals.ts";
    const db=getSqlite();
    const goal=createStandingGoal(process.argv[1],process.argv[2],"Confirm north route delivery",{kind:"follow_up",criteria:"Confirm receipt",next_step:"Ask the depot to confirm receipt",watch_task:process.argv[3]});
    const job=db.query("SELECT id,action FROM jobs WHERE name='heartbeat'").get();
    const action=JSON.parse(job.action);
    Object.assign(action.heartbeat,{start_hour:0,end_hour:24});
    db.run("UPDATE jobs SET enabled=1,action=? WHERE id=?",[JSON.stringify(action),job.id]);
    try { if(JSON.parse(runHeartbeat(job.id,action.heartbeat)).offered!==1) throw Error("No offer"); }
    finally {db.run("UPDATE jobs SET enabled=0 WHERE id=?",[job.id]);}
    console.log(goal);
  `,
      thread.id,
      project.id,
      task.id,
    ],
    { cwd: repoRoot(), windowsHide: true, timeout: 15000, encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .at(-1);
  await page.addInitScript(
    (secret) =>
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret),
    API_SECRET,
  );
  const dir = process.env.ORC_SCREENSHOT_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      if (dir) await page.screenshot({ path: join(dir, `after-${width}-${name}.png`) });
    };
    await page.setViewportSize({ width, height });
    await page.goto(`/chat?chatThread=${thread.id}&project=all`);
    const card = page.getByTestId("chat-delivery-card").filter({ hasText: "Goal review" });
    await card.getByTestId("chat-delivery-toggle").click({ timeout: 7000 });
    const links = card.getByTestId("chat-delivery-link");
    await expect(links.first()).toHaveAttribute("href", `/tasks/${goal}?project=${project.id}`);
    await expect(card).toContainText("doing (45%)");
    await capture("goal");
    await expect(links).toHaveText(["Goal", "Watched task"]);
    for (const [index, id] of [goal, task.id].entries()) {
      await links.nth(index).click();
      await expect(page).toHaveURL(new RegExp(`/tasks/${id}[?]project=${project.id}`));
      await expect(page.getByTestId("task-detail-sheet")).toContainText(
        index === 0 ? "Confirm north route delivery" : task.title,
      );
      if (index === 0)
        await expect(page.getByRole("link", { name: "Watched task" })).toHaveAttribute(
          "href",
          `/tasks/${task.id}?project=${project.id}`,
        );
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(thread.id));
      if (!(await links.first().isVisible()))
        await card.getByTestId("chat-delivery-toggle").click();
    }
  }
});
