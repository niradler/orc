import type { PromptCacheObservation } from "@orcai/agent-runtime";
import { type ChatThread, IDLE_COMPACTION_DEFAULTS } from "@orcai/core/chat";
import type { OrcConfig } from "@orcai/core/config";

export const IDLE_COMPACTION_DISPATCH_MARGIN_MS = 10_000;

export function idleCompactionPolicy(
  config: OrcConfig["idle_compaction"],
  thread: Pick<ChatThread, "id" | "projectId" | "config">,
) {
  const { providers, projects, excluded_sessions, ...base } = config ?? {};
  const effective = {
    ...base,
    ...providers?.[thread.config.providerId ?? ""],
    ...projects?.[thread.projectId ?? ""],
  };
  return {
    mode: excluded_sessions?.includes(thread.id)
      ? "off"
      : (effective.mode ?? IDLE_COMPACTION_DEFAULTS.mode),
    min_cached_tokens: effective.min_cached_tokens ?? IDLE_COMPACTION_DEFAULTS.min_cached_tokens,
    idle_seconds: effective.idle_seconds ?? IDLE_COMPACTION_DEFAULTS.idle_seconds,
    lead_seconds: effective.lead_seconds ?? IDLE_COMPACTION_DEFAULTS.lead_seconds,
  };
}

export function idleCompactionWindow(
  policy: ReturnType<typeof idleCompactionPolicy>,
  cache: PromptCacheObservation | undefined,
  idleSince: number,
) {
  if (policy.mode === "off") return { reason: "disabled" } as const;
  if (cache?.expiresNoEarlierThan === undefined) return { reason: "unknown-cache" } as const;
  if (
    cache.cacheableTokens < policy.min_cached_tokens ||
    cache.cacheableTokens < cache.inputTokens * 0.8
  )
    return { reason: "insufficient-cache" } as const;
  const expiresAt = cache.expiresNoEarlierThan;
  const dispatchAt = Math.max(
    idleSince + policy.idle_seconds * 1000,
    expiresAt - policy.lead_seconds * 1000,
  );
  if (dispatchAt >= expiresAt - IDLE_COMPACTION_DISPATCH_MARGIN_MS)
    return { reason: "no-idle-window" } as const;
  return { dispatchAt, expiresAt };
}
