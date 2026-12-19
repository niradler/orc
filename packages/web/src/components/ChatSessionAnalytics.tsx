import {
  type ChatAnalytics,
  type ChatContextBreakdown,
  type ChatContextBreakdownCategory,
  type ChatModelUsageStat,
  type ChatSkillStat,
  type ChatToolStat,
  type ChatTurnStat,
  EMPTY_CHAT_USAGE_SUMMARY,
} from "@orcai/core/chat-analytics";
import type { SessionCacheUsage } from "@orcai/core/usage";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, Download } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { ApiError, api, PROXY_SIGN_IN } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/chat-activity";
import {
  CONTEXT_CATEGORY_COLORS,
  formatCompactDateTime,
  formatShare,
  formatTurnClock,
  formatUsd,
  OUTCOME_COLORS,
  OUTCOME_KEYS,
  percent,
} from "@/lib/chat-analytics";
import { CLIPBOARD_ERROR, copyText } from "@/lib/clipboard";
import { formatTokenCount } from "@/lib/live-sessions";
import { cn } from "@/lib/utils";

const ContextChart = lazy(() =>
  import("@/components/ChatAnalyticsCharts").then((module) => ({
    default: module.ChatContextChart,
  })),
);
const TokenMap = lazy(() =>
  import("@/components/ChatAnalyticsCharts").then((module) => ({
    default: module.ChatTokenMap,
  })),
);
const TurnStrip = lazy(() =>
  import("@/components/ChatAnalyticsCharts").then((module) => ({
    default: module.ChatTurnStrip,
  })),
);
const ContextMap = lazy(() =>
  import("@/components/ChatAnalyticsCharts").then((module) => ({
    default: module.ChatContextMap,
  })),
);

const count = new Intl.NumberFormat();

function normalizeModelToken(model: string): string {
  const lower = model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]+\]$/, "");
  const slash = lower.lastIndexOf("/");
  return slash >= 0 ? lower.slice(slash + 1) : lower;
}

export function matchesFocusedModel(rowModel: string | null, focusModel: string | null): boolean {
  if (!rowModel || !focusModel) return false;
  const rowRaw = rowModel.trim().toLowerCase();
  const focusRaw = focusModel.trim().toLowerCase();
  if (rowRaw === focusRaw) return true;
  const rowNorm = normalizeModelToken(rowRaw);
  const focusNorm = normalizeModelToken(focusRaw);
  if (!rowNorm || !focusNorm) return false;
  if (rowNorm === focusNorm) return true;
  const segments = rowNorm.split(/[-:]/);
  return segments.includes(focusNorm);
}

function UnpricedHelp({ testId }: { testId: string }) {
  return (
    <span className="-my-2 inline-flex items-center">
      <HelpPopover label="Unpriced model" testId={testId}>
        No price configured for this model. Add one in Settings -&gt; Usage.
      </HelpPopover>
    </span>
  );
}

