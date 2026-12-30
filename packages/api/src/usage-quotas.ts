import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { localAgentBinary } from "@orcai/core/config";
import { userHome } from "@orcai/core/home";
import {
  expandAgentHome,
  providerConfiguredHome,
  providerProcessEnvironment,
  storedProviderProfiles,
} from "@orcai/core/provider-service";
import type { UsageQuota } from "@orcai/core/usage";
import { z } from "zod";

const Percent = z.number().finite().min(0).max(100);
const CodexWindow = z.object({
  used_percent: Percent.nullish(),
  limit_window_seconds: z.number().positive().nullish(),
  reset_at: z.number().nonnegative().nullable().optional(),
});
const CodexLimits = z.object({
  primary_window: CodexWindow.nullish(),
  secondary_window: CodexWindow.nullish(),
});
const CodexResponse = z.object({
  rate_limit: CodexLimits.nullish(),
  additional_rate_limits: z
    .array(
      z.object({
        limit_name: z.string().max(200).nullish(),
        metered_feature: z.string().max(200).nullish(),
        rate_limit: CodexLimits.nullish(),
      }),
    )
    .nullish(),
});
const ClaudeWindow = z.object({
  utilization: Percent.nullish(),
  resets_at: z.string().datetime({ offset: true }).nullish(),
});
const ClaudeResponse = z.object({
  five_hour: ClaudeWindow.nullish(),
  seven_day: ClaudeWindow.nullish(),
  seven_day_opus: ClaudeWindow.nullish(),
  seven_day_sonnet: ClaudeWindow.nullish(),
  model_scoped: z
    .array(ClaudeWindow.extend({ display_name: z.string().min(1).max(200) }))
    .nullish(),
  limits: z
    .array(
      z.object({
        kind: z.string(),
        percent: Percent.nullish(),
        resets_at: z.string().datetime({ offset: true }).nullish(),
        scope: z
          .object({ model: z.object({ display_name: z.string().min(1).max(200) }).nullish() })
          .nullish(),
      }),
    )
    .nullish(),
  extra_usage: z
    .object({
      is_enabled: z.boolean(),
      utilization: z.number().finite().nonnegative().nullish(),
      used_credits: z.number().finite().nonnegative().nullish(),
      currency: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{3}$/)
        .nullish()
        .catch(null),
      decimal_places: z.number().int().min(0).max(6).nullish().catch(null),
      monthly_limit: z.number().finite().nonnegative().nullish(),
    })
    .nullish(),
});
const CodexCredentials = z.object({
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1).optional(),
  }),
});
const ClaudeCredentials = z.object({ claudeAiOauth: z.object({ accessToken: z.string().min(1) }) });
const AlibabaResponse = z
  .object({
    hasQuotaData: z.boolean().optional(),
  })
  .catchall(z.unknown());

type QuotaProcess = { exitCode: number; stdout: string; stderr: string };

type QuotaCommandOptions = { env?: Record<string, string>; timeoutMs?: number };

type ClaudeRenewals = Map<string, { retryAt: number; finished: Promise<void> }>;

type QuotaDependencies = {
  read: (path: string) => Promise<string>;
  fetch: (url: string, options: RequestInit) => Promise<Response>;
  home: string;
  codexHome?: string | undefined;
  claudeHome?: string | undefined;
  claudeSecureStorageHome?: string | undefined;
  platform?: NodeJS.Platform;
  run?: (command: string, args: string[], options?: QuotaCommandOptions) => Promise<QuotaProcess>;
};

function resetTime(seconds: number | null | undefined): string | null {
  if (seconds == null || seconds <= 0) return null;
  return isoTime(seconds * 1000);
}

