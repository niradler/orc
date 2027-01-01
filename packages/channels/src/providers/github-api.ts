import { ValidationError } from "@orcai/core/errors";
import { ProviderFailure, retryAfterSeconds } from "./base.js";

export const GITHUB_API = "https://api.github.com";
export const threadNumber = /^[1-9][0-9]{0,15}$/;
export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function rateLimit({ status, headers }: Response): ProviderFailure | undefined {
  const spent = headers.get("x-ratelimit-remaining") === "0";
  if (status !== 429 && !(status === 403 && (spent || headers.has("retry-after"))))
    return undefined;
  const reset = Number(headers.get("x-ratelimit-reset") || Number.NaN);
  const wait = Math.max(0, Math.ceil(reset - Date.now() / 1000));
  return new ProviderFailure("rate_limited", false, undefined, {
    retryAfter: retryAfterSeconds(headers) ?? (spent && Number.isFinite(wait) ? wait : undefined),
  });
}

export function githubRequest(rawToken: string | undefined, apiBase = GITHUB_API) {
  const token = rawToken?.trim();
  if (!token) throw new ValidationError("Missing GitHub token");
  return async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<unknown> => {
    let result: Response;
    try {
      result = await fetch(apiBase + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "orc",
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ProviderFailure("network_or_timeout", method === "POST");
    }
    if (!result.ok)
      throw (
        rateLimit(result) ??
        new ProviderFailure(`http_${result.status}_code_0`, result.status >= 500)
      );
    return result.status === 204 ? {} : result.json().catch(() => null);
  };
}
