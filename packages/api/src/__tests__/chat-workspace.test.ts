import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatThread } from "@orcai/core/chat";
import { resetConfig } from "@orcai/core/config";
import { req, setupTestApp, teardownTestApp } from "./helpers";

let app: ReturnType<typeof setupTestApp>;
const tempDirs: string[] = [];
const previous = { mock: process.env.ORC_E2E_CHAT_MOCK, host: process.env.ORC_SSH_HOST };
beforeAll(() => {
  process.env.ORC_E2E_CHAT_MOCK = "1";
  process.env.ORC_SSH_HOST = "";
  app = setupTestApp();
});
afterAll(() => {
  teardownTestApp();
  for (const [key, value] of [
    ["ORC_E2E_CHAT_MOCK", previous.mock],
    ["ORC_SSH_HOST", previous.host],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
});
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
test("should validate messages, host and Git repository before allocating a chat worktree", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orc-chat-workspace-")));
  tempDirs.push(cwd);
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], { timeout: 10000 });
    expect(result.exitCode).toBe(0);
  };
  git(["init"]);
  git([
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "--allow-empty",
    "-m",
    "Seed",
  ]);
  const workspace = { cwd, host: null, worktree: true };
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        messages: [{ role: "assistant", content: "Invalid" }],
        workspace,
      })
    ).status,
  ).toBe(400);
  expect(existsSync(join(cwd, ".orc", "worktrees"))).toBe(false);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        messages: [{ role: "user", content: "Hi" }],
        workspace: { ...workspace, host: "unknown-host" },
      })
    ).status,
  ).toBe(400);
  const nonrepo = mkdtempSync(join(tmpdir(), "orc-chat-nonrepo-"));
  tempDirs.push(nonrepo);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        messages: [{ role: "user", content: "Hi" }],
        workspace: { ...workspace, cwd: nonrepo },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        messages: [{ role: "user", content: "Hi" }],
        workspace: { ...workspace, base: "missing-branch" },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        messages: [{ role: "user", content: "Hi" }],
        workspace: { ...workspace, worktree: false, base: "main" },
      })
    ).status,
  ).toBe(400);
  const current = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])
    .stdout.toString()
    .trim();
  git(["switch", "-c", "issue/#42"]);
  git([
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "--allow-empty",
    "-m",
    "Issue base",
  ]);
  const releaseHead = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "HEAD"])
    .stdout.toString()
    .trim();
  git(["switch", current]);
  const response = await req(app, "POST", "/chat/stream", {
    messages: [{ role: "user", content: "Hi" }],
    workspace: { ...workspace, base: "issue/#42" },
  });
  expect(response.status).toBe(200);
  const events = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)));
  const thread = events.find((event) => event.type === "thread").thread as ChatThread;
  expect(thread.cwd.startsWith(join(cwd, ".orc", "worktrees"))).toBe(true);
  expect(thread.host).toBeNull();
  expect(
    Bun.spawnSync(["git", "-C", thread.cwd, "rev-parse", "HEAD"]).stdout.toString().trim(),
  ).toBe(releaseHead);
  const loaded = await (await req(app, "GET", `/chat/threads/${thread.id}`)).json<ChatThread>();
  expect(loaded.cwd).toBe(thread.cwd);
  expect(
    (
      await req(app, "POST", "/chat/stream", {
        threadId: thread.id,
        messages: [{ role: "user", content: "Next" }],
        workspace: { host: null, cwd },
      })
    ).status,
  ).toBe(400);
});

test("should start a new project chat in the project's folder when no folder is chosen", async () => {
  const scope = realpathSync(mkdtempSync(join(tmpdir(), "orc-chat-project-")));
  tempDirs.push(scope);
  const project = await (
    await req(app, "POST", "/projects", { name: "chat-default", scope })
  ).json<{ id: string }>();
  for (const workspace of [undefined, { host: null, worktree: false }]) {
    const response = await req(app, "POST", "/chat/stream", {
      projectId: project.id,
      messages: [{ role: "user", content: "Hi" }],
      ...(workspace ? { workspace } : {}),
    });
    expect(response.status).toBe(200);
    const thread = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)))
      .find((event) => event.type === "thread").thread as ChatThread;
    expect(thread.cwd).toBe(scope);
    expect(thread.projectId).toBe(project.id);
  }
});
