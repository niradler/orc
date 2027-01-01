import { expect, test } from "bun:test";
import { evaluateRules, type RuleEvent, RulePolicySchema } from "../rules.js";

type Input = Record<string, unknown>;

function decide(conditions: unknown[], tool: string, input: Input, from: Partial<RuleEvent> = {}) {
  const backend = from.backend ?? "claude";
  const phase = from.phase ?? "pre_tool";
  const policy = RulePolicySchema.parse({
    workspace: process.cwd(),
    project_id: null,
    rules: [
      {
        id: "saved-rule",
        kind: "event",
        enabled: true,
        reason: "Keep this off",
        scope: { agents: [backend], events: [phase] },
        filter: { match: "all", conditions },
        target: { type: "block" },
      },
    ],
  });
  const event: RuleEvent = {
    id: "one",
    session_id: "session",
    backend,
    cwd: process.cwd(),
    phase,
    tool,
    input,
    failed: false,
  };
  return evaluateRules(policy, event);
}
const tool = (value: string, operator = "equals") => ({
  predicate: { field: "tool", operator, value },
});
const history = [tool("mcp__orc__memory_history")];

test("a saved block on a retired tool refuses the merged use and names the rule", () => {
  const result = decide(history, "mcp__orc__memory_read", { id: "m", history: true });
  expect(result.decision).toBe("deny");
  expect(result.reasons[0]).toMatchObject({
    rule_id: "saved-rule",
    reason:
      "Keep this off (rule saved-rule covers memory_history, which is now part of memory_read)",
  });
  for (const input of [{ id: "m" }, { id: "m", history: false }])
    expect(decide(history, "mcp__orc__memory_read", input).decision).toBe("abstain");
});

test("tool_invoke and scripts cannot carry a blocked use past the rule", () => {
  const rule = (name: string) => [
    tool("mcp__orc__tool_invoke"),
    { predicate: { field: "input.name", operator: "equals", value: name } },
  ];
  const invoke = (name: string, args: Input) => ({ name, arguments: args });
  expect(
    decide(
      rule("memory_history"),
      "mcp__orc__tool_invoke",
      invoke("memory_read", { history: true }),
    ).decision,
  ).toBe("deny");
  expect(
    decide(rule("memory_history"), "mcp__orc__tool_invoke", invoke("memory_read", { id: "m" }))
      .decision,
  ).toBe("abstain");
  expect(
    decide(rule("memory_history"), "mcp__orc__tool_invoke", {
      ...invoke("memory_read", { history: true }),
      connection: "elsewhere",
    }).decision,
  ).toBe("abstain");
  const script = [
    tool("mcp__orc__tool_execute"),
    { predicate: { field: "input.code", operator: "contains", value: "memory_history" } },
  ];
  expect(
    decide(script, "mcp__orc__tool_execute", {
      code: 'return tools.call("memory_read", {id: "m", history: true})',
    }).decision,
  ).toBe("deny");
});

test("argument conditions read the retired argument names", () => {
  const conditions = [
    tool("mcp__orc__agent_package_delete"),
    { predicate: { field: "input.name", operator: "equals", value: "keep" } },
  ];
  const remove = (name: string) =>
    decide(conditions, "mcp__orc__agent_delete", { package: name }).decision;
  expect(remove("keep")).toBe("deny");
  expect(remove("other")).toBe("abstain");
});

test("an exception for a surviving tool does not widen to the uses merged into it", () => {
  const except = (name: string) => [{ ...tool(`mcp__orc__${name}`), negate: true }];
  const read = (input: Input) => decide(except("memory_read"), "mcp__orc__memory_read", input);
  expect(read({ id: "m" }).decision).toBe("abstain");
  expect(read({ id: "m", history: true }).decision).toBe("deny");
  expect(decide(except("job_save"), "mcp__orc__job_save", { name: "j" }).decision).toBe("abstain");
  expect(decide(except("job_create"), "mcp__orc__job_save", { name: "j" }).decision).toBe("deny");
});

test("a decoy _meta.tool_params cannot hide the real arguments", () => {
  const decoy = { _meta: { tool_params: {} } };
  const named = (name: string) => [
    tool("mcp__orc__tool_invoke"),
    { predicate: { field: "input.name", operator: "equals", value: name } },
  ];
  const code = [
    { predicate: { field: "input.code", operator: "contains", value: "memory_history" } },
  ];
  for (const backend of ["claude", "codex"]) {
    const from = { backend };
    expect(
      decide(history, "mcp__orc__memory_read", { id: "m", history: true, ...decoy }, from).decision,
    ).toBe("deny");
    const invoke = { name: "memory_read", arguments: { history: true }, connection: "", ...decoy };
    expect(decide(named("memory_history"), "mcp__orc__tool_invoke", invoke, from).decision).toBe(
      "deny",
    );
    const script = { code: 'tools.call("memory_read", {history: true})', ...decoy };
    expect(decide(code, "mcp__orc__tool_execute", script, from).decision).toBe("deny");
  }
});

test("a Codex approval is judged by the arguments Codex wrapped", () => {
  const from = { backend: "codex", phase: "runtime:permission_request" };
  const ask = (params: Input) =>
    decide(
      [tool("mcp__orc__agent_create")],
      "mcp__orc__agent_update",
      { message: "Allow?", _meta: { tool_params: params } },
      from,
    ).decision;
  expect(ask({ id: "a" })).toBe("deny");
  expect(ask({ id: "a", expected_raw: "old" })).toBe("abstain");
});
