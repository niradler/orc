import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeGoalStatus, readClaudeGoal } from "../claude-goal";

const directory = mkdtempSync(join(tmpdir(), "orc-claude-goal-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const line = (goal: Record<string, unknown>) =>
  JSON.stringify({ type: "attachment", attachment: { type: "goal_status", ...goal } });

test.each([
  ["active", { met: false }, { status: "active" }],
  ["complete", { met: true, reason: "Tests pass" }, { status: "complete", reason: "Tests pass" }],
  ["cleared", { met: true, sentinel: true }, { status: "paused" }],
  ["failed", { failed: true, reason: "No access" }, { status: "blocked", reason: "No access" }],
] as const)("reads a %s goal", (_name, goal, expected) => {
  const transcript = [
    line({ condition: "ship  it", met: false }),
    line({ condition: "ship it", ...goal }),
    "{",
  ];
  expect(claudeGoalStatus(transcript.join("\n"), "ship\nit")).toEqual(expected);
});

test("ignores other goals, quoted markers and broken lines", () => {
  const transcript = [
    line({ condition: "another goal", met: true }),
    JSON.stringify({ message: 'mentions "goal_status" in text' }),
    '{"goal_status"',
  ].join("\n");
  expect(claudeGoalStatus(transcript, "ship it")).toEqual({ status: "unavailable" });
});

test("waits for the transcript to catch up", async () => {
  const project = join(directory, "projects", "demo");
  mkdirSync(project, { recursive: true });
  const file = join(project, "session.jsonl");
  writeFileSync(file, line({ condition: "ship it", met: false }));
  const reading = readClaudeGoal(directory, "session", "ship it");
  await Bun.sleep(100);
  writeFileSync(file, line({ condition: "ship it", met: true, reason: "Done" }));
  expect(await reading).toEqual({ status: "complete", reason: "Done" });
});
