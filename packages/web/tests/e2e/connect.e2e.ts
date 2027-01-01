import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { API_BASE, AUTH_HEADERS, apiGet, apiPost, gotoView, repoRoot, tid } from "./_helpers";

const SECRET = "connect-e2e-other-orc";
let other: ChildProcess;
let home: string;
let base: string;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

const there = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
  return (await response.json()) as T;
};

test.beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "orc-connect-"));
  mkdirSync(join(home, ".orc"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  other = spawn("bun", [join(repoRoot(), "packages/api/src/index.ts")], {
    cwd: repoRoot(),
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "roaming"),
      LOCALAPPDATA: join(home, "local"),
      ORC_HOME: join(home, ".orc"),
      ORC_DB_PATH: join(home, "state.db"),
      ORC_KNOWLEDGE_ROOT: join(home, "knowledge"),
      ORC_API_HOST: "127.0.0.1",
      ORC_API_PORT: String(port),
      ORC_API_BASE: base,
      ORC_API_SECRET: SECRET,
    },
  });
  await expect
    .poll(() => there("/health").then(Boolean, () => false), { timeout: 30_000 })
    .toBe(true);
});

test.afterAll(async () => {
  if (other.exitCode === null) {
    const exited = once(other, "exit");
    // Bun's launcher on Windows runs the server as a child that outlives a plain kill.
    if (process.platform === "win32")
      spawnSync("taskkill", ["/F", "/T", "/PID", String(other.pid)], {
        timeout: 10_000,
        windowsHide: true,
      });
    else other.kill();
    await exited;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("connects two ORCs with a code, receives a task only after Accept, and disconnects", async ({
  page,
  request,
}) => {
  const title = tid("Water the plants");
  const project = await there<{ id: string }>("/projects", "POST", { name: tid("garden") });
  const task = await there<{ id: string }>("/tasks", "POST", { title, project_id: project.id });
  const mine = await apiPost<{ id: string }>(request, "/projects", { name: tid("inbox") });

  await gotoView(page, "settings");
  await page.goto("/settings?settingsSection=connect");
  await expect(page.getByTestId("connect-empty")).toBeVisible();
  await page.getByTestId("connect-show-code").click();
  const code = await page.getByTestId("connect-code-value").innerText();
  const url = API_BASE.replace(/\/api$/, "");
  await there("/peers", "POST", { url, my_url: base, code: code.replace(/\D/g, "") });

  const { peers } = await apiGet<{ peers: { id: string }[] }>(request, "/peers");
  const id = peers[0]?.id;
  const access = (kind: string) => page.getByTestId(`peer-access-${id}-${kind}`);
  await expect(access("off")).toBeChecked();
  await access("everything").click();
  await page.getByTestId("confirm-dialog-cancel").click();
  await expect(access("off")).toBeChecked();
  await access("chosen").click();
  await expect(access("chosen")).toBeChecked();

  const self = (await there<{ peers: { id: string }[] }>("/peers")).peers[0]?.id;
  await there(`/peers/${self}/send`, "POST", { kind: "task", ref: task.id, mode: "copy" });
  await expect(page.getByTestId("moves")).toContainText(title, { timeout: 20_000 });
  expect(
    (await request.get(`${API_BASE}/tasks/${task.id}`, { headers: AUTH_HEADERS })).status(),
  ).toBe(404);

  await page.getByTestId("moves").getByRole("button", { name: "Review" }).click();
  await expect(page.getByTestId("move-text")).toContainText(title);
  await page.getByTestId("move-target").selectOption(mine.id);
  await page.getByTestId("move-accept").click();
  await expect(page.getByTestId("move-review")).toHaveCount(0);
  const saved = await apiGet<{ title: string; project_id: string }>(request, `/tasks/${task.id}`);
  expect([saved.title, saved.project_id]).toEqual([title, mine.id]);

  await page.getByTestId("peer-disconnect").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("connect-empty")).toBeVisible();
  expect((await there<{ peers: unknown[] }>("/peers")).peers).toEqual([]);
});