function isoTime(milliseconds: number | null | undefined): string | null {
  if (milliseconds == null || milliseconds <= 0) return null;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function decodeCodexQuota(body: unknown): UsageQuota["windows"] {
  const response = CodexResponse.parse(body);
  const groups = [
    { name: "", limits: response.rate_limit },
    ...(response.additional_rate_limits ?? []).flatMap((limit) => {
      const name = limit.limit_name || limit.metered_feature;
      return name ? [{ name, limits: limit.rate_limit }] : [];
    }),
  ];
  return groups.flatMap(({ name, limits }) =>
    [limits?.primary_window, limits?.secondary_window].flatMap((window, index) => {
      if (window?.used_percent == null) return [];
      let label = index === 0 ? "Primary window" : "Secondary window";
      if (window.limit_window_seconds) {
        const hours = window.limit_window_seconds / 3600;
        label = hours >= 24 ? `${hours / 24}-day window` : `${hours}-hour window`;
      }
      return [
        {
          label: name ? `${name} · ${label}` : label,
          used_percent: window.used_percent,
          resets_at: resetTime(window.reset_at),
        },
      ];
    }),
  );
}

export function decodeClaudeQuota(body: unknown): UsageQuota["windows"] {
  const limits = ClaudeResponse.parse(body);
  const labels = {
    five_hour: "5-hour window",
    seven_day: "7-day window",
    seven_day_opus: "Opus · 7 days",
    seven_day_sonnet: "Sonnet · 7 days",
  };
  const windows: UsageQuota["windows"] = (Object.keys(labels) as (keyof typeof labels)[]).flatMap(
    (key) => {
      const window = limits[key];
      return window?.utilization != null
        ? [
            {
              label: labels[key],
              used_percent: window.utilization,
              resets_at: window.resets_at ? new Date(window.resets_at).toISOString() : null,
            },
          ]
        : [];
    },
  );
  for (const window of limits.model_scoped ?? []) {
    if (window.utilization == null) continue;
    windows.push({
      label: `${window.display_name} · 7 days`,
      used_percent: window.utilization,
      resets_at: window.resets_at ? new Date(window.resets_at).toISOString() : null,
    });
  }
  for (const window of limits.limits ?? []) {
    if (window.percent == null) continue;
    const model = window.scope?.model?.display_name;
    const label = model
      ? `${model} · 7 days`
      : window.kind === "session"
        ? labels.five_hour
        : window.kind === "weekly_all"
          ? labels.seven_day
          : null;
    if (!label) continue;
    windows.push({
      label,
      used_percent: window.percent,
      resets_at: window.resets_at ? new Date(window.resets_at).toISOString() : null,
    });
  }
  const extra = limits.extra_usage;
  if (extra?.is_enabled && extra.monthly_limit !== 0 && extra.monthly_limit !== null) {
    const used =
      extra.monthly_limit && extra.used_credits != null
        ? (extra.used_credits / extra.monthly_limit) * 100
        : extra.utilization;
    if (used != null)
      windows.push({
        label: "Monthly extra usage",
        ...(extra.monthly_limit &&
        extra.used_credits != null &&
        extra.currency &&
        extra.decimal_places != null
          ? {
              credits: {
                used: extra.used_credits / 10 ** extra.decimal_places,
                limit: extra.monthly_limit / 10 ** extra.decimal_places,
                currency: extra.currency,
                decimal_places: extra.decimal_places,
              },
            }
          : {}),
        used_percent: Math.min(100, used),
        resets_at: null,
      });
  }
  return [...new Map(windows.map((window) => [window.label, window])).values()];
}

export function decodeAlibabaQuota(body: unknown): UsageQuota["windows"] {
  const quota = AlibabaResponse.parse(body);
  if (quota.hasQuotaData === false) return [];
  const durationHours: Record<string, number> = { Hour: 1, Day: 24, Week: 168, Month: 720 };
  return Object.entries(quota)
    .flatMap(([key, value]) => {
      const match = /^per([1-9]\d*)(Hour|Day|Week|Month)Percentage$/.exec(key);
      if (!match || value == null) return [];
      const ratio = z.number().finite().nonnegative().parse(value);
      const amount = Number(match[1]);
      const unit = match[2] as string;
      const reset = quota[key.replace(/Percentage$/, "ResetTime")];
      return [
        {
          hours: amount * (durationHours[unit] ?? 1),
          label:
            amount === 1 && unit === "Month"
              ? "Monthly token plan"
              : `${amount}-${unit.toLowerCase()} token plan`,
          used_percent: Math.round(Math.min(100, ratio * 100) * 100) / 100,
          resets_at: typeof reset === "number" ? isoTime(reset) : null,
        },
      ];
    })
    .sort((left, right) => left.hours - right.hours)
    .map(({ hours: _, ...window }) => window);
}

function jsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index;
  }
  return -1;
}

export function parseAlibabaOutput(stdout: string): unknown {
  for (let start = stdout.indexOf("{"); start !== -1; start = stdout.indexOf("{", start + 1)) {
    const end = jsonObjectEnd(stdout, start);
    if (end === -1) continue;
    try {
      const value: unknown = JSON.parse(stdout.slice(start, end + 1));
      if (value && typeof value === "object" && "hasQuotaData" in value) return value;
    } catch {}
  }
  return null;
}

export type QuotaTarget = {
  provider: UsageQuota["provider"];
  providerId?: string | undefined;
  name?: string | undefined;
  home?: string | undefined;
};

