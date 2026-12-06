import { z } from "zod";

const Count = z.number().int().nonnegative().safe();
const Usage = z.object({
  input_tokens: Count,
  cache_read_input_tokens: Count.nullish(),
  cache_creation_input_tokens: Count.nullish(),
  cache_creation: z
    .object({
      ephemeral_5m_input_tokens: Count,
      ephemeral_1h_input_tokens: Count,
    })
    .nullish(),
});

/** Request time must be a lower bound, measured before input is sent to Claude Code. */
export function observeClaudePromptCache(usage: unknown, submittedAt: number) {
  const parsed = Usage.safeParse(usage);
  if (!parsed.success) return undefined;
  const {
    input_tokens: input,
    cache_read_input_tokens: read = 0,
    cache_creation_input_tokens: written = 0,
    cache_creation: creation,
  } = parsed.data;
  const readTokens = read ?? 0;
  const writtenTokens = written ?? 0;
  const knownWrites =
    creation &&
    creation.ephemeral_5m_input_tokens + creation.ephemeral_1h_input_tokens === writtenTokens
      ? writtenTokens
      : 0;
  const cacheableTokens = readTokens + knownWrites;
  // Read telemetry has no TTL. For mixed writes the deepest breakpoint has the shorter TTL.
  const ttlMs = knownWrites > 0 && creation?.ephemeral_5m_input_tokens === 0 ? 3_600_000 : 300_000;
  return {
    readTokens,
    writtenTokens,
    inputTokens: input + readTokens + writtenTokens,
    cacheableTokens,
    ...(cacheableTokens > 0 ? { expiresNoEarlierThan: submittedAt + ttlMs } : {}),
  };
}
