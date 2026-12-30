import { expect, test } from "bun:test";
import { resolveModelPrice, resultUsageTokens } from "./usage.js";

test("run budgets count a provider total once, even alongside its component counts", () => {
  expect(resultUsageTokens({ total: { totalTokens: 17, inputTokens: 12, outputTokens: 5 } })).toBe(
    17,
  );
  expect(resultUsageTokens({ total: { inputTokens: 12, outputTokens: 5 } })).toBe(17);
  expect(resultUsageTokens({ input_tokens: 12, input: 12, output_tokens: 5 })).toBe(17);
  expect(resultUsageTokens({ total_tokens: 20, input_tokens: 12, output_tokens: 5 })).toBe(20);
  expect(resultUsageTokens({ input_tokens: -2, output_tokens: Number.NaN })).toBe(0);
});

const price = { inputPerMillion: 1, outputPerMillion: 2 };
const pricing = { model: price };
const priceLookup = { includeDefaults: false };

test("should preserve supported model price suffixes and exact matches", () => {
  for (const suffix of [
    "",
    "-20261209",
    "-2026-12-09",
    "-latest",
    "-preview",
    "[context]",
    "[context with spaces]",
    "-preview[context]@provider:version",
    "@provider-preview[context]",
    "@@@[ ]",
    "@provider[context with spaces]",
    "@provider[context\u00a0with\u2028spaces]",
    ":version@provider",
  ]) {
    expect(resolveModelPrice(`provider/model${suffix}`, pricing, priceLookup)).toEqual(price);
  }
});

test("should reject unsupported or incomplete model price suffixes", () => {
  for (const suffix of [
    "-unknown",
    "-2026",
    "[]",
    "[context",
    "@",
    ":",
    "@a b",
    ":a b",
    "@a\u00a0b",
    ":a\u2028b",
  ]) {
    expect(resolveModelPrice(`model${suffix}`, pricing, priceLookup)).toBeNull();
  }
});

test("should reject ambiguous model suffixes without blocking analytics", () => {
  for (const marker of ["@", ":", "@:"]) {
    const model = `model${marker.repeat(128)} invalid`;
    const started = performance.now();
    expect(resolveModelPrice(model, pricing, priceLookup)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  }
});

test("should keep exact overrides and the longest matching price", () => {
  const specific = { inputPerMillion: 3, outputPerMillion: 4 };
  const overrides = { model: price, "provider/model-preview": specific };
  expect(resolveModelPrice("provider/model-preview", overrides, priceLookup)).toEqual(specific);
  expect(resolveModelPrice("model-preview-20261209", overrides, priceLookup)).toEqual(specific);
  expect(resolveModelPrice("unknown", overrides, priceLookup)).toBeNull();
});

test("Claude 5 rates cover aliases, dated models, fast requests and Haiku tiers", () => {
  for (const [id, input, output, write, read] of [
    ["opus-5-5", 4, 20, 5, 0.2],
    ["opus-5-6", 4, 20, 5, 0.2],
    ["sonnet-5-5", 2, 10, 2.5, 0.1],
    ["sonnet-5-6", 2, 10, 2.5, 0.1],
    ["haiku-5-5", 0.1, 0.5, 0.125, 0.01],
    ["fable-5-2", 8, 40, 10, 0.2],
  ] as const) {
    for (const suffix of ["", "[1m]", "-20261209", "-2026-12-09[1m]"])
      expect(resolveModelPrice(`anthropic/claude-${id}${suffix}`)).toEqual({
        inputPerMillion: input,
        outputPerMillion: output,
        cacheWritePerMillion: write,
        cacheReadPerMillion: read,
      });
  }
  expect(resolveModelPrice("claude-opus-5-6", null, { tier: "fast" })?.inputPerMillion).toBe(8);
  expect(resolveModelPrice("claude-haiku-5-5", null, { tier: "long" })?.inputPerMillion).toBe(0.5);
  expect(
    resolveModelPrice("claude-opus-5-6", { "claude-opus-5-6": price }, { tier: "fast" }),
  ).toEqual(price);
  expect(resolveModelPrice("claude-opus-5-9")).toBeNull();
});