function quotaResult(target: QuotaTarget): UsageQuota {
  return {
    provider: target.provider,
    ...(target.providerId ? { provider_id: target.providerId } : {}),
    ...(target.name ? { name: target.name } : {}),
    status: "unavailable",
    message: null,
    checked_at: new Date().toISOString(),
    windows: [],
  };
}

async function readAlibabaQuota(
  dependencies: QuotaDependencies,
  result: UsageQuota,
): Promise<UsageQuota> {
  try {
    const run = dependencies.run;
    if (!run) return { ...result, message: "Alibaba Cloud quota reader is not configured." };
    const { exitCode, stdout, stderr } = await run("bl", [
      "usage",
      "token-plan",
      "--output",
      "json",
    ]);
    if (exitCode !== 0) {
      const signedOut =
        /\b(auth(?:entication|orization)?|login|credentials?|unauthori[sz]ed)\b|AUTH_REQUIRED|(?:invalid|expired) token/i.test(
          `${stdout}\n${stderr}`,
        );
      return {
        ...result,
        ...(signedOut ? { status: "signed_out" as const } : {}),
        message:
          "Alibaba Cloud quota could not be read with the Bailian CLI (bl). Sign in with `bl auth login` on the API host.",
      };
    }
    const body = parseAlibabaOutput(stdout);
    const windows = body ? decodeAlibabaQuota(body) : [];
    if (!windows.length)
      return { ...result, message: "This account does not report an Alibaba Cloud token plan." };
    return { ...result, status: "available", windows };
  } catch {
    return { ...result, message: "Alibaba Cloud quota data could not be read. Try again later." };
  }
}

async function readClaudeAccessToken(
  dependencies: QuotaDependencies,
  directory: string | undefined,
): Promise<string> {
  const home = directory ?? dependencies.claudeHome ?? join(dependencies.home, ".claude");
  try {
    const raw = await dependencies.read(join(home, ".credentials.json"));
    return ClaudeCredentials.parse(JSON.parse(raw)).claudeAiOauth.accessToken;
  } catch (error) {
    if (dependencies.platform !== "darwin" || !dependencies.run) throw error;
  }
  // Claude scopes its Keychain service to the configured directory when one is set.
  const secureHome = directory ?? dependencies.claudeSecureStorageHome ?? dependencies.claudeHome;
  const suffix = secureHome
    ? `-${createHash("sha256").update(secureHome.normalize("NFC")).digest("hex").slice(0, 8)}`
    : "";
  const { exitCode, stdout } = await dependencies.run("/usr/bin/security", [
    "find-generic-password",
    "-a",
    userInfo().username,
    "-s",
    `Claude Code-credentials${suffix}`,
    "-w",
  ]);
  if (exitCode !== 0) throw new Error("Claude Keychain login not found");
  return ClaudeCredentials.parse(JSON.parse(stdout)).claudeAiOauth.accessToken;
}

