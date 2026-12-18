import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { apiGet, gotoView, repoRoot, tid } from "./_helpers";

function claudePreToolHook(input: Record<string, unknown>) {
  return spawnSync("bun", ["packages/cli/src/index.ts", "rules", "hook", "claude", "PreToolUse"], {
    cwd: repoRoot(),
    env: process.env,
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", ...input }),
    encoding: "utf8",
    timeout: 20000,
  });
}

test("a rule saved in the UI denies an agent's rm through the native hook and records the denial", async ({
  page,
  request,
}) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "orc-rule-enforcement-")));
  const session = tid("rule-enforcement");
  try {
    await gotoView(page, "rules");
    await page.getByTestId("rules-settings-tab").click();
    await page.getByTestId("rules-workspace").fill(workspace);
    await page.getByTestId("rules-reason").fill("Block deletes");
    await page.getByTestId("rules-applied-tab").click();
    await page.getByTestId("rule-new").click();
    await page.getByTestId("event-rule-id").fill("deny-rm");
    await page.getByTestId("event-rule-reason").fill("Deleting files needs a human");
    await page.getByTestId("rule-filter-field").first().fill("input.command");
    await page.getByTestId("rule-filter-operator").selectOption("regex");
    await page.getByTestId("rule-filter-value").fill("\\brm\\b");
    await page.getByTestId("event-rule-save").click();
    await expect(
      page
        .getByTestId("rule-revision")
        .filter({ hasText: workspace })
        .getByTestId("saved-event-rule"),
    ).toContainText("deny-rm");

    const denied = claudePreToolHook({
      session_id: session,
      cwd: workspace,
      tool_use_id: `${session}-rm`,
      tool_input: { command: "rm -rf build" },
    });
    expect(denied.status, denied.stderr).toBe(2);
    expect(JSON.parse(denied.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("Deleting files needs a human"),
      },
    });
    expect(denied.stderr).toContain("deny-rm: Deleting files needs a human");

    const allowed = claudePreToolHook({
      session_id: session,
      cwd: workspace,
      tool_use_id: `${session}-ls`,
      tool_input: { command: "ls build" },
    });
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({});

    await page.goto(`/rules?workspace=${encodeURIComponent(workspace)}`);
    await expect(page.getByTestId("rules-metrics")).toContainText("1 denials");
    await page.getByTestId("rules-settings-tab").click();
    const activity = page.getByTestId("rules-decisions");
    await activity.locator("summary").click();
    await expect(activity).toContainText(session);
    await expect(activity).toContainText('\\"decision\\":\\"deny\\"');

    const audit = await apiGet<{ entries: { action: string; snapshot: { workspace?: string } }[] }>(
      request,
      "/audit?scope=all&limit=100",
    );
    expect(
      audit.entries.some(
        (entry) => entry.action === "rule.activated" && entry.snapshot?.workspace === workspace,
      ),
    ).toBe(true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
