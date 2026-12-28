import { expect, test } from "bun:test";
import { ProviderProfileSchema } from "./providers";

const profile = (agent: string, extra: Record<string, unknown> = {}) =>
  ProviderProfileSchema.safeParse({
    id: `${agent}-profile`,
    name: `${agent} profile`,
    agent,
    enabled: true,
    ...extra,
  });

test("direct-ACP agents accept an executable path; acpx agents configure it on the host", () => {
  for (const agent of ["claude", "codex", "opencode", "cursor", "pi"])
    expect(profile(agent, { executable: "/opt/bin/agent" }).success).toBe(true);
  for (const agent of ["gemini", "copilot", "qwen"]) {
    const parsed = profile(agent, { executable: "/opt/bin/agent" });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("through acpx");
  }
  expect(profile("cursor").success).toBe(true);
});

test("a Cursor profile saved on ACPX still loads so its conversations keep resuming", () => {
  expect(profile("cursor", { options: { runtime: "acpx", args: ["--approve-all"] } }).success).toBe(
    true,
  );
  expect(profile("cursor", { options: { runtime: "cursor", options: {} } }).success).toBe(true);
  expect(profile("cursor", { options: { runtime: "codex", args: [] } }).success).toBe(false);
});

test("a Cursor profile stores the exact parameterized model id the ACP session advertises", () => {
  const model = "grok-4.7[context=256k,reasoning_effort=high,fast=true]";
  const parsed = profile("cursor", { model });
  expect(parsed.success).toBe(true);
  expect(parsed.data?.model).toBe(model);
});
