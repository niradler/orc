import { expect, test } from "bun:test";
import { AssistantSettingsSchema } from "../chat";

test("assistant settings default to the legacy automatic agent and empty tuning", () => {
  expect(AssistantSettingsSchema.parse({})).toEqual({
    providerId: null,
    nativeTools: ["Bash", "Read", "Glob", "Grep"],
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

test("the provider alone determines the Assistant runtime", () => {
  expect(AssistantSettingsSchema.safeParse({ providerId: "work", agent: "codex" }).success).toBe(
    false,
  );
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
