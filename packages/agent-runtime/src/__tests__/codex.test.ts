import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfig, updateGlobalConfig } from "@orcai/core/config";
import { CodexSession, hasConfiguredOrcMcp, resolveCodexLaunch } from "../codex.js";
import { createBackend } from "../registry.js";
import type { AgentEvent } from "../types.js";

const owned: { cwd: string; session: CodexSession }[] = [];
afterEach(async () => {
  for (const { cwd, session } of owned.splice(0)) {
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const inheritedOrc of [false, true]) {
  test(`should start and resume with ${inheritedOrc ? "an inherited" : "no inherited"} ORC MCP entry`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "orc-codex-protocol-"));
    const script = join(cwd, "cli.ts");
    writeFileSync(
      script,
      `if(process.argv[2]==='mcp'){console.log(JSON.stringify(${JSON.stringify(inheritedOrc ? [{ name: "orc", transport: { type: "stdio", command: "spec" } }] : [])}));process.exit(0);}if(!${inheritedOrc}&&process.argv.includes('mcp_servers.orc.enabled=false')){console.error('invalid transport in mcp_servers.orc');process.exit(1);}const prompt=await Bun.stdin.text(); console.log(JSON.stringify({type:'thread.started',thread_id:'thread-fixture'})); console.log(JSON.stringify({type:'item.started',item:{id:'tool-1',type:'mcp_tool_call',tool:'context',arguments:{project:'fixture'}}})); console.log(JSON.stringify({type:'item.completed',item:{id:'tool-1',type:'mcp_tool_call',result:{content:[{text:'scope verified'}]},status:'completed'}})); console.log(JSON.stringify({type:'item.completed',item:{id:'text-1',type:'agent_message',text:JSON.stringify({prompt,args:process.argv.slice(2)})}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1}}));`,
    );
    const session = new CodexSession({ cwd, autoApprove: true }, { kind: "local" }, async () => [
      process.execPath,
      script,
    ]);
    owned.push({ cwd, session });
    await session.send("First work unit");
    const first: AgentEvent[] = [];
    for await (const event of session.events()) first.push(event);
    expect(first.find((event) => event.type === "result")).toMatchObject({
      data: { runtimeSessionId: "thread-fixture" },
    });
    expect(first.find((event) => event.type === "tool_result")).toMatchObject({
      data: { toolUseId: "tool-1", isError: false },
    });
    await session.send("Feedback with quotes: ' and \" and &");
    const resumed: AgentEvent[] = [];
    for await (const event of session.events()) resumed.push(event);
    const text = resumed.find((event) => event.type === "text");
    if (text?.type !== "text") throw new Error("Missing resumed text");
    const output = JSON.parse(text.data) as { prompt: string; args: string[] };
    expect(output.prompt).toBe("Feedback with quotes: ' and \" and &");
    expect(output.args.slice(0, 3)).toEqual(["exec", "resume", "thread-fixture"]);
    expect(output.args).toContain("--json");
    expect(output.args.join(" ")).not.toContain("bypass");
    expect(output.args.includes("mcp_servers.orc.enabled=false")).toBe(inheritedOrc);
    expect(output.args).not.toContainEqual(expect.stringMatching(/^mcp_servers\.orc\.url=/));
    expect(output.args).toContainEqual(
      expect.stringMatching(
        /^mcp_servers\.orc_runtime_[a-z0-9]+\.default_tools_approval_mode="approve"$/,
      ),
    );
    expect(output.args.join(" ")).not.toContain(".approval_mode=");
    await session.close();
  });
}

test("should surface a failed exit even when stdout closes first", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-exit-"));
  const script = join(cwd, "failure.ts");
  writeFileSync(
    script,
    "if(process.argv[2]==='mcp'){console.log('[]');process.exit(0);}await Bun.stdin.text(); console.error('Authentication failed'); process.exit(7);",
  );
  const session = new CodexSession({ cwd }, { kind: "local" }, async () => [
    process.execPath,
    script,
  ]);
  owned.push({ cwd, session });
  await session.send("probe");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) events.push(event);
  expect(events).toContainEqual({ type: "error", data: "Authentication failed" });
  expect(session.alive()).toBe(false);
});

test("should refuse an unresolvable Windows shell shim", () => {
  expect(() => resolveCodexLaunch("Z:/missing/codex.cmd", () => null)).toThrow("shell shim");
});

for (const listing of ["invalid-json", "failed-command"]) {
  test(`should refuse ${listing} without exposing private MCP configuration`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "orc-codex-mcp-list-"));
    const script = join(cwd, "cli.ts");
    writeFileSync(
      script,
      listing === "invalid-json"
        ? "console.log('private configuration value');"
        : "console.error('private configuration value');process.exit(1);",
    );
    const session = new CodexSession({ cwd }, { kind: "local" }, async () => [
      process.execPath,
      script,
    ]);
    owned.push({ cwd, session });
    await expect(session.send("Question")).rejects.toThrow(
      listing === "invalid-json"
        ? "Codex returned an invalid MCP configuration listing."
        : "Codex MCP configuration could not be read.",
    );
    await session.close();
  });
}

