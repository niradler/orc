import type { UsageQuota } from "@orcai/core/usage";
import { ChevronDown } from "lucide-react";
import { HelpPopover } from "@/components/HelpPopover";
import { cn } from "@/lib/utils";

const providerNames = { codex: "Codex", claude: "Claude", alibaba: "Alibaba Cloud" };
type QuotaWindow = UsageQuota["windows"][number];

function resetLabel(reset: string | null): string {
  if (!reset) return "Reset unknown";
  const minutes = Math.ceil((new Date(reset).getTime() - Date.now()) / 60_000);
  if (minutes <= 0) return "Reset due";
  if (minutes < 60) return `Resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Resets in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `Resets in ${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
}

function shortLabel(label: string): string {
  return label.replace(/ (window|token plan)$/, "");
}

function QuotaMeter({
  window,
  provider,
  compact = false,
}: {
  window: QuotaWindow;
  provider: string;
  compact?: boolean;
}) {
  const used = Number(window.used_percent.toFixed(2));
  const remaining = Number((100 - used).toFixed(2));
  let tone = "bg-foreground";
  if (used >= 100) tone = "bg-error";
  else if (used >= 70) tone = "bg-warning";
  return (
    <div className={cn("min-w-0 space-y-1.5", compact && "py-2")}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="break-words text-xs text-muted-foreground">
          {shortLabel(window.label)}
        </span>
        {compact && <span className="text-xs tabular-nums">{used}% used</span>}
      </div>
      {!compact && (
        <p className="text-xl leading-none tabular-nums">
          {used}
          <span className="ml-0.5 text-xs text-muted-foreground">% used</span>
        </p>
      )}
      <div
        role="progressbar"
        aria-label={`${provider} ${window.label} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        aria-valuetext={`${used}% used, ${remaining}% remaining`}
        className="h-2 overflow-hidden rounded-sm bg-muted"
      >
        <div className={cn("h-full", tone)} style={{ width: `${used}%` }} />
      </div>
      <div className="space-y-0.5 text-xs text-muted-foreground">
        <p className={used >= 100 ? "text-error" : undefined}>
          {used >= 100 ? "Limit reached" : `${remaining}% left`}
        </p>
        <time
          dateTime={window.resets_at ?? undefined}
          title={window.resets_at ? new Date(window.resets_at).toLocaleString() : undefined}
          className="block"
        >
          {resetLabel(window.resets_at)}
        </time>
      </div>
    </div>
  );
}

function UsageCredits({ window }: { window: QuotaWindow }) {
  const { credits } = window;
  const used = Number(window.used_percent.toFixed(2));
  let amount = `${used}% used`;
  if (credits) {
    const money = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: credits.currency,
      minimumFractionDigits: credits.decimal_places,
      maximumFractionDigits: credits.decimal_places,
    });
    amount = `${money.format(credits.used)} of ${money.format(credits.limit)}`;
  }
  return (
    <div className="space-y-1.5 text-xs" data-testid="usage-credits">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span>Usage credits</span>
        <span className="tabular-nums text-muted-foreground">{amount}</span>
      </div>
      <div
        role="progressbar"
        aria-label="Claude usage credits used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        aria-valuetext={amount}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full", used >= 100 ? "bg-error" : "bg-series-1")}
          style={{ width: `${used}%` }}
        />
      </div>
      {used >= 100 && <p className="text-error">Limit reached</p>}
    </div>
  );
}

function AccountQuota({ account, stale }: { account: UsageQuota; stale: boolean }) {
  const credits =
    account.provider === "claude"
      ? account.windows.find((window) => window.label === "Monthly extra usage")
      : undefined;
  const allowances = account.windows.filter((window) => window !== credits);
  const primary = allowances.filter((window) => !window.label.includes(" · "));
  const main = primary.length ? primary : allowances;
  const secondary = allowances.filter((window) => !main.includes(window));
  const name = providerNames[account.provider];
  let status = "Unavailable";
  if (account.status === "available") status = stale ? "Last reading" : "Available";
  else if (account.status === "signed_out") status = "Sign in required";
  const columns = ["grid-cols-1", "grid-cols-1", "grid-cols-2"][main.length] ?? "grid-cols-3";
  return (
    <article
      data-testid={`usage-quota-${account.provider_id ?? account.provider}`}
      className="flex min-w-0 flex-col gap-3 py-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <h4 className="min-w-0 break-words text-sm font-medium">
          {name}
          {account.provider_id && account.provider_id !== account.provider && account.name
            ? ` · ${account.name}`
            : ""}
        </h4>
        <span
          className={cn(
            "text-xs text-muted-foreground",
            account.status === "signed_out" && "text-warning",
          )}
        >
          {status}
        </span>
      </div>
      {account.status === "available" ? (
        <div data-testid="usage-primary-quotas" className={cn("grid gap-3", columns)}>
          {main.map((window) => (
            <QuotaMeter key={window.label} window={window} provider={name} />
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {account.message ?? "Quota data is unavailable."}
        </p>
      )}
      {credits && account.status === "available" && <UsageCredits window={credits} />}
      {secondary.length > 0 && account.status === "available" && (
        <details className="group" data-testid="usage-quota-details">
          <summary className="flex min-h-11 cursor-pointer items-center gap-1 text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring sm:min-h-8">
            <ChevronDown
              aria-hidden="true"
              size={12}
              className="-rotate-90 transition-transform group-open:rotate-0"
            />
            {secondary.length} model {secondary.length === 1 ? "limit" : "limits"}
          </summary>
          <div className="divide-y divide-border/60">
            {secondary.map((window) => (
              <QuotaMeter key={window.label} window={window} provider={name} compact />
            ))}
          </div>
        </details>
      )}
      <p className="mt-auto text-xs text-muted-foreground">
        Checked{" "}
        <time dateTime={account.checked_at} title={new Date(account.checked_at).toLocaleString()}>
          {new Date(account.checked_at).toLocaleTimeString(undefined, {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
      </p>
    </article>
  );
}

export function UsageQuotaOverview({
  accounts,
  loading,
  error,
}: {
  accounts: UsageQuota[];
  loading: boolean;
  error: boolean;
}) {
  const available = accounts.filter((account) => account.status === "available").length;
  const exhausted = accounts
    .flatMap((account) => account.windows)
    .filter((window) => window.used_percent >= 100).length;
  let status = `${available}/${accounts.length} available${exhausted ? ` · ${exhausted} ${exhausted === 1 ? "limit" : "limits"} reached` : ""}${accounts.some((account) => account.status === "signed_out") ? " · sign-in needed" : ""}`;
  if (loading) status = "Loading…";
  else if (error) status = "Refresh unavailable";
  return (
    <section
      aria-labelledby="usage-quotas-title"
      data-testid="usage-quotas"
      className="@container border-y border-border py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex items-center gap-1">
          <h3 id="usage-quotas-title" className="text-sm font-medium">
            Account quotas
          </h3>
          <HelpPopover label="account quotas" testId="usage-quotas-help">
            Current allowances from CLI accounts on the API host, independent of the activity
            filters below. Each bar shows the percentage used, with remaining capacity and a reset
            countdown. Credentials stay on the server.
          </HelpPopover>
        </div>
        <span data-testid="usage-quotas-status" className="text-xs text-muted-foreground">
          {status}
        </span>
      </div>
      {loading && (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          Loading account quotas…
        </p>
      )}
      {error && (
        <p role="alert" className="py-2 text-xs text-error">
          {accounts.length
            ? "Could not refresh quotas. Showing the last readings below."
            : "Account quotas could not be loaded. Use Refresh to retry."}
        </p>
      )}
      <div className="grid divide-y divide-border @xl:grid-cols-2 @xl:gap-x-6 @xl:divide-y-0 @3xl:grid-cols-3">
        {accounts.map((account) => (
          <AccountQuota
            key={account.provider_id ?? account.provider}
            account={account}
            stale={error}
          />
        ))}
      </div>
      {!loading && !error && !accounts.length && (
        <p className="py-3 text-sm text-muted-foreground">
          No supported local account logins were found.
        </p>
      )}
    </section>
  );
}
