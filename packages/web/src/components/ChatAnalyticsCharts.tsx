import type {
  ChatContextAnalytics,
  ChatContextBreakdown,
  ChatTurnStat,
  ChatTurnUsage,
} from "@orcai/core/chat-analytics";
import { useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  Treemap,
  type TreemapNode,
  XAxis,
  YAxis,
} from "recharts";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/chat-activity";
import {
  CONTEXT_CATEGORY_COLORS,
  formatCompactDateTime,
  formatShare,
  formatTurnClock,
  formatUsd,
  OUTCOME_COLORS,
  TOKEN_KINDS,
  type TokenKindKey,
  tokenBreakdown,
  turnCacheHitRate,
} from "@/lib/chat-analytics";
import { formatTokenCount } from "@/lib/live-sessions";

const count = new Intl.NumberFormat();

const TOOLTIP_CLASS =
  "rounded-md border border-border bg-surface-high px-2 py-1.5 text-xs tabular-nums shadow-sm";

function LegendItem({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden="true" className="h-0.5 w-3.5 rounded-full" style={{ background: color }} />
      {label}
    </span>
  );
}

// ============================================================================
// TOKEN MAP (treemap of token buckets)
// ============================================================================

type TokenMapDatum = {
  name: string;
  value: number;
  color: string;
  share: number;
};

function tokenLabel(label: string, width: number): string | null {
  const available = width - 16;
  if (available < 22) return null;
  if (label.length * 6.2 <= available) return label;
  const first = label.split(" ")[0];
  if (first && first.length * 6.2 <= available) return first;
  return null;
}

function tokenTile(node: TreemapNode, estimated: boolean) {
  const x = Number(node.x ?? 0);
  const y = Number(node.y ?? 0);
  const width = Number(node.width ?? 0);
  const height = Number(node.height ?? 0);
  const datum = node as TreemapNode & Partial<TokenMapDatum>;
  // Recharts also renders the root container node; only leaf buckets carry our fields.
  if (width < 2 || height < 2 || typeof datum.color !== "string") return <g />;
  const label = typeof datum.name === "string" ? datum.name : "";
  const color = datum.color;
  const share = typeof datum.share === "number" ? datum.share : 0;
  const value = typeof datum.value === "number" ? datum.value : 0;
  const fitted = height >= 22 ? tokenLabel(label, width) : null;
  const showShare = width >= 42 && height >= 34;
  const showValue = width >= 88 && height >= 54;
  return (
    <g>
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        rx={3}
        fill={color}
        fillOpacity={0.2}
        stroke={color}
        strokeOpacity={0.5}
        strokeWidth={0.75}
      />
      {fitted && (
        <text x={x + 8} y={y + 18} fill="var(--color-on-surface)" fontSize={12} fontWeight={500}>
          {fitted}
        </text>
      )}
      {showShare && showValue ? (
        <text
          x={x + 8}
          y={y + height - 11}
          fill="var(--color-on-surface)"
          fontSize={14}
          fontWeight={500}
          className="tabular-nums"
        >
          {formatShare(share)}
          <tspan dx={5} fontSize={11} fontWeight={400} fill="var(--color-muted-foreground)">
            {formatTokenCount(value, estimated)}
          </tspan>
        </text>
      ) : showShare ? (
        <text
          x={x + 8}
          y={y + height - 9}
          fill="var(--color-on-surface)"
          fontSize={11}
          className="tabular-nums"
        >
          {formatShare(share)}
        </text>
      ) : null}
    </g>
  );
}

