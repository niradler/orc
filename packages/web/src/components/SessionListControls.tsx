import { ArrowUp, Eye, EyeOff, SlidersHorizontal, Sparkles } from "lucide-react";
import { ActionHelp } from "@/components/ActionHelp";
import { agentDisplayName } from "@/components/AgentIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  SESSION_SORT_LABELS,
  SESSION_SORTS,
  type SessionHistory,
  type SessionSort,
} from "@/hooks/useSessionHistory";
import { AGENT_STATES } from "@/lib/agent-state";
import { SESSION_FILTER_LABELS, SESSION_FILTERS } from "@/lib/session-filter";
import { cn } from "@/lib/utils";

export function SessionListControls({ history }: { history: SessionHistory }) {
  const active = Number(!!history.agentFilter) + Number(history.sort !== "active-desc");
  return (
    <div className="@container min-w-0 space-y-2">
      <div className="flex items-center gap-1">
        <Input
          data-testid="chat-session-search"
          aria-label="Search sessions"
          placeholder="Search…"
          value={history.search}
          onChange={(event) => history.setSearch(event.target.value)}
          className="min-w-0 flex-1"
        />
        <ActionHelp
          label="Search inside conversations"
          description="Also match words inside transcripts (ripgrep) and archived sessions. Requires ripgrep for live content; archived search uses embeddings when configured."
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Search inside conversations"
            aria-pressed={history.deep}
            data-testid="chat-session-deep-search"
            onClick={() => history.setDeep(!history.deep)}
            className={cn(history.deep && "bg-surface-highest text-on-surface")}
          >
            <Sparkles />
          </Button>
        </ActionHelp>
        <ActionHelp
          label="Show hidden sessions"
          description="Include hidden sessions in the list. A robot marks sessions ORC started automatically."
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Show hidden sessions"
            aria-pressed={history.includeHidden}
            data-testid="chat-session-hidden"
            onClick={() => history.setIncludeHidden(!history.includeHidden)}
            className={cn(history.includeHidden && "bg-surface-highest text-on-surface")}
          >
            {history.includeHidden ? <Eye /> : <EyeOff />}
          </Button>
        </ActionHelp>
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="chat-session-filters"
              actionHelp={false}
              title="Filter and sort sessions"
              aria-label={
                active ? `Filter and sort sessions (${active} active)` : "Filter and sort sessions"
              }
              className={cn("relative", active > 0 && "bg-surface-highest text-on-surface")}
            >
              <SlidersHorizontal />
              {active > 0 && (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
                />
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            aria-label="Filter and sort sessions"
            className="grid w-56 gap-3 text-sm"
          >
            <label className="grid gap-1">
              Agent
              <select
                data-testid="chat-session-agent"
                aria-label="Filter sessions by agent"
                value={history.agentFilter}
                onChange={(event) => history.setAgentFilter(event.target.value)}
                className="form-control form-control-single w-full"
              >
                <option value="">All agents</option>
                {history.agentOptions.map((agent) => (
                  <option key={agent} value={agent}>
                    {agentDisplayName(agent)}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              Sort by
              <select
                data-testid="chat-session-sort"
                aria-label="Sort sessions"
                value={history.sort}
                onChange={(event) => history.setSort(event.target.value as SessionSort)}
                className="form-control form-control-single w-full"
              >
                {SESSION_SORTS.map((value) => (
                  <option key={value} value={value}>
                    {SESSION_SORT_LABELS[value]}
                  </option>
                ))}
              </select>
            </label>
          </PopoverContent>
        </Popover>
      </div>
      {history.deepSearching && history.searchMeta && (
        <p data-testid="chat-session-search-meta" className="text-xs text-muted-foreground">
          {history.searchMeta.rg
            ? `Searched conversation content in ${(history.searchMeta.ms / 1000).toFixed(1)}s`
            : "Titles and summaries only. Install ripgrep to search conversation content."}
        </p>
      )}
      {history.archive.data?.degraded && (
        <p data-testid="chat-session-degraded" className="text-xs text-outline">
          {history.archive.data.degraded}
        </p>
      )}

      <fieldset
        aria-label="Filter sessions by state"
        data-testid="session-filters"
        className="flex min-w-0 flex-wrap gap-1"
      >
        {SESSION_FILTERS.map((state) => {
          const Icon = state === "all" ? null : AGENT_STATES[state].Icon;
          return (
            <ActionHelp key={state} label={SESSION_FILTER_LABELS[state]}>
              <button
                type="button"
                data-testid={`session-filter-${state}`}
                aria-pressed={history.filter === state}
                onClick={() => history.setFilter(state)}
                className={cn(
                  "inline-flex min-h-8 grow items-center justify-center gap-1 rounded-md px-1 text-xs whitespace-nowrap max-lg:min-h-11",
                  history.filter === state
                    ? "bg-surface-highest text-on-surface"
                    : "text-muted-foreground hover:bg-surface",
                )}
              >
                {Icon && <Icon size={14} className="@min-[330px]:hidden" aria-hidden />}
                <span className={Icon ? "@max-[330px]:sr-only" : undefined}>
                  {SESSION_FILTER_LABELS[state]}
                </span>
                <span
                  data-testid="session-filter-count"
                  className={cn(
                    "tabular-nums",
                    state === "needs-you" && history.counts[state]
                      ? "text-warning"
                      : "text-outline",
                  )}
                >
                  {history.counts[state]}
                </span>
              </button>
            </ActionHelp>
          );
        })}
      </fieldset>
    </div>
  );
}

/** Sits beside the filters, never over a row, so reaching it keeps the list frozen. */
export function StableOrderPill({ pending, onApply }: { pending: number; onApply: () => void }) {
  if (pending <= 0) return null;
  return (
    <button
      type="button"
      data-testid="stable-order-pill"
      onClick={onApply}
      className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-primary hover:bg-surface max-sm:px-1.5"
    >
      <ArrowUp aria-hidden="true" size={12} />
      {pending}
      <span className="max-sm:sr-only"> updated</span>
    </button>
  );
}
