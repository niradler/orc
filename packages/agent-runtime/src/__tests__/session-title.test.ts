import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import { userHome } from "@orcai/core/home";
import * as models from "../models";
import { suggestSessionTitle } from "../session-title";
import { supervise } from "../supervisor";

test("goal reviews survive fenced replies, one failed call and unrelated project settings", async () => {
  const root = mkdtempSync(join(userHome(), "orc-goal-review-"));
  const cwd = join(root, "app");
  const orcHome = process.env.ORC_HOME;
  const command = spyOn(models, "agentCommand").mockResolvedValue(["fixture"]);
  const catalog = spyOn(models, "discoverAgentModels").mockResolvedValue([
    { id: "haiku", label: "Haiku" },
  ]);
  const accepted = '{"decision":"accept"}';
  const replies: { text: string; code?: number }[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
    const { text, code = 0 } = replies.shift() ?? { text: "", code: 1 };
    const output = JSON.stringify({ result: text, is_error: code !== 0, total_cost_usd: 0.001 });
    return { stdout: new Response(output).body, exited: Promise.resolve(code) };
  }) as unknown as typeof Bun.spawn);
  try {
    process.env.ORC_HOME = join(root, "home");
    resetConfig();
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    const review = () => {
      spawn.mockClear();
      return supervise("claude", "{}", "claude", cwd, new AbortController().signal);
    };

    replies.push({ text: `\`\`\`json\n${accepted}\n\`\`\`` });
    expect(await review()).toMatchObject({ decision: "accept" });
    expect(spawn).toHaveBeenCalledTimes(1);

    replies.push({ text: "Overloaded", code: 1 }, { text: accepted });
    expect(await review()).toMatchObject({ decision: "accept" });
    expect(spawn).toHaveBeenCalledTimes(2);

    expect(await review()).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);

    const settings = join(cwd, ".claude", "settings.json");
    writeFileSync(
      settings,
      '{"enabledMcpjsonServers":["orc"],"enabledPlugins":{},"statusLine":{"type":"command","command":"x"}}',
    );
    replies.push({ text: accepted });
    expect(await review()).toMatchObject({ decision: "accept" });
    for (const key of ["env", "apiKeyHelper", "model", "futureRouting"]) {
      writeFileSync(settings, JSON.stringify({ enabledPlugins: {}, [key]: "x" }));
      expect(await review()).toBeNull();
      expect(spawn).not.toHaveBeenCalled();
    }
  } finally {
    spawn.mockRestore();
    catalog.mockRestore();
    command.mockRestore();
    if (orcHome === undefined) delete process.env.ORC_HOME;
    else process.env.ORC_HOME = orcHome;
    resetConfig();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("detached requests preserve account routing and rewrite invalid supervisor messages", async () => {
  const root = mkdtempSync(join(userHome(), "orc-title-routing-"));
  const cwd = join(root, "app");
  const saved = { ORC_HOME: process.env.ORC_HOME, AWS_PROFILE: process.env.AWS_PROFILE };
  const command = spyOn(models, "agentCommand").mockResolvedValue(["fixture"]);
  const catalog = spyOn(models, "discoverAgentModels").mockResolvedValue([
    { id: "haiku", label: "Haiku" },
  ]);
  const reviews: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((
    args: string[],
    opts: { env: Record<string, string> },
  ) => {
    expect(opts.env?.AWS_PROFILE).toBe("fixture-account");
    if (args.includes("--output-format"))
      expect(opts.env?.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    const response = args.includes("--output-format")
      ? JSON.stringify({
          result: JSON.stringify(reviews.shift() ?? { decision: "blocked", question: "" }),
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
    const config = join(root, ".codex", "config.toml");
    const tools =
      '[mcp_servers.orc]\ncommand = "fixture"\n[mcp_servers.orc.tools.tool_invoke]\napproval_mode = "prompt"';
    const review = () => supervise("codex", "{}", "codex", cwd, signal, { model: "terra" });
    for (const text of [`model_provider = "custom"\n${tools}`, "[broken", "[profiles.work]"]) {
      writeFileSync(config, text);
      expect(await review()).toBeNull();
    }
    expect(command).toHaveBeenCalledTimes(3);
    writeFileSync(config, tools);
    // The fixture catalog has no Terra model. Reaching discovery proves routing allowed the request.
    await review();
    expect(catalog).toHaveBeenCalledTimes(4);
    writeFileSync(settings, "{}");
    const input = JSON.stringify({
      request: "Check mobile checkout.",
      questions: ["Run checkout."],
    });
    const costs: (number | undefined)[] = [];
    const onUsage = (cost: number | undefined) => costs.push(cost);
    const prepare = () =>
      supervise("claude", input, "claude", cwd, signal, { phase: "prepare", onUsage });
    const oversized = { criteria: ["x".repeat(181)] };
    reviews.push(oversized, { criteria: ["Check mobile checkout"] }, oversized, oversized);
    expect(await prepare()).toMatchObject({
      criteria: ["Check mobile checkout"],
      attempts: 2,
      costUsd: 0.002,
    });
    expect(await prepare()).toBeNull();
    expect(costs.splice(0)).toEqual([0.001, 0.001, 0.001, 0.001]);
    const question = "Verify mobile checkout at phone width and report the first mismatch.";
    for (const draft of [
      "Act now. Run checkout.",
      "Supervisor · Verify checkout.",
      "Goal review · Verify checkout.",
      "Run checkout.",
      "/compact checkout",
      "Run npm test.",
    ]) {
      reviews.push(
        { decision: "continue", anchor: "checkout", question: draft },
        { decision: "continue", anchor: "mobile checkout", question },
      );
      expect(await supervise("claude", input, "claude", cwd, signal)).toMatchObject({
        decision: "continue",
        question,
        attempts: 2,
        costUsd: 0.002,
      });
    }
    reviews.push(
      { decision: "continue", anchor: "retired", question: "Run the retired suite." },
      { decision: "continue", anchor: "mobile", question },
    );
    expect(
      await supervise(
        "claude",
        JSON.stringify({ request: "Check mobile", historicalContext: [{ text: "retired" }] }),
        "claude",
        cwd,
        signal,
      ),
    ).toMatchObject({ decision: "continue", attempts: 2, question });
    const offer = "I can run the checkout tests if you like.";
    for (const [replyToFollowUp, withoutProgress, expected] of [
      [false, 0, undefined],
      [true, 0, "one observable step"],
      [true, 1, "diagnose the obstacle"],
    ] as const) {
      reviews.push({ decision: "blocked" });
      await supervise(
        "claude",
        JSON.stringify({
          answer: offer,
          history: [{ answer: offer }],
          replyToFollowUp,
          withoutProgress,
        }),
        "claude",
        cwd,
        signal,
      );
      const args = spawn.mock.calls.at(-1)?.[0] as string[];
      const prompt = args[args.indexOf("--system-prompt") + 1];
      if (expected) expect(prompt).toContain(expected);
      else expect(prompt).not.toContain("one observable step");
    }
    const disclosed = JSON.stringify({
      request: "Verify all flows and leave signoff to me.",
      answer: "Refund not tested.\nHuman signoff outstanding.",
    });
    const dispositions = ["action", "human"];
    reviews.push(
      { decision: "accept", dispositions },
      { decision: "continue", dispositions, anchor: "Refund", question: "Run the refund check." },
    );
    expect(await supervise("claude", disclosed, "claude", cwd, signal)).toMatchObject({
      decision: "continue",
      question: "Run the refund check.",
      attempts: 2,
    });
    reviews.push({
      decision: "continue",
      dispositions: [
        { item: "Refund", disposition: "action" },
        { disposition: "human", reason: "Owner only" },
      ],
      anchor: "Refund",
      question: "Run the refund check.",
    });
    expect(await supervise("claude", disclosed, "claude", cwd, signal)).toMatchObject({
      decision: "continue",
      dispositions,
      question: "Run the refund check.",
    });
    reviews.push({ decision: "blocked", dispositions: ["human"] });
    expect(
      await supervise(
        "claude",
        JSON.stringify({ request: "Wait for signoff.", answer: "Human signoff outstanding." }),
        "claude",
        cwd,
        signal,
      ),
    ).toMatchObject({ decision: "blocked" });
    const partial = { status: "open", evidence: "The mobile suite was filtered out." };
    reviews.push(
      { decision: "accept", assessments: [partial] },
      { decision: "continue", assessments: [partial], anchor: "mobile", question },
    );
    expect(
      await supervise(
        "claude",
        JSON.stringify({
          request: "Run mobile checkout",
          checklist: [{ requirement: "Run mobile checkout" }],
        }),
        "claude",
        cwd,
        signal,
      ),
    ).toMatchObject({ decision: "continue", attempts: 2, question });
    reviews.push(
      { decision: "accept" },
      { decision: "continue", dispositions: ["action"], anchor: "mobile", question },
    );
    expect(
      await supervise(
        "claude",
        JSON.stringify({
          request: "Run the mobile checkout tests",
          answer: "I can do that if you like.",
        }),
        "claude",
        cwd,
        signal,
      ),
    ).toMatchObject({ decision: "continue", attempts: 2, question });
    const mixed = JSON.stringify({
      request: "Run mobile checkout locally and wait for a target before deployment",
      checklist: [
        { requirement: "Run mobile checkout" },
        { requirement: "Deploy to a selected target" },
      ],
    });
    const disputed = {
      decision: "continue",
      anchor: "mobile",
      question,
      assessments: [partial, { status: "blocked", evidence: "No target selected" }],
    };
    reviews.push(
      disputed,
      { ...disputed, independentItem: 2 },
      { ...disputed, independentItem: 1 },
    );
    for (let n = 0; n < 2; n++)
      expect(await supervise("claude", mixed, "claude", cwd, signal)).toMatchObject({
        decision: "blocked",
        remaining: "No target selected",
        question: undefined,
      });
    expect(await supervise("claude", mixed, "claude", cwd, signal)).toMatchObject({
      decision: "continue",
      question,
    });
    reviews.push(
      ...Array(2).fill({
        decision: "continue",
        anchor: "invented.ts",
        question: "Edit invented.ts.",
      }),
    );
    expect(await supervise("claude", input, "claude", cwd, signal, { onUsage })).toBeNull();
    expect(costs).toEqual([0.001, 0.001]);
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