test("should honor native MCP configuration, deliver operator instructions once and resume without them", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-chat-options-"));
  const script = join(cwd, "cli.ts");
  writeFileSync(
    script,
    `const prompt=await Bun.stdin.text(); console.log(JSON.stringify({type:'thread.started',thread_id:'options-fixture'})); console.log(JSON.stringify({type:'item.completed',item:{id:'reason-1',type:'reasoning',text:'Provider reasoning summary'}})); console.log(JSON.stringify({type:'item.completed',item:{id:'answer-1',type:'agent_message',text:JSON.stringify({prompt,args:process.argv.slice(2)})}})); console.log(JSON.stringify({type:'turn.completed'}));`,
  );
  const session = new CodexSession(
    {
      cwd,
      model: "fixture-model",
      autoApprove: false,
      orcMcp: false,
      systemPromptAppend: "Operator instructions",
    },
    { kind: "local" },
    async () => [process.execPath, script],
  );
  owned.push({ cwd, session });
  await session.send("Question");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) events.push(event);
  expect(events).toContainEqual({ type: "thinking", data: "Provider reasoning summary" });
  const text = events.find((event) => event.type === "text");
  if (text?.type !== "text") throw new Error("No text");
  const output = JSON.parse(text.data) as { args: string[]; prompt: string };
  expect(output.args).toContain("fixture-model");
  expect(output.args).toContain('sandbox_mode="read-only"');
  expect(output.args.join(" ")).not.toContain("mcp_servers");
  expect(output.prompt).toBe("Operator instructions\n\nQuestion");
  await session.send("Follow-up");
  const next: AgentEvent[] = [];
  for await (const event of session.events()) next.push(event);
  const followUp = next.find((event) => event.type === "text");
  if (followUp?.type !== "text") throw new Error("No follow-up text");
  const resumed = JSON.parse(followUp.data) as { args: string[]; prompt: string };
  expect(resumed.args).toContain("resume");
  expect(resumed.args).toContain("options-fixture");
  expect(resumed.prompt).toBe("Follow-up");
  await session.close();
});

test("should deliver offered instructions once on a resumed codex thread", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-resume-preamble-"));
  const script = join(cwd, "cli.ts");
  writeFileSync(
    script,
    `const prompt=await Bun.stdin.text(); console.log(JSON.stringify({type:'thread.started',thread_id:'resume-fixture'})); console.log(JSON.stringify({type:'item.completed',item:{id:'answer-1',type:'agent_message',text:JSON.stringify({prompt,args:process.argv.slice(2)})}})); console.log(JSON.stringify({type:'turn.completed'}));`,
  );
  const session = new CodexSession(
    {
      cwd,
      orcMcp: false,
      runtimeSessionId: "resume-fixture",
      systemPromptAppend: "Operator instructions",
    },
    { kind: "local" },
    async () => [process.execPath, script],
  );
  owned.push({ cwd, session });
  await session.send("Question");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) events.push(event);
  const text = events.find((event) => event.type === "text");
  if (text?.type !== "text") throw new Error("No text");
  const output = JSON.parse(text.data) as { args: string[]; prompt: string };
  expect(output.args).toContain("resume");
  expect(output.prompt).toBe("Operator instructions\n\nQuestion");
  await session.close();
});

test("should skip offered instructions once delivery is confirmed on a codex thread", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-delivered-"));
  const script = join(cwd, "cli.ts");
  writeFileSync(
    script,
    `const prompt=await Bun.stdin.text(); console.log(JSON.stringify({type:'thread.started',thread_id:'resume-fixture'})); console.log(JSON.stringify({type:'item.completed',item:{id:'answer-1',type:'agent_message',text:JSON.stringify({prompt,args:process.argv.slice(2)})}})); console.log(JSON.stringify({type:'turn.completed'}));`,
  );
  const session = new CodexSession(
    {
      cwd,
      orcMcp: false,
      runtimeSessionId: "resume-fixture",
      systemPromptAppend: "Operator instructions",
      systemPromptDelivered: true,
    },
    { kind: "local" },
    async () => [process.execPath, script],
  );
  owned.push({ cwd, session });
  await session.send("Question");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) events.push(event);
  const text = events.find((event) => event.type === "text");
  if (text?.type !== "text") throw new Error("No text");
  const output = JSON.parse(text.data) as { args: string[]; prompt: string };
  expect(output.args).toContain("resume");
  expect(output.prompt).toBe("Question");
  await session.close();
});

test("MCP discovery uses the selected Codex home and launch options", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-config-"));
  const script = join(cwd, "probe.ts");
  const home = join(cwd, "provider-home");
  writeFileSync(
    script,
    `const matches = process.env.CODEX_HOME === ${JSON.stringify(home)} && process.argv.includes('features.shell_tool=true'); console.log(JSON.stringify(matches ? [{name:'orc'}] : []));`,
  );
  try {
    expect(
      await hasConfiguredOrcMcp({ kind: "local" }, [process.execPath, script], cwd, {
        env: { CODEX_HOME: home },
        chatAgentOptions: { runtime: "codex", args: ["-c", "features.shell_tool=true"] },
      }),
    ).toBe(true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Codex diagnostics report the configured executable and its actual version", async () => {
  const previousHome = process.env.ORC_HOME;
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-version-"));
  const executable = join(cwd, "codex.cmd");
  const bin = join(cwd, "node_modules", "@openai", "codex", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(executable, "@echo off", { mode: 0o755 });
  writeFileSync(
    join(bin, "codex.js"),
    "if(process.argv[2] !== '--version') process.exit(1); console.log('codex-cli 9.9.9');",
  );
  try {
    process.env.ORC_HOME = join(cwd, "orc-state");
    resetConfig();
    updateGlobalConfig((raw) => {
      raw.providers = {
        default_id: "fixture-version",
        instances: [
          {
            id: "fixture-version",
            name: "Fixture Codex",
            agent: "codex",
            enabled: true,
            executable,
            home: "",
            model: "",
            environment: [],
          },
        ],
      };
    });
    const backend = createBackend("codex-cli");
    expect(await backend.describe?.()).toMatchObject({
      target: executable,
      source: "config",
      version: "9.9.9",
    });
  } finally {
    if (previousHome === undefined) delete process.env.ORC_HOME;
    else process.env.ORC_HOME = previousHome;
    resetConfig();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