async function renewClaudeAccessToken(
  dependencies: QuotaDependencies,
  directory: string | undefined,
): Promise<void> {
  try {
    await dependencies.run?.(
      "claude",
      ["-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""],
      {
        timeoutMs: 30_000,
        ...(directory
          ? { env: { CLAUDE_CONFIG_DIR: directory, CLAUDE_SECURESTORAGE_CONFIG_DIR: directory } }
          : {}),
      },
    );
  } catch {
    // The CLI can time out after saving credentials. The caller checks the store.
  }
}

async function readQuota(
  dependencies: QuotaDependencies,
  target: QuotaTarget,
  renewals: ClaudeRenewals,
): Promise<UsageQuota> {
  const result = quotaResult(target);
  if (target.provider === "alibaba") return readAlibabaQuota(dependencies, result);
  let headers: Record<string, string>;
  try {
    if (target.provider === "codex") {
      const raw = await dependencies.read(
        join(
          target.home ?? dependencies.codexHome ?? join(dependencies.home, ".codex"),
          "auth.json",
        ),
      );
      const { tokens } = CodexCredentials.parse(JSON.parse(raw));
      headers = { Authorization: `Bearer ${tokens.access_token}` };
      if (tokens.account_id) headers["ChatGPT-Account-Id"] = tokens.account_id;
    } else {
      const token = await readClaudeAccessToken(dependencies, target.home);
      headers = {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      };
    }
  } catch {
    return {
      ...result,
      status: "signed_out",
      message: "No readable subscription login. Sign in with this provider’s CLI on the API host.",
    };
  }
  try {
    const url =
      target.provider === "codex"
        ? "https://chatgpt.com/backend-api/wham/usage"
        : "https://api.anthropic.com/api/oauth/usage";
    const request = () =>
      dependencies.fetch(url, {
        headers: { Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
    let response = await request();
    if (response.status === 401 && target.provider === "claude") {
      const key = target.home ?? "";
      let renewal = renewals.get(key);
      if (!renewal || renewal.retryAt <= Date.now()) {
        renewal = {
          retryAt: Date.now() + 15 * 60_000,
          finished: renewClaudeAccessToken(dependencies, target.home),
        };
        renewals.set(key, renewal);
      }
      await renewal.finished;
      // A different account can occupy the same directory during the cooldown.
      const token = await readClaudeAccessToken(dependencies, target.home).catch(() => null);
      if (token && headers.Authorization !== `Bearer ${token}`) {
        headers.Authorization = `Bearer ${token}`;
        response = await request();
      }
    }
    if (!response.ok) {
      const message =
        response.status === 401 || response.status === 403
          ? "Account access expired or quota access is denied. Sign in again with the provider’s CLI."
          : "Provider quota service is unavailable. Try again later.";
      return {
        ...result,
        ...(response.status === 401 ? { status: "signed_out" as const } : {}),
        message,
      };
    }
    const body: unknown = await response.json();
    const windows = target.provider === "codex" ? decodeCodexQuota(body) : decodeClaudeQuota(body);
    if (!windows.length)
      return { ...result, message: "This account does not expose quota windows." };
    return { ...result, status: "available", windows };
  } catch {
    return { ...result, message: "Provider quota data could not be read. Try again later." };
  }
}

export function createTargetQuotaReader(
  dependencies: QuotaDependencies,
  targets: () => QuotaTarget[],
): (refresh?: boolean) => Promise<UsageQuota[]> {
  let snapshot: { key: string; expires: number; accounts: UsageQuota[] } | undefined;
  let pending: { key: string; promise: Promise<UsageQuota[]> } | undefined;
  const renewals: ClaudeRenewals = new Map();
  return async (refresh = false) => {
    const list = targets();
    const key = JSON.stringify(
      list.map((target) => [
        target.provider,
        target.providerId ?? "",
        target.home ?? "",
        target.name ?? "",
      ]),
    );
    if (pending?.key === key) return pending.promise;
    if (!refresh && snapshot?.key === key && snapshot.expires > Date.now())
      return snapshot.accounts;
    if (refresh) renewals.clear();
    const promise = Promise.all(list.map((target) => readQuota(dependencies, target, renewals)))
      .then((accounts) => {
        snapshot = { key, accounts, expires: Date.now() + 60_000 };
        return accounts;
      })
      .finally(() => {
        if (pending?.key === key) pending = undefined;
      });
    pending = { key, promise };
    return promise;
  };
}

export function createQuotaReader(dependencies: QuotaDependencies): () => Promise<UsageQuota[]> {
  return createTargetQuotaReader(dependencies, () => [
    { provider: "codex" },
    { provider: "claude" },
  ]);
}

function configuredTargets(): QuotaTarget[] {
  const targets: QuotaTarget[] = storedProviderProfiles()
    .filter((profile) => profile.agent === "claude" || profile.agent === "codex")
    .map((profile) => ({
      provider: profile.agent as QuotaTarget["provider"],
      providerId: profile.id,
      name: profile.name,
      home: providerConfiguredHome(profile),
    }));
  if (Bun.which("bl", { PATH: process.env.PATH ?? "" })) targets.push({ provider: "alibaba" });
  return targets;
}

export async function runQuotaCommand(
  command: string,
  args: string[],
  { env, timeoutMs = 8000 }: QuotaCommandOptions = {},
): Promise<QuotaProcess> {
  const signal = AbortSignal.timeout(timeoutMs);
  const child = Bun.spawn([localAgentBinary(command) ?? command, ...args], {
    env: providerProcessEnvironment(env),
    stdout: "pipe",
    stderr: "pipe",
    signal,
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.race([
    Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]),
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    ),
  ]);
  return { exitCode, stdout, stderr };
}

export const readUsageQuotas = createTargetQuotaReader(
  {
    read: (path) => readFile(path, "utf8"),
    fetch: globalThis.fetch,
    home: userHome(),
    codexHome: expandAgentHome(process.env.CODEX_HOME),
    claudeHome: expandAgentHome(process.env.CLAUDE_CONFIG_DIR),
    claudeSecureStorageHome: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
    platform: process.platform,
    run: runQuotaCommand,
  },
  configuredTargets,
);
