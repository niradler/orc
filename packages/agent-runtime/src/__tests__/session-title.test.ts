import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import { userHome } from "@orcai/core/home";
import * as models from "../models";
import { suggestSessionTitle } from "../session-title";
import { supervise } from "../supervisor";

test("detached titles preserve the chat account and avoid project-specific provider routing", async () => {
  const root = mkdtempSync(join(userHome(), "orc-title-routing-"));
  const cwd = join(root, "app");
  const saved = { ORC_HOME: process.env.ORC_HOME, AWS_PROFILE: process.env.AWS_PROFILE };
  const command = spyOn(models, "agentCommand").mockResolvedValue(["fixture"]);
  const catalog = spyOn(models, "discoverAgentModels").mockResolvedValue([
    { id: "haiku", label: "Haiku" },
  ]);
  const spawn = spyOn(Bun, "spawn").mockImplementation(((
    args: string[],
    opts: { env: Record<string, string> },
  ) => {
    expect(opts.env?.AWS_PROFILE).toBe("fixture-account");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    const response = args.includes("--output-format")
      ? JSON.stringify({
          result: JSON.stringify({ decision: "blocked", question: "" }),
          total_cost_usd: 0.001,
        })
      : "Review billing totals";
    return { stdout: new Response(response).body, exited: Promise.resolve(0) };
  }) as unknown as typeof Bun.spawn);
  try {
    process.env.ORC_HOME = join(root, "home");
    process.env.AWS_PROFILE = "fixture-account";
    resetConfig();
    mkdirSync(cwd);
    mkdirSync(join(root, ".claude"));
    mkdirSync(join(root, ".codex"));
    const settings = join(root, ".claude", "settings.local.json");
    writeFileSync(settings, '{"permissions":{"allow":[]}}');
    expect(await suggestSessionTitle("claude", "Review totals", "claude", cwd)).toBe(
      "Review billing totals",
    );
    const signal = new AbortController().signal;
    expect(await supervise("claude", "{}", "claude", cwd, signal)).toEqual({
      decision: "blocked",
      model: "haiku",
      costUsd: 0.001,
    });
    catalog.mockResolvedValueOnce([{ id: "opus", label: "Opus" }]);
    expect(await supervise("claude", "{}", "claude", cwd, signal)).toBeNull();
    writeFileSync(settings, '{"env":{"AWS_PROFILE":"project-account"}}');
    writeFileSync(join(root, ".codex", "config.toml"), 'model_provider = "custom"');
    for (const agent of ["claude", "codex"] as const)
      expect(await suggestSessionTitle(agent, "Review totals", agent, cwd)).toBeNull();
    expect(command).toHaveBeenCalledTimes(3);
    expect(catalog).toHaveBeenCalledTimes(3);
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    spawn.mockRestore();
    catalog.mockRestore();
    command.mockRestore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfig();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