export function ChatTokenMap({
  usage,
  estimated,
}: {
  usage: ChatTurnUsage | null;
  estimated: boolean;
}) {
  const items = tokenBreakdown(usage);
  if (!items.length) return null;
  const data: TokenMapDatum[] = items.map((item) => ({
    name: item.label,
    value: item.value,
    color: item.color,
    share: item.share,
  }));
  return (
    <figure data-testid="chat-token-map" className="w-full min-w-0 space-y-2">
      <div className="h-28 w-full min-w-0 rounded-md border border-border bg-surface p-1.5 sm:h-32">
        <ResponsiveContainer width="100%" height="100%">
          <Treemap
            data={data}
            dataKey="value"
            nameKey="name"
            aspectRatio={1.618}
            nodeGap={2}
            isAnimationActive={false}
            content={(node) => tokenTile(node, estimated)}
          >
            <Tooltip
              content={({ active, payload }) => {
                const datum = active
                  ? (payload?.[0]?.payload as TokenMapDatum | undefined)
                  : undefined;
                if (!datum) return null;
                return (
                  <div className={TOOLTIP_CLASS}>
                    <p className="font-medium text-on-surface">{datum.name}</p>
                    <p>
                      {formatTokenCount(datum.value, estimated)} tokens · {formatShare(datum.share)}
                    </p>
                  </div>
                );
              }}
            />
          </Treemap>
        </ResponsiveContainer>
      </div>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        {items.map((item) => (
          <span key={item.key} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{ background: item.color }}
            />
            <span className="text-on-surface">{item.label}</span>
            <span>{formatTokenCount(item.value, estimated)}</span>
            <span>{formatShare(item.share)}</span>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

// ============================================================================
// CONTEXT MAP (treemap of what fills the current context)
// ============================================================================

export function ChatContextMap({ breakdown }: { breakdown: ChatContextBreakdown }) {
  const items = breakdown.categories.filter((category) => category.tokens > 0);
  if (!items.length) return null;
  const data: TokenMapDatum[] = items.map((category) => ({
    name: category.label,
    value: category.tokens,
    color: CONTEXT_CATEGORY_COLORS[category.id],
    share: category.share,
  }));
  const estimated = breakdown.estimated;
  return (
    <figure data-testid="chat-context-map" className="w-full min-w-0">
      <div className="h-28 w-full min-w-0 rounded-md border border-border bg-surface p-1.5 sm:h-32">
        <ResponsiveContainer width="100%" height="100%">
          <Treemap
            data={data}
            dataKey="value"
            nameKey="name"
            aspectRatio={1.618}
            nodeGap={2}
            isAnimationActive={false}
            content={(node) => tokenTile(node, estimated)}
          >
            <Tooltip
              content={({ active, payload }) => {
                const datum = active
                  ? (payload?.[0]?.payload as TokenMapDatum | undefined)
                  : undefined;
                if (!datum) return null;
                return (
                  <div className={TOOLTIP_CLASS}>
                    <p className="font-medium text-on-surface">{datum.name}</p>
                    <p>
                      {formatTokenCount(datum.value, estimated)} tokens · {formatShare(datum.share)}
                    </p>
                  </div>
                );
              }}
            />
          </Treemap>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}

// ============================================================================
// TURN TIMELINE STRIP (Tokens | Duration | Cache)
// ============================================================================

type TurnMode = "tokens" | "duration" | "cache";

type TurnPoint = ChatTurnStat & {
  hasUsage: boolean;
  totalTokens: number;
  tokens: Record<TokenKindKey, number>;
  cachePct: number | null;
};

const MODE_LABELS: Record<TurnMode, string> = {
  tokens: "Tokens per turn",
  duration: "Duration per turn",
  cache: "Cache reuse per turn",
};

export function ChatTurnStrip({ turns }: { turns: ChatTurnStat[] }) {
  const [requestedMode, setRequestedMode] = useState<TurnMode>("tokens");
  const points: TurnPoint[] = turns.map((turn) => ({
    ...turn,
    hasUsage: turn.usage !== null,
    totalTokens: turn.usage?.total ?? 0,
    tokens: {
      cacheRead: turn.usage?.cacheRead ?? 0,
      input: turn.usage?.input ?? 0,
      cacheWrite: turn.usage?.cacheWrite ?? 0,
      output: turn.usage?.output ?? 0,
      reasoning: turn.usage?.reasoning ?? 0,
    },
    cachePct: turnCacheHitRate(turn),
  }));
  const modes: TurnMode[] = [];
  if (points.some((point) => point.hasUsage)) modes.push("tokens");
  if (points.some((point) => point.durationMs !== null)) modes.push("duration");
  if (points.some((point) => point.cachePct !== null)) modes.push("cache");
  if (!modes.length) return null;
  const mode = modes.includes(requestedMode) ? requestedMode : (modes[0] as TurnMode);

  const activeKinds = TOKEN_KINDS.filter((kind) =>
    points.some((point) => point.tokens[kind.key] > 0),
  );
  const peakTokens = points.reduce((highest, point) => Math.max(highest, point.totalTokens), 0);
  const timed = points.filter((point) => point.durationMs !== null);
  const averageDuration = timed.length
    ? Math.round(timed.reduce((sum, point) => sum + (point.durationMs ?? 0), 0) / timed.length)
    : null;
  const cacheTotals = points.reduce(
    (sum, point) => {
      if (!point.usage) return sum;
      sum.cacheRead += point.usage.cacheRead;
      sum.input += point.usage.input + point.usage.cacheRead + point.usage.cacheWrite;
      return sum;
    },
    { cacheRead: 0, input: 0 },
  );
  const sessionCachePct = cacheTotals.input > 0 ? cacheTotals.cacheRead / cacheTotals.input : null;
  const misses = points.filter((point) => point.cachePct !== null && point.cachePct < 0.5).length;
  const estimated = points.some((point) => point.usageSource === "estimated");
  const first = points[0];
  const last = points[points.length - 1];
  const leftLabel = first ? `#${first.index} · ${formatTurnClock(first.startedAt)}` : "";
  const rightLabel = last ? `#${last.index} · ${formatTurnClock(last.startedAt)}` : "";
  const middleLabel =
    mode === "tokens"
      ? peakTokens > 0
        ? `Peak ${formatTokenCount(peakTokens, estimated)} tokens`
        : ""
      : mode === "duration"
        ? averageDuration !== null
          ? `Average ${formatDuration(averageDuration)}`
          : ""
        : sessionCachePct !== null
          ? `${formatShare(sessionCachePct)} cache hit${misses ? ` · ${count.format(misses)} ${misses === 1 ? "miss" : "misses"}` : ""}`
          : "";

  const topKind = activeKinds[activeKinds.length - 1]?.key;

  return (
    <figure data-testid="chat-turn-chart" className="w-full min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{MODE_LABELS[mode]}</p>
        <div className="flex items-center gap-1">
          {modes.map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={mode === option ? "secondary" : "ghost"}
              aria-pressed={mode === option}
              data-testid={`chat-turn-mode-${option}`}
              className="min-h-11 px-2 text-xs sm:min-h-8 pointer-coarse:min-h-11"
              onClick={() => setRequestedMode(option)}
            >
              {option === "tokens" ? "Tokens" : option === "duration" ? "Duration" : "Cache"}
            </Button>
          ))}
        </div>
      </div>
      <div
        data-testid={
          mode === "tokens"
            ? "chat-turn-tokens-chart"
            : mode === "duration"
              ? "chat-turn-duration-chart"
              : "chat-turn-cache-chart"
        }
        className="space-y-1.5"
      >
        {mode === "tokens" && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {activeKinds.map((kind) => (
              <LegendItem key={kind.key} color={kind.color} label={kind.label} />
            ))}
          </div>
        )}
        {mode === "cache" && misses > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <LegendItem color="var(--color-series-1)" label="Cache hit" />
            <LegendItem color="var(--color-warning)" label="Under 50% cached" />
          </div>
        )}
        <div className="h-14 w-full min-w-0 rounded-md border border-border bg-surface px-2 py-1.5">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={points} margin={{ top: 1, right: 1, bottom: 1, left: 1 }}>
              <XAxis dataKey="index" hide />
              <YAxis hide domain={mode === "cache" ? [0, 1] : [0, "auto"]} />
              <Tooltip
                cursor={{ fill: "var(--color-surface-high)", opacity: 0.6 }}
                content={({ active, payload }) => {
                  const point = active
                    ? (payload?.[0]?.payload as TurnPoint | undefined)
                    : undefined;
                  if (!point) return null;
                  const pointEstimated = point.usageSource === "estimated";
                  return (
                    <div className={TOOLTIP_CLASS}>
                      <p className="font-medium text-on-surface">
                        Turn {count.format(point.index)} · {point.outcome}
                      </p>
                      {point.model && (
                        <p className="font-mono font-normal text-muted-foreground">{point.model}</p>
                      )}
                      {mode === "tokens" ? (
                        !point.hasUsage ? (
                          <p className="text-muted-foreground">Usage unreadable for this turn</p>
                        ) : (
                          <>
                            <p>
                              Total {formatTokenCount(point.totalTokens, pointEstimated)} tokens
                            </p>
                            {TOKEN_KINDS.filter((kind) => point.tokens[kind.key] > 0).map(
                              (kind) => (
                                <p key={kind.key} className="text-muted-foreground">
                                  {kind.label} {count.format(point.tokens[kind.key])}
                                </p>
                              ),
                            )}
                            <p className="text-muted-foreground">Cost {formatUsd(point.costUsd)}</p>
                          </>
                        )
                      ) : mode === "duration" ? (
                        <>
                          <p>
                            {point.durationMs !== null
                              ? formatDuration(point.durationMs)
                              : "No timing"}
                          </p>
                          <p className="text-muted-foreground">
                            {count.format(point.toolCalls)} tool
                            {point.toolCalls === 1 ? "" : "s"}
                            {point.toolFailures
                              ? ` · ${count.format(point.toolFailures)} failed`
                              : ""}
                          </p>
                        </>
                      ) : !point.hasUsage || point.cachePct === null ? (
                        <p className="text-muted-foreground">Cache usage not recorded</p>
                      ) : (
                        <>
                          <p>{formatShare(point.cachePct)} of input read from cache</p>
                          <p className="text-muted-foreground">
                            Cache read {count.format(point.tokens.cacheRead)} · Input{" "}
                            {count.format(point.tokens.input)} · Cache write{" "}
                            {count.format(point.tokens.cacheWrite)}
                          </p>
                        </>
                      )}
                    </div>
                  );
                }}
              />
              {mode === "tokens" &&
                activeKinds.map((kind) => (
                  <Bar
                    key={kind.key}
                    dataKey={(point: TurnPoint) => point.tokens[kind.key]}
                    name={kind.label}
                    stackId="tokens"
                    fill={kind.color}
                    maxBarSize={28}
                    radius={kind.key === topKind ? [1, 1, 0, 0] : 0}
                    isAnimationActive={false}
                  />
                ))}
              {mode === "duration" && (
                <>
                  {averageDuration !== null && (
                    <ReferenceLine
                      y={averageDuration}
                      stroke="var(--color-muted-foreground)"
                      strokeDasharray="3 3"
                      strokeOpacity={0.6}
                    />
                  )}
                  <Bar dataKey="durationMs" maxBarSize={28} isAnimationActive={false}>
                    {points.map((point) => (
                      <Cell key={point.index} fill={OUTCOME_COLORS[point.outcome]} />
                    ))}
                  </Bar>
                </>
              )}
              {mode === "cache" && (
                <Bar dataKey="cachePct" maxBarSize={28} isAnimationActive={false}>
                  {points.map((point) => (
                    <Cell
                      key={point.index}
                      fill={
                        point.cachePct !== null && point.cachePct < 0.5
                          ? "var(--color-warning)"
                          : "var(--color-series-1)"
                      }
                      fillOpacity={point.cachePct !== null && point.cachePct < 0.5 ? 0.9 : 0.75}
                    />
                  ))}
                </Bar>
              )}
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
          <span>{leftLabel}</span>
          <span className="truncate">{middleLabel}</span>
          <span>{rightLabel}</span>
        </div>
      </div>
    </figure>
  );
}

// ============================================================================
// CONTEXT AND CACHE TIMELINE
// ============================================================================

type ContextPoint = NonNullable<ChatContextAnalytics["usage"]["timeline"]>[number] & {
  fresh: number;
};

export function ChatContextChart({ context }: { context: ChatContextAnalytics }) {
  const timeline = context.usage.timeline ?? [];
  if (timeline.length < 2) return null;
  const points = timeline.map((point) => ({
    ...point,
    fresh: Math.max(0, point.context_tokens - point.cached_input_tokens),
  }));
  const compactions = context.usage.compactions ?? [];
  const markers: { request: number; drop: string | null }[] = [];
  for (const compaction of compactions) {
    const at = compaction.recorded_at;
    const after = at && timeline.find((point) => point.recorded_at && point.recorded_at >= at);
    if (!after || markers.some((marker) => marker.request === after.request)) continue;
    const drop =
      compaction.pre_tokens !== null && compaction.post_tokens !== null
        ? `${formatTokenCount(compaction.pre_tokens, false)} → ${formatTokenCount(compaction.post_tokens, false)}`
        : null;
    markers.push({ request: after.request, drop });
  }
  return (
    <figure
      data-testid="chat-context-chart"
      className="w-full min-w-0 space-y-1.5 rounded-md border border-border bg-surface p-2"
    >
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <LegendItem color="var(--color-series-1)" label="Reused from cache" />
        <LegendItem color="var(--color-series-3)" label="New input" />
        {markers.length > 0 && <LegendItem color="var(--color-series-2)" label="Compacted" />}
      </figcaption>
      <div className="h-36 w-full min-w-0">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--color-border)" />
            <XAxis
              dataKey="request"
              tick={{ fill: "var(--color-muted-foreground)", fontSize: 10 }}
              tickLine={false}
              axisLine={{ stroke: "var(--color-border)" }}
              minTickGap={24}
            />
            <YAxis
              width={40}
              tick={{ fill: "var(--color-muted-foreground)", fontSize: 10 }}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value: number) => formatTokenCount(value, false)}
            />
            <Tooltip
              cursor={{ stroke: "var(--color-muted-foreground)" }}
              content={({ active, payload }) => {
                const point = active
                  ? (payload?.[0]?.payload as ContextPoint | undefined)
                  : undefined;
                if (!point) return null;
                const compacted = markers.find((marker) => marker.request === point.request);
                return (
                  <div className={TOOLTIP_CLASS}>
                    <p className="font-medium text-on-surface">
                      Request {count.format(point.request)}
                      {point.recorded_at && (
                        <span className="font-normal text-muted-foreground">
                          {" "}
                          · {formatCompactDateTime(point.recorded_at)}
                        </span>
                      )}
                    </p>
                    <p>Context {count.format(point.context_tokens)}</p>
                    <p className="text-muted-foreground">
                      Reused {count.format(point.cached_input_tokens)} · new{" "}
                      {count.format(point.fresh)}
                    </p>
                    {point.output_tokens !== null && (
                      <p className="text-muted-foreground">
                        Output {count.format(point.output_tokens)}
                      </p>
                    )}
                    {compacted && (
                      <p className="text-on-surface">
                        Compacted{compacted.drop && ` ${compacted.drop}`}
                      </p>
                    )}
                  </div>
                );
              }}
            />
            {markers.map((marker) => (
              <ReferenceLine
                key={marker.request}
                x={marker.request}
                label={
                  marker.drop
                    ? {
                        value: marker.drop,
                        position: "insideTopLeft",
                        fill: "var(--color-muted-foreground)",
                        fontSize: 10,
                      }
                    : undefined
                }
                stroke="var(--color-series-2)"
                strokeDasharray="4 3"
                strokeWidth={1.5}
              />
            ))}
            <Area
              type="linear"
              dataKey="cached_input_tokens"
              stackId="context"
              stroke="var(--color-series-1)"
              strokeWidth={2}
              fill="var(--color-series-1)"
              fillOpacity={0.18}
              isAnimationActive={false}
            />
            <Area
              type="linear"
              dataKey="fresh"
              stackId="context"
              stroke="var(--color-series-3)"
              strokeWidth={2}
              fill="var(--color-series-3)"
              fillOpacity={0.18}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}