function downloadAnalytics(id: string, data: ChatAnalytics) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `session-analytics-${id.replace(/[^A-Za-z0-9._-]+/g, "-")}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ChatSessionAnalytics({
  threadId,
  sessionId,
  streaming,
  hideOnError = false,
  focusModel = null,
}: {
  threadId?: string | null;
  sessionId?: string | null;
  streaming: boolean;
  hideOnError?: boolean;
  focusModel?: string | null;
}) {
  const id = threadId ?? sessionId ?? null;
  const modelSplitRef = useRef<HTMLElement>(null);
  const [raw, setRaw] = useState(false);
  const { data, error, isError, isFetching, refetch } = useQuery({
    queryKey: ["chat-analytics", threadId ? "thread" : "session", id],
    queryFn: () => (threadId ? api.chat.analytics(threadId) : api.sessions.analytics(id as string)),
    enabled: !!id,
    staleTime: 15_000,
    retry: 1,
  });

  useEffect(() => {
    if (!focusModel || !data) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    modelSplitRef.current?.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [focusModel, data]);

  if (!id)
    return (
      <p className="text-sm text-muted-foreground">
        Analytics appear after you send the first message.
      </p>
    );
  if (isError) {
    if (hideOnError) return null;
    const signInExpired = error instanceof ApiError && error.code === PROXY_SIGN_IN;
    return (
      <div className="space-y-2 text-sm">
        <p className="text-muted-foreground" data-testid="chat-analytics-error">
          {signInExpired ? error.message : "Session analytics could not be loaded."}
        </p>
        <button
          type="button"
          data-testid="chat-analytics-retry"
          className="min-h-11 text-xs text-muted-foreground underline"
          onClick={() => (signInExpired ? window.location.reload() : void refetch())}
        >
          {signInExpired ? "Reload page" : "Retry analytics"}
        </button>
      </div>
    );
  }
  if (!data) return <AnalyticsSkeleton />;

  const usage = data.usage ?? EMPTY_CHAT_USAGE_SUMMARY;
  const latest = data.context?.usage.latest ?? null;
  const timeline = data.context?.usage.timeline ?? [];
  const compactionList = data.context?.usage.compactions ?? [];
  const compactions = compactionList.length;
  const peak = timeline.reduce((highest, point) => Math.max(highest, point.context_tokens), 0);
  const estimated = usage.usageSource === "estimated";
  const breakdown = data.contextBreakdown ?? null;
  const skillTokens = new Map(
    (breakdown?.categories.find((category) => category.id === "skills")?.items ?? []).map(
      (item) => [item.label, item.tokens] as const,
    ),
  );
  const hasTurnUsage = data.turnTimeline.some((turn) => turn.usage !== null);
  const hasTurnDuration = data.turnTimeline.some((turn) => turn.durationMs !== null);

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2 pr-9">
        <div className="flex items-center gap-1">
          <h3 className="text-sm font-medium">Session analytics</h3>
          <HelpPopover label="Session analytics" testId="chat-analytics-help">
            Counts come from this chat's stored transcript for every coding agent. Context, cache
            and compaction figures come from the agent's own session when it records them.{" "}
            {streaming
              ? "Context figures refresh while the agent works; message and tool counts update when the turn is saved."
              : "Open Analytics again after a turn to refresh."}
          </HelpPopover>
        </div>
        <div className="flex items-center gap-1">
          {isFetching && streaming && (
            <span className="text-xs text-muted-foreground" role="status">
              Refreshing…
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant={raw ? "secondary" : "ghost"}
            aria-pressed={raw}
            data-testid="chat-analytics-raw-toggle"
            className="min-h-11 px-2.5 text-xs sm:min-h-8 pointer-coarse:min-h-11"
            onClick={() => setRaw((value) => !value)}
          >
            Raw
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Download analytics JSON"
            data-testid="chat-analytics-download"
            className="size-11 sm:size-8 pointer-coarse:size-11"
            onClick={() => downloadAnalytics(id, data)}
          >
            <Download aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>

      {raw ? (
        <RawAnalytics data={data} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4">
            <AnalyticsStat
              testId="chat-analytics-total-tokens"
              label={estimated ? "Total tokens (est.)" : "Total tokens"}
              value={usage.totals ? formatTokenCount(usage.totals.total, estimated) : "—"}
            />
            <AnalyticsStat
              testId="chat-analytics-cache-hit-rate"
              label="Cache hit rate"
              value={
                usage.cacheHitRate !== null ? `${percent.format(usage.cacheHitRate * 100)}%` : "—"
              }
            />
            <AnalyticsStat
              testId="chat-analytics-cache-savings"
              label="Cache savings"
              value={usage.cacheSavingsUsd !== null ? formatUsd(usage.cacheSavingsUsd) : "—"}
            />
            <AnalyticsStat
              testId="chat-analytics-total-cost"
              label={estimated ? "Estimated cost" : "Total cost"}
              value={
                usage.totalCostUsd !== null
                  ? `${formatUsd(usage.totalCostUsd)}${usage.costComplete ? "" : "+"}`
                  : usage.totals !== null
                    ? "-"
                    : "—"
              }
              help={
                usage.totals !== null && usage.totalCostUsd === null ? (
                  <UnpricedHelp testId="chat-analytics-cost-unpriced-help" />
                ) : usage.totalCostUsd !== null && !usage.costComplete ? (
                  <span className="-my-2 inline-flex items-center">
                    <HelpPopover label="Partial cost" testId="chat-analytics-cost-partial-help">
                      Partial cost. One or more models have no configured price. Add one in Settings
                      -&gt; Usage.
                    </HelpPopover>
                  </span>
                ) : undefined
              }
            />
          </div>

          {estimated && (
            <p
              data-testid="chat-analytics-estimated-note"
              className="text-xs text-muted-foreground"
            >
              Token figures are estimated by the provider.
              {usage.totalCostUsd === null
                ? " Configure a model price in Settings -> Usage to estimate cost."
                : ""}
            </p>
          )}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-3 text-xs tabular-nums sm:grid-cols-4">
            <Fact
              testId="chat-analytics-messages"
              label="Messages"
              value={count.format(data.messages)}
            />
            <Fact testId="chat-analytics-turns" label="Turns" value={count.format(data.turns)} />
            <Fact
              testId="chat-analytics-tool-calls"
              label="Tool calls"
              value={count.format(data.toolCalls)}
            />
            <Fact
              testId="chat-analytics-tool-failures"
              label="Tool failures"
              value={count.format(data.toolFailures)}
              tone={data.toolFailures > 0 ? "error" : undefined}
            />
          </dl>

          {breakdown && breakdown.categories.length > 0 && (
            <ContextBreakdownSection breakdown={breakdown} />
          )}

          <section
            aria-labelledby="chat-analytics-tokens-heading"
            className="space-y-2 border-t border-border pt-4"
          >
            <div className="flex items-center gap-1">
              <h3 id="chat-analytics-tokens-heading" className="text-sm font-medium">
                Tokens
              </h3>
              <HelpPopover label="Token map" testId="chat-analytics-tokens-help">
                Every request re-sends the conversation, so reused context counts once per request.
                Tile size is each token bucket's share of the session total.
              </HelpPopover>
            </div>
            {usage.totals ? (
              <Suspense
                fallback={<div className="h-36 animate-pulse rounded-md bg-surface-high" />}
              >
                <TokenMap usage={usage.totals} estimated={estimated} />
              </Suspense>
            ) : (
              <p className="text-xs text-muted-foreground">
                Token usage appears after the agent records a request.
              </p>
            )}
          </section>

          <section
            aria-labelledby="chat-analytics-turns-heading"
            className="space-y-2 border-t border-border pt-4"
          >
            <div className="flex items-center gap-1">
              <h3 id="chat-analytics-turns-heading" className="text-sm font-medium">
                Turns
              </h3>
              <HelpPopover label="Turn analytics" testId="chat-analytics-turns-help">
                Turn timings and per-turn tokens cover messages sent from this chat. Unmatched turns
                stay unreadable instead of zero. Showing the latest {data.turnTimeline.length}{" "}
                turns.
              </HelpPopover>
            </div>
            {data.turns === 0 ? (
              <p className="text-xs text-muted-foreground">
                Turn timings appear after a message completes in this chat.
              </p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
                  {OUTCOME_KEYS.map((outcome) =>
                    data.outcomes[outcome] > 0 ? (
                      <Outcome key={outcome} outcome={outcome} value={data.outcomes[outcome]} />
                    ) : null,
                  )}
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs sm:grid-cols-4">
                  <Metric
                    label="Average"
                    value={
                      data.durations.averageMs === null
                        ? "—"
                        : formatDuration(data.durations.averageMs)
                    }
                  />
                  <Metric
                    label="Median"
                    value={
                      data.durations.medianMs === null
                        ? "—"
                        : formatDuration(data.durations.medianMs)
                    }
                  />
                  <Metric
                    label="95th percentile"
                    value={
                      data.durations.p95Ms === null ? "—" : formatDuration(data.durations.p95Ms)
                    }
                  />
                  <Metric
                    label="Total time"
                    value={
                      data.durations.totalMs === null ? "—" : formatDuration(data.durations.totalMs)
                    }
                  />
                </dl>
                {(hasTurnUsage || hasTurnDuration) && (
                  <Suspense
                    fallback={<div className="h-32 animate-pulse rounded-md bg-surface-high" />}
                  >
                    <TurnStrip turns={data.turnTimeline} />
                  </Suspense>
                )}
                <details
                  data-testid="chat-turn-details"
                  className="group rounded-md border border-border"
                >
                  <summary className="flex min-h-11 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8 pointer-coarse:min-h-11">
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3.5 shrink-0 transition-transform group-open:rotate-180"
                    />
                    <span>Turn details</span>
                    <span className="ml-auto tabular-nums">
                      {count.format(data.turnTimeline.length)}
                    </span>
                  </summary>
                  <div className="border-t border-border px-2.5 py-2">
                    <TurnTable turns={data.turnTimeline} />
                  </div>
                </details>
                {data.turnTimelineTruncated && (
                  <p className="text-xs text-muted-foreground">
                    Showing the latest {data.turnTimeline.length} of {count.format(data.turns)}{" "}
                    turns; session totals above include all turns.
                  </p>
                )}
              </div>
            )}
          </section>

          {(usage.byModel.length > 0 || focusModel) && (
            <section
              ref={modelSplitRef}
              id="chat-analytics-model-split"
              data-testid="chat-analytics-model-split"
              aria-labelledby="chat-analytics-models-heading"
              className="space-y-2 border-t border-border pt-4"
            >
              <div className="flex items-center gap-1">
                <h3 id="chat-analytics-models-heading" className="text-sm font-medium">
                  Models
                </h3>
                <HelpPopover label="Model split" testId="chat-analytics-models-help">
                  Tokens, cache hit rate, cache savings and cost split by model across the entire
                  session.
                </HelpPopover>
              </div>
              {usage.byModel.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No per-model usage recorded for this session yet.
                </p>
              ) : (
                <ModelSplitList rows={usage.byModel} focusModel={focusModel} />
              )}
              {usage.unattributed && usage.unattributed.total > 0 && (
                <p
                  data-testid="chat-analytics-unattributed"
                  className="text-xs text-muted-foreground"
                >
                  Unattributed: {formatTokenCount(usage.unattributed.total, estimated)} across{" "}
                  {count.format(usage.unattributedRequests)}{" "}
                  {usage.unattributedRequests === 1 ? "request" : "requests"} outside timed chat
                  turns.
                </p>
              )}
            </section>
          )}

          <section
            aria-labelledby="chat-analytics-context-heading"
            className="space-y-2 border-t border-border pt-4"
          >
            <div className="flex items-center gap-1">
              <h3 id="chat-analytics-context-heading" className="text-sm font-medium">
                Context and cache
              </h3>
              <HelpPopover label="Context and cache" testId="chat-analytics-context-help">
                Every request re-sends the conversation, so context totals count reused text once
                per request. Cache reuse is the share read from the provider's cache; compaction
                lowers the next request.
              </HelpPopover>
            </div>
            {!data.context ? (
              <p className="text-xs text-muted-foreground">
                Context analytics start after the agent creates its native session.
              </p>
            ) : !data.context.supported ? (
              <p data-testid="chat-context-unsupported" className="text-xs text-muted-foreground">
                {data.context.reason}
              </p>
            ) : latest ? (
              <div className="space-y-3">
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs sm:grid-cols-4">
                  <Metric
                    testId="chat-analytics-context"
                    label="Context now"
                    value={formatTokenCount(latest.input_tokens, false)}
                  />
                  <Metric
                    label="Peak context"
                    value={
                      peak
                        ? formatTokenCount(peak, false)
                        : formatTokenCount(latest.input_tokens, false)
                    }
                  />
                  <Metric
                    label="Cache reuse"
                    value={
                      data.context.usage.totals && data.context.usage.totals.input_tokens > 0
                        ? `${percent.format(
                            (data.context.usage.totals.cached_input_tokens /
                              data.context.usage.totals.input_tokens) *
                              100,
                          )}%`
                        : "—"
                    }
                  />
                  <Metric
                    label="Requests"
                    value={
                      data.context.usage.requests === null
                        ? "—"
                        : count.format(data.context.usage.requests)
                    }
                  />
                </dl>
                <Suspense
                  fallback={<div className="h-44 animate-pulse rounded-md bg-surface-high" />}
                >
                  <ContextChart context={data.context} />
                </Suspense>
                {data.context.model && (
                  <p className="text-xs text-muted-foreground">
                    Recorded by {data.context.backend} ·{" "}
                    <span className="font-mono">{data.context.model}</span>
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                The agent has not recorded token usage for a request yet. It appears after the next
                response.
              </p>
            )}
          </section>

          {data.context?.supported && (
            <section
              aria-labelledby="chat-analytics-compactions-heading"
              data-testid="chat-analytics-compaction-section"
              className="space-y-2 border-t border-border pt-4"
            >
              <div className="flex items-center gap-1">
                <h3 id="chat-analytics-compactions-heading" className="text-sm font-medium">
                  Compactions
                </h3>
                <span
                  data-testid="chat-analytics-compactions"
                  className="text-xs text-muted-foreground tabular-nums"
                >
                  {count.format(compactions)}
                </span>
                <HelpPopover label="Compaction analytics" testId="chat-analytics-compactions-help">
                  Each compaction replaces the conversation with a summary. Context shows the size
                  of the request before it and of the first request after it, as the agent recorded
                  them.
                </HelpPopover>
              </div>
              {compactions === 0 ? (
                <p className="text-xs text-muted-foreground">
                  This session has not been compacted yet.
                </p>
              ) : (
                <CompactionTable compactions={compactionList} />
              )}
            </section>
          )}

          <div className="grid gap-4 border-t border-border pt-4 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] md:gap-6">
            <section aria-labelledby="chat-analytics-tools-heading" className="min-w-0 space-y-2">
              <div className="flex items-center gap-1">
                <h3
                  id="chat-analytics-tools-heading"
                  data-testid="chat-analytics-tools-heading"
                  className="text-sm font-medium"
                >
                  Tools
                </h3>
                <HelpPopover label="Tool analytics" testId="chat-analytics-tools-help">
                  Calls and failures are counted from the activity ORC recorded for each turn.
                  Imported history may not mark every failure. Context tokens from file, shell,
                  agent, MCP, web and other tools are estimated under Context breakdown.{" "}
                  {data.tools.length > 8 ? "The list shows the eight most used tools." : ""}
                </HelpPopover>
              </div>
              {data.tools.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No tool calls recorded in this chat yet.
                </p>
              ) : (
                <>
                  <ToolList tools={data.tools.slice(0, 8)} totalCalls={data.toolCalls} />
                  {data.toolTotal > 8 && (
                    <p className="text-xs text-muted-foreground">
                      + {count.format(data.toolTotal - 8)} more tools with fewer calls; showing the
                      8 most used.
                    </p>
                  )}
                </>
              )}
            </section>

            <section
              aria-labelledby="chat-analytics-skills-heading"
              className="min-w-0 space-y-2 border-t border-border pt-4 md:border-t-0 md:border-l md:pl-5 md:pt-0"
            >
              <div className="flex items-center gap-1">
                <h3 id="chat-analytics-skills-heading" className="text-sm font-medium">
                  Skills
                </h3>
                <HelpPopover label="Skill analytics" testId="chat-analytics-skills-help">
                  Counted from the tool calls that load a skill: Claude's Skill tool, ORC
                  skill_read, and reads of a skill's SKILL.md file. Tokens estimate the loaded skill
                  text in the current context.
                </HelpPopover>
              </div>
              {data.skills.length === 0 ? (
                <p className="text-xs text-muted-foreground">No skills loaded in this chat yet.</p>
              ) : (
                <SkillTable
                  skills={data.skills}
                  tokens={skillTokens}
                  estimated={breakdown?.estimated ?? false}
                />
              )}
            </section>
          </div>

          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-border pt-3 text-xs sm:grid-cols-3">
            <Metric
              label="Started"
              value={
                data.startedAt ? (
                  <time dateTime={new Date(data.startedAt).toISOString()} className="break-words">
                    {new Date(data.startedAt).toLocaleString()}
                  </time>
                ) : (
                  "—"
                )
              }
            />
            <Metric
              label="Last message"
              value={
                data.lastActivityAt ? (
                  <time
                    dateTime={new Date(data.lastActivityAt).toISOString()}
                    className="break-words"
                  >
                    {new Date(data.lastActivityAt).toLocaleString()}
                  </time>
                ) : (
                  "—"
                )
              }
            />
            {data.attachments > 0 && (
              <Metric label="Attachments" value={count.format(data.attachments)} />
            )}
          </dl>
        </>
      )}
    </div>
  );
}

function RawAnalytics({ data }: { data: ChatAnalytics }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const text = JSON.stringify(data, null, 2);
  return (
    <div data-testid="chat-analytics-raw" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Raw analytics payload for this session.</p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="chat-analytics-copy-raw"
          className="min-h-11 sm:min-h-8 pointer-coarse:min-h-11"
          onClick={async () => {
            const ok = await copyText(text);
            setCopyState(ok ? "copied" : "error");
          }}
        >
          {copyState === "copied" ? (
            <Check aria-hidden="true" className="size-3.5" />
          ) : (
            <Copy aria-hidden="true" className="size-3.5" />
          )}
          {copyState === "copied" ? "Copied" : copyState === "error" ? "Copy failed" : "Copy JSON"}
        </Button>
      </div>
      {copyState === "error" && <p className="text-xs text-error">{CLIPBOARD_ERROR}</p>}
      <pre className="max-h-[55vh] overflow-auto rounded-md border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-on-surface">
        {text}
      </pre>
    </div>
  );
}

function AnalyticsSkeleton() {
  return (
    <div data-testid="chat-analytics-loading" className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
          <div key={index} className="space-y-1">
            <div className="h-5 w-14 animate-pulse rounded bg-surface-highest" />
            <div className="h-3 w-20 animate-pulse rounded bg-surface-high" />
          </div>
        ))}
      </div>
      <div className="h-40 animate-pulse rounded bg-surface-high" />
      <div className="h-32 animate-pulse rounded bg-surface-high" />
    </div>
  );
}

function AnalyticsStat({
  testId,
  label,
  value,
  help,
}: {
  testId: string;
  label: string;
  value: number | string;
  help?: ReactNode;
}) {
  return (
    <div data-testid={testId} className="min-w-0">
      <div className="flex items-center gap-1">
        <p className="truncate text-lg font-medium tabular-nums">
          {typeof value === "number" ? count.format(value) : value}
        </p>
        {help}
      </div>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

function Fact({
  testId,
  label,
  value,
  tone,
}: {
  testId: string;
  label: string;
  value: string;
  tone?: "error";
}) {
  return (
    <div data-testid={testId} className="flex items-baseline justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className={cn("font-medium text-on-surface tabular-nums", tone === "error" && "text-error")}
      >
        {value}
      </dd>
    </div>
  );
}

function Metric({ label, value, testId }: { label: string; value: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

function Outcome({ outcome, value }: { outcome: ChatTurnStat["outcome"]; value: number }) {
  return (
    <span className="flex items-center gap-1.5">
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full"
        style={{ background: OUTCOME_COLORS[outcome] }}
      />
      <span className="text-on-surface">{count.format(value)}</span> {outcome}
    </span>
  );
}

function ShareBar({
  segments,
  label,
}: {
  segments: { value: number; color: string }[];
  label: string;
}) {
  const total = segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.min(100, total))}
      className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      {segments.map((segment) => (
        <span
          key={segment.color}
          style={{ width: `${Math.max(0, segment.value)}%`, background: segment.color }}
        />
      ))}
    </div>
  );
}

function ModelSplitList({
  rows,
  focusModel,
}: {
  rows: ChatModelUsageStat[];
  focusModel: string | null;
}) {
  const [showAll, setShowAll] = useState(false);
  const totalTokens = rows.reduce((sum, row) => sum + row.usage.total, 0);
  const visible = showAll ? rows : rows.slice(0, 6);
  return (
    <div data-testid="chat-model-split-table" className="min-w-0">
      {visible.map((row, index) => {
        const name = row.model ?? "Unknown model";
        const share = totalTokens > 0 ? row.usage.total / totalTokens : 0;
        const highlighted = matchesFocusedModel(row.model, focusModel);
        const color = `var(--color-series-${(index % 6) + 1})`;
        return (
          <div
            key={row.model ?? "__unknown__"}
            data-testid="chat-model-split-row"
            data-highlighted={highlighted ? "true" : undefined}
            className={cn(
              "-mx-2 space-y-1.5 rounded-md border-t border-border/60 px-2 py-2.5 text-xs tabular-nums first:border-t-0",
              highlighted && "bg-surface-highest",
            )}
          >
            <div className="flex min-w-0 items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: color }}
                />
                <span className="truncate font-mono text-xs text-on-surface" title={name}>
                  {name}
                </span>
              </div>
              <span className="inline-flex shrink-0 items-center gap-0.5 font-medium">
                {row.costUsd !== null ? (
                  formatUsd(row.costUsd)
                ) : (
                  <span className="inline-flex items-center justify-end gap-0.5">
                    <span>-</span>
                    <UnpricedHelp testId={`chat-model-unpriced-${row.model ?? "unknown"}`} />
                  </span>
                )}
              </span>
            </div>
            <ShareBar segments={[{ value: share * 100, color }]} label={`${name} token share`} />
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-muted-foreground">
              <span>
                {count.format(row.turns)} {row.turns === 1 ? "turn" : "turns"} ·{" "}
                {count.format(row.requests)} {row.requests === 1 ? "request" : "requests"} ·{" "}
                {row.cacheHitRate !== null
                  ? `${percent.format(row.cacheHitRate * 100)}% cache hit`
                  : "No cache"}
                {row.cacheSavingsUsd !== null ? ` · ${formatUsd(row.cacheSavingsUsd)} saved` : ""}
              </span>
              <span className="text-on-surface">
                {formatTokenCount(row.usage.total, row.usageSource === "estimated")} (
                {formatShare(share)})
              </span>
            </div>
          </div>
        );
      })}
      {rows.length > 6 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-8 pointer-coarse:min-h-11"
          onClick={() => setShowAll((value) => !value)}
        >
          {showAll ? "Show fewer models" : `Show all ${count.format(rows.length)} models`}
        </Button>
      )}
    </div>
  );
}

function ToolList({ tools, totalCalls }: { tools: ChatToolStat[]; totalCalls: number }) {
  return (
    <div data-testid="chat-tool-table" className="min-w-0">
      {tools.map((tool) => {
        const failures = tool.failures > 0;
        const callShare = totalCalls > 0 ? (tool.calls / totalCalls) * 100 : 0;
        const failureShare = callShare > 0 ? (tool.failures / tool.calls) * callShare : 0;
        const successShare = callShare - failureShare;
        return (
          <div
            key={tool.name}
            data-testid="chat-tool-row"
            className="space-y-1 border-t border-border/60 py-2 text-xs tabular-nums first:border-t-0"
          >
            <div className="flex min-w-0 items-baseline justify-between gap-3">
              <span className="truncate font-mono text-xs text-on-surface" title={tool.name}>
                {tool.name}
              </span>
              <span className="shrink-0 text-muted-foreground">
                <span className="text-on-surface">{count.format(tool.calls)}</span>{" "}
                {tool.calls === 1 ? "call" : "calls"}
                {failures && (
                  <span className="text-error">
                    {" "}
                    · {count.format(tool.failures)} failed (
                    {tool.calls > 0 ? formatShare(tool.failures / tool.calls) : "—"})
                  </span>
                )}
              </span>
            </div>
            <ShareBar
              label={`${tool.name} share of tool calls`}
              segments={[
                { value: successShare, color: "var(--color-series-1)" },
                ...(failures ? [{ value: failureShare, color: "var(--color-error)" }] : []),
              ]}
            />
          </div>
        );
      })}
    </div>
  );
}

function TurnTable({ turns }: { turns: ChatTurnStat[] }) {
  if (!turns.length) return null;
  return (
    <div className="min-w-0">
      <div className="hidden overflow-x-auto sm:block">
        <table data-testid="chat-turn-table" className="w-full text-xs tabular-nums">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="pb-1 pr-2 font-normal">#</th>
              <th className="pb-1 pr-2 font-normal">Start</th>
              <th className="pb-1 pr-2 text-right font-normal">Duration</th>
              <th className="pb-1 pr-2 font-normal">Outcome</th>
              <th className="pb-1 pr-2 font-normal">Model</th>
              <th className="pb-1 pr-2 text-right font-normal">Input</th>
              <th className="pb-1 pr-2 text-right font-normal">Output</th>
              <th className="pb-1 pr-2 text-right font-normal">Cache R/W</th>
              <th className="pb-1 text-right font-normal">Cost</th>
            </tr>
          </thead>
          <tbody>
            {turns.map((turn) => {
              const est = turn.usageSource === "estimated";
              const outTotal = turn.usage ? turn.usage.output + turn.usage.reasoning : null;
              return (
                <tr
                  key={turn.index}
                  data-testid="chat-turn-row"
                  className="border-t border-border/60"
                >
                  <td className="py-1.5 pr-2 text-muted-foreground">{turn.index}</td>
                  <td className="whitespace-nowrap py-1.5 pr-2 text-muted-foreground">
                    {formatTurnClock(turn.startedAt)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2 text-right">
                    {turn.durationMs !== null ? formatDuration(turn.durationMs) : "—"}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap py-1.5 pr-2",
                      turn.outcome === "failed" ? "text-error" : "text-muted-foreground",
                    )}
                  >
                    {turn.outcome}
                  </td>
                  <td
                    className="max-w-36 truncate py-1.5 pr-2 font-mono text-xs"
                    title={turn.model ?? undefined}
                  >
                    {turn.model ?? "—"}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2 text-right">
                    {turn.usage ? formatTokenCount(turn.usage.input, est) : "—"}
                  </td>
                  <td
                    className="whitespace-nowrap py-1.5 pr-2 text-right"
                    title={
                      turn.usage && turn.usage.reasoning > 0
                        ? `Output ${count.format(turn.usage.output)} · Reasoning ${count.format(turn.usage.reasoning)}`
                        : undefined
                    }
                  >
                    {outTotal !== null ? formatTokenCount(outTotal, est) : "—"}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2 text-right text-muted-foreground">
                    {turn.usage
                      ? `${formatTokenCount(turn.usage.cacheRead, false)} / ${formatTokenCount(turn.usage.cacheWrite, false)}`
                      : "—"}
                  </td>
                  <td className="whitespace-nowrap py-1.5 text-right">
                    {turn.costUsd !== null ? (
                      formatUsd(turn.costUsd)
                    ) : turn.usage !== null ? (
                      <span className="inline-flex items-center justify-end gap-0.5">
                        <span>-</span>
                        <UnpricedHelp testId={`chat-turn-unpriced-${turn.index}`} />
                      </span>
                    ) : (
                      <span
                        className="text-muted-foreground"
                        title="Usage could not be read for this turn"
                      >
                        —
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div data-testid="chat-turn-list-mobile" className="divide-y divide-border/60 sm:hidden">
        {turns.map((turn) => {
          const est = turn.usageSource === "estimated";
          const outTotal = turn.usage ? turn.usage.output + turn.usage.reasoning : null;
          return (
            <div
              key={turn.index}
              data-testid="chat-turn-row-mobile"
              className="py-2 text-xs tabular-nums"
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  <span className="text-muted-foreground">#{turn.index}</span> ·{" "}
                  {formatTurnClock(turn.startedAt)} ·{" "}
                  {turn.durationMs !== null ? formatDuration(turn.durationMs) : "—"} ·{" "}
                  <span
                    className={turn.outcome === "failed" ? "text-error" : "text-muted-foreground"}
                  >
                    {turn.outcome}
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-0.5">
                  {turn.costUsd !== null ? (
                    formatUsd(turn.costUsd)
                  ) : turn.usage !== null ? (
                    <>
                      <span>-</span>
                      <UnpricedHelp testId={`chat-turn-unpriced-mobile-${turn.index}`} />
                    </>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </span>
              </div>
              <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-muted-foreground">
                <span
                  className="min-w-0 truncate font-mono text-xs"
                  title={turn.model ?? undefined}
                >
                  {turn.model ?? "—"}
                </span>
                <span className="shrink-0">
                  {turn.usage && outTotal !== null
                    ? `${formatTokenCount(turn.usage.input, est)}/${formatTokenCount(outTotal, est)} · C ${formatTokenCount(turn.usage.cacheRead, false)}/${formatTokenCount(turn.usage.cacheWrite, false)}`
                    : "Usage unreadable"}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CompactionTable({
  compactions,
}: {
  compactions: NonNullable<SessionCacheUsage["compactions"]>;
}) {
  return (
    <table data-testid="chat-compaction-table" className="w-full text-xs tabular-nums">
      <thead>
        <tr className="text-left text-muted-foreground">
          <th className="pb-1 font-normal">When</th>
          <th className="pb-1 text-right font-normal">Before</th>
          <th className="pb-1 text-right font-normal">After</th>
          <th className="pb-1 text-right font-normal">Freed</th>
        </tr>
      </thead>
      <tbody>
        {compactions.map((compaction, index) => (
          <tr
            // biome-ignore lint/suspicious/noArrayIndexKey: compactions are positional
            key={index}
            data-testid="chat-compaction-row"
            className="border-t border-border/60"
          >
            <td className="py-1.5 pr-2 whitespace-nowrap">
              {compaction.recorded_at ? (
                <time
                  dateTime={compaction.recorded_at}
                  title={new Date(compaction.recorded_at).toLocaleString()}
                >
                  {formatCompactDateTime(compaction.recorded_at)}
                </time>
              ) : (
                "—"
              )}
            </td>
            <td className="py-1.5 text-right">
              {compaction.pre_tokens === null
                ? "—"
                : formatTokenCount(compaction.pre_tokens, false)}
            </td>
            <td className="py-1.5 text-right">
              {compaction.post_tokens === null
                ? "—"
                : formatTokenCount(compaction.post_tokens, false)}
            </td>
            <td className="py-1.5 text-right text-muted-foreground">
              {compaction.pre_tokens && compaction.post_tokens !== null
                ? `${percent.format((1 - compaction.post_tokens / compaction.pre_tokens) * 100)}%`
                : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ContextBreakdownSection({ breakdown }: { breakdown: ChatContextBreakdown }) {
  const estimated = breakdown.estimated;
  return (
    <section
      aria-labelledby="chat-analytics-context-breakdown-heading"
      data-testid="chat-context-breakdown"
      className="space-y-2 border-t border-border pt-4"
    >
      <div className="flex items-center gap-1">
        <h3 id="chat-analytics-context-breakdown-heading" className="text-sm font-medium">
          Context breakdown
        </h3>
        <HelpPopover label="Context breakdown" testId="chat-analytics-context-breakdown-help">
          Estimates what fills the current context from the stored transcript, then reconciles to
          the context size the agent recorded. Select a row to see its largest files, commands,
          skills or messages. System &amp; tools is the share left after transcript content,
          including prompt instructions, tool definitions, compaction summaries and any content the
          stored transcript clipped.
        </HelpPopover>
      </div>
      <p className="text-xs text-muted-foreground tabular-nums">
        {breakdown.contextTokens !== null
          ? `Latest context ${formatTokenCount(breakdown.contextTokens, false)} tokens`
          : `Estimated ${formatTokenCount(breakdown.totalTokens, true)} tokens from the transcript`}
      </p>
      {breakdown.warning && (
        <p role="status" className="text-xs text-warning">
          {breakdown.warning}
        </p>
      )}
      <Suspense fallback={<div className="h-28 animate-pulse rounded-md bg-surface-high" />}>
        <ContextMap breakdown={breakdown} />
      </Suspense>
      <div
        data-testid="chat-context-breakdown-list"
        className="rounded-md border border-border px-2.5 py-0.5 sm:px-3"
      >
        {breakdown.categories.map((category) => (
          <ContextBreakdownRow key={category.id} category={category} estimated={estimated} />
        ))}
      </div>
    </section>
  );
}

function ContextBreakdownRow({
  category,
  estimated,
}: {
  category: ChatContextBreakdownCategory;
  estimated: boolean;
}) {
  const color = CONTEXT_CATEGORY_COLORS[category.id];
  const expandable = category.items.length > 0;
  const tokens = formatTokenCount(category.tokens, estimated);
  const share = formatShare(category.share);
  const content = (
    <>
      {expandable ? (
        <ChevronDown
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
        />
      ) : (
        <span className="size-3.5 shrink-0" />
      )}
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
        style={{ background: color }}
      />
      <span className="min-w-0 flex-1 truncate text-on-surface" title={category.label}>
        {category.label}
      </span>
      <span
        aria-hidden="true"
        className="hidden h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-muted sm:block sm:w-24"
      >
        <span
          className="block h-full rounded-full"
          style={{
            width: `${Math.min(100, Math.max(0, category.share * 100))}%`,
            background: color,
          }}
        />
      </span>
      <span className="w-10 shrink-0 text-right font-medium text-on-surface tabular-nums">
        {tokens}
      </span>
      <span className="w-11 shrink-0 text-right text-muted-foreground tabular-nums">{share}</span>
    </>
  );
  if (!expandable) {
    return (
      <div
        data-testid="chat-context-category"
        data-category={category.id}
        className="flex min-h-11 items-center gap-2 border-t border-border/60 py-1.5 text-xs first:border-t-0 sm:min-h-8"
      >
        {content}
      </div>
    );
  }
  return (
    <details
      data-testid="chat-context-category"
      data-category={category.id}
      className="group border-t border-border/60 first:border-t-0"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-1.5 text-xs hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        {content}
      </summary>
      <ul className="space-y-1 border-t border-border/60 px-2 py-2 text-xs tabular-nums">
        {category.items.map((item) => (
          <li
            key={item.label}
            data-testid="chat-context-item"
            className="flex min-w-0 items-baseline justify-between gap-3 text-muted-foreground"
          >
            <span
              className="min-w-0 truncate font-mono text-[11px] text-on-surface"
              title={item.label}
            >
              {item.label}
            </span>
            <span className="shrink-0 whitespace-nowrap">
              {item.count > 1 && (
                <span className="mr-1.5 text-muted-foreground">x{count.format(item.count)}</span>
              )}
              <span className="text-on-surface">{formatTokenCount(item.tokens, estimated)}</span>
            </span>
          </li>
        ))}
        {category.itemTotal > category.items.length && (
          <li className="text-muted-foreground">
            + {count.format(category.itemTotal - category.items.length)} more
          </li>
        )}
      </ul>
    </details>
  );
}

function SkillTable({
  skills,
  tokens,
  estimated,
}: {
  skills: ChatSkillStat[];
  tokens: Map<string, number>;
  estimated: boolean;
}) {
  return (
    <table data-testid="chat-skill-table" className="w-full text-xs tabular-nums">
      <thead>
        <tr className="text-left text-muted-foreground">
          <th className="pb-1 font-normal">Skill</th>
          <th className="pb-1 text-right font-normal">Loads</th>
          <th className="pb-1 text-right font-normal">Tokens</th>
        </tr>
      </thead>
      <tbody>
        {skills.map((skill) => {
          const skillTokenCount = tokens.get(skill.name);
          return (
            <tr key={skill.name} data-testid="chat-skill-row" className="border-t border-border/60">
              <td className="max-w-56 truncate py-1.5 font-mono text-xs" title={skill.name}>
                {skill.name}
              </td>
              <td className="py-1.5 text-right">{count.format(skill.loads)}</td>
              <td className="py-1.5 text-right text-muted-foreground">
                {skillTokenCount === undefined ? "-" : formatTokenCount(skillTokenCount, estimated)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
