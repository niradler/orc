import { expect, test } from "bun:test";
import { observeClaudePromptCache } from "../claude-prompt-cache.js";

const start = 12_000;

test("only the deepest known write earns its cache lifetime", () => {
  const usage = {
    input_tokens: 3,
    cache_read_input_tokens: 200_000,
    cache_creation_input_tokens: 1000,
  };
  expect(
    observeClaudePromptCache(
      {
        ...usage,
        cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 999 },
      },
      start,
    ),
  ).toEqual({
    inputTokens: 201_003,
    readTokens: 200_000,
    writtenTokens: 1000,
    cacheableTokens: 201_000,
    expiresNoEarlierThan: start + 300_000,
  });
  expect(
    observeClaudePromptCache(
      {
        ...usage,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
      },
      start,
    )?.expiresNoEarlierThan,
  ).toBe(start + 3_600_000);
  expect(observeClaudePromptCache(usage, start)?.cacheableTokens).toBe(200_000);
});

test("read-only telemetry can refresh a conservative bound; a cold request has no deadline", () => {
  expect(
    observeClaudePromptCache({ input_tokens: 7, cache_read_input_tokens: 200_000 }, start)
      ?.expiresNoEarlierThan,
  ).toBe(start + 300_000);
  expect(
    observeClaudePromptCache({ input_tokens: 200_000 }, start)?.expiresNoEarlierThan,
  ).toBeUndefined();
  expect(
    observeClaudePromptCache({ input_tokens: 7, cache_read_input_tokens: -1 }, start),
  ).toBeUndefined();
});
