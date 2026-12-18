import type {
  ChatContextBreakdownCategoryId,
  ChatTurnStat,
  ChatTurnUsage,
} from "@orcai/core/chat-analytics";

/** One color and label per token bucket, shared by the map, timeline strip and legends. */
export const TOKEN_KINDS = [
  { key: "cacheRead", label: "Cache read", color: "var(--color-series-1)" },
  { key: "input", label: "Input", color: "var(--color-series-3)" },
  { key: "cacheWrite", label: "Cache write", color: "var(--color-series-4)" },
  { key: "output", label: "Output", color: "var(--color-series-2)" },
  { key: "reasoning", label: "Reasoning", color: "var(--color-series-5)" },
] as const;

export type TokenKind = (typeof TOKEN_KINDS)[number];
export type TokenKindKey = TokenKind["key"];

export const CONTEXT_CATEGORY_COLORS: Record<ChatContextBreakdownCategoryId, string> = {
  baseline: "var(--color-series-6)",
  files: "var(--color-series-1)",
  shell: "var(--color-series-3)",
  skills: "var(--color-series-5)",
  agents: "var(--color-series-4)",
  mcp: "var(--color-series-2)",
  web: "var(--color-progress)",
  tools: "var(--color-warning)",
  messages: "var(--color-primary)",
  reasoning: "var(--color-secondary)",
};

export const OUTCOME_KEYS = [
  "completed",
  "stopped",
  "interrupted",
  "failed",
  "running",
] as const satisfies ReadonlyArray<ChatTurnStat["outcome"]>;

export const OUTCOME_COLORS: Record<ChatTurnStat["outcome"], string> = {
  completed: "var(--color-series-1)",
  stopped: "var(--color-series-4)",
  interrupted: "var(--color-warning)",
  failed: "var(--color-error)",
  running: "var(--color-series-3)",
};

export type TokenBreakdownItem = TokenKind & { value: number; share: number };

export function tokenBreakdown(usage: ChatTurnUsage | null | undefined): TokenBreakdownItem[] {
  if (!usage) return [];
  const total = Math.max(1, usage.total);
  return TOKEN_KINDS.map((kind) => {
    const value = Math.max(0, usage[kind.key]);
    return { ...kind, value, share: value / total };
  })
    .filter((item) => item.value > 0)
    .sort((left, right) => right.value - left.value);
}

export function turnCacheHitRate(turn: ChatTurnStat): number | null {
  const usage = turn.usage;
  if (!usage) return null;
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  return input > 0 ? usage.cacheRead / input : null;
}

export const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function formatUsd(value: number | null): string {
  if (value === null) return "-";
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatShare(ratio: number): string {
  const value = Math.max(0, ratio) * 100;
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${percent.format(value)}%`;
}

export function formatTurnClock(startedAt: number): string {
  return new Date(startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatCompactDateTime(value: number | string): string {
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
