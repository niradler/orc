import { expect, test } from "bun:test";
import { AssistantSettingsSchema, NATIVE_CHAT_AGENTS } from "../chat";

test("assistant settings default to the legacy automatic agent and empty tuning", () => {
  expect(AssistantSettingsSchema.parse({})).toEqual({
    agent: null,
    providerId: null,
    model: "",
    effort: "",
    agentOptions: {},
    idleSeconds: 300,
    handoffPercent: 40,
    burstPercent: 70,
    handoffTokens: 80000,
    permissionMode: "default",
  });
});

test("assistant agent must be a native chat agent or null", () => {
  for (const agent of NATIVE_CHAT_AGENTS)
    expect(AssistantSettingsSchema.parse({ agent }).agent).toBe(agent);
  expect(AssistantSettingsSchema.parse({ agent: null }).agent).toBeNull();
  for (const agent of ["cursor", "default", "claude-cli", ""])
    expect(AssistantSettingsSchema.safeParse({ agent }).success).toBe(false);
});

test("assistant effort accepts the composer regex and rejects malformed values", () => {
  for (const effort of ["", "low", "medium", "high", "xhigh", "max", "off"])
    expect(AssistantSettingsSchema.parse({ effort }).effort).toBe(effort);
  for (const effort of ["1high", "high effort", "high!", "-high"])
    expect(AssistantSettingsSchema.safeParse({ effort }).success).toBe(false);
});

test("assistant settings carry runtime options and reject unknown keys", () => {
  const agentOptions = { claude: { runtime: "claude-sdk", options: { effort: "high" } } } as const;
  expect(AssistantSettingsSchema.parse({ agentOptions }).agentOptions).toEqual(agentOptions);
  expect(
    AssistantSettingsSchema.safeParse({ agentOptions: { claude: { runtime: "nope" } } }).success,
  ).toBe(false);
  expect(AssistantSettingsSchema.safeParse({ unexpected: true }).success).toBe(false);
});
