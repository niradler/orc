import { ArrowUp, ChevronDown, RefreshCw, Search, Sparkles, SquarePen, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ActionHelp } from "@/components/ActionHelp";
import { agentDisplayName } from "@/components/AgentIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  SESSION_SORT_LABELS,
  SESSION_SORTS,
  type SessionHistory,
  type SessionSort,
} from "@/hooks/useSessionHistory";

import { SESSION_FILTER_LABELS, SESSION_FILTERS } from "@/lib/session-filter";
import { cn } from "@/lib/utils";

export function SessionListControls({
  history,
  children,
  docked,
}: {
  history: SessionHistory;
  children?: ReactNode;
  docked?: boolean;
}) {
  const [searching, setSearching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const active =
    Number(!!history.agentFilter) +
    Number(history.sort !== "active-desc") +
    Number(history.includeHidden) +
    Number(history.filter !== "all");
  const label = history.section === "recents" ? "Recents" : "Projects";

  const showSearch = searching || !!history.search;
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex items-center gap-0.5">
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              actionHelp={false}
              data-testid="chat-session-filters"
              data-section={history.section}
              aria-label={`${label}, filter and sort sessions${active ? `, ${active} active` : ""}`}
              className="min-w-0 justify-start gap-1 px-1 text-sm"
            >
              <span className="truncate">{label}</span>
              <ChevronDown />
              {active > 0 && (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            aria-label="Session view"
            className="grid w-72 gap-3 text-sm"
          >
            <div className="flex gap-1">
              {(["recents", "projects"] as const).map((section) => (
                <PopoverClose asChild key={section}>
                  <Button
                    variant="ghost"
                    data-testid={`session-navigation-${section}`}
                    aria-pressed={section === history.section}
                    className={cn("flex-1", section === history.section && "bg-surface-highest")}
                    onClick={() => history.chooseSection(section)}
                  >
                    {section === "recents" ? "Recents" : "Projects"}
                  </Button>
                </PopoverClose>
              ))}
              <Button
                variant="ghost"
                size="icon"
                data-testid="session-list-refresh"
                aria-label="Refresh sessions"
                disabled={history.refreshingSessions}
                onClick={() => void history.refreshSessions()}
              >
                <RefreshCw className={history.refreshingSessions ? "animate-spin" : undefined} />
              </Button>
            </div>
            <fieldset
              aria-label="Filter sessions by state"
              data-testid="session-filters"
              className="grid grid-cols-2 gap-1"
            >
              {SESSION_FILTERS.map((state) => (
                <Button
                  key={state}
                  variant="ghost"
                  data-testid={`session-filter-${state}`}
                  aria-pressed={history.filter === state}
                  className={cn(
                    "justify-between px-2",
                    history.filter === state && "bg-surface-highest",
                  )}
                  onClick={() => history.setFilter(state)}
                >
                  {SESSION_FILTER_LABELS[state]}
                  <span
                    data-testid="session-filter-count"
                    className={
                      state === "needs-you" && history.counts[state]
                        ? "text-warning"
                        : "text-outline"
                    }
                  >
                    {history.counts[state]}
                  </span>
                </Button>
              ))}
            </fieldset>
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

            <label className="flex min-h-8 items-center gap-2 max-md:min-h-11">
              <input
                type="checkbox"
                data-testid="chat-session-hidden"
                checked={history.includeHidden}
                onChange={(event) => history.setIncludeHidden(event.target.checked)}
              />
              Show hidden sessions
            </label>
          </PopoverContent>
        </Popover>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          aria-label={showSearch ? "Close search" : "Search sessions"}
          aria-expanded={showSearch}
          data-testid="chat-session-search-toggle"
          onClick={() => {
            if (showSearch) history.setSearch("");
            setSearching(!showSearch);
            if (!showSearch) requestAnimationFrame(() => input.current?.focus());
          }}
        >
          {showSearch ? <X /> : <Search />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          data-testid="chat-history-new"
          aria-label="New session"
          disabled={history.pending}
          onClick={history.newSession}
        >
          <span data-testid={docked ? "chat-clear-button" : undefined} className="inline-flex">
            <SquarePen />
          </span>
        </Button>
        {children}
      </div>
      {showSearch && (
        <div className="flex items-center gap-1">
          <Input
            ref={input}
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
        </div>
      )}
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
    </div>
  );
}

export function SessionListStatus({ history }: { history: SessionHistory }) {
  const attention = history.counts["needs-you"];
  const { pending, apply } = history.stable;
  const groups = history.visibleGroups.length + history.hiddenCount;
  // Keep the first heading in place when an update brings the first alert.
  if (!attention && !pending && history.filter === "all") {
    if (!groups) return null;
    return (
      <div className="flex h-8 items-center px-2.5 text-xs text-muted-foreground max-sm:h-11 pointer-coarse:h-11">
        {groups} {groups === 1 ? "group" : "groups"}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      {(attention > 0 || history.filter !== "all") && (
        <Button
          variant="ghost"
          size="sm"
          className="text-xs text-warning"
          onClick={() => history.setFilter(history.filter === "all" ? "needs-you" : "all")}
        >
          {history.filter === "all" ? (
            `${attention} need${attention === 1 ? "s" : ""} you`
          ) : (
            <>
              {SESSION_FILTER_LABELS[history.filter]} <X />
            </>
          )}
        </Button>
      )}
      {pending > 0 && (
        <button
          type="button"
          data-testid="stable-order-pill"
          onClick={apply}
          className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-primary hover:bg-surface max-sm:min-h-11 max-sm:px-1.5 pointer-coarse:min-h-11"
        >
          <ArrowUp aria-hidden="true" size={12} />
          {pending}
          <span className="max-sm:sr-only"> updated</span>
        </button>
      )}
    </div>
  );
}
