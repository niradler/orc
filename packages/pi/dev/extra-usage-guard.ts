import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PREFIX = "anthropic-ratelimit-unified-";
const configured = Number(process.env.PI_EXTRA_USAGE_MAX_UTILIZATION);
const MAX_UTILIZATION = Number.isFinite(configured) && configured > 0 ? configured : 0.98;

export function guardFile(env: Record<string, string | undefined> = process.env): string {
  return (
    env.PI_EXTRA_USAGE_GUARD_FILE ??
    join(env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "extra-usage-block.json")
  );
}

export function exhaustedUntil(headers: Record<string, string | undefined>): number | undefined {
  if (headers[`${PREFIX}status`] === "rejected")
    return Number(headers[`${PREFIX}reset`] ?? 0) * 1000 || Date.now() + 3_600_000;
  for (const [name, value] of Object.entries(headers)) {
    const window = name.match(/^anthropic-ratelimit-unified-(.+)-utilization$/)?.[1];
    if (
      !window ||
      window.startsWith("overage") ||
      window.endsWith("_oi") ||
      Number(value) < MAX_UTILIZATION
    )
      continue;
    return Number(headers[`${PREFIX}${window}-reset`] ?? 0) * 1000 || Date.now() + 3_600_000;
  }
  return undefined;
}

export function blockedUntil(file = guardFile()): number | undefined {
  try {
    const until = Number(JSON.parse(readFileSync(file, "utf8")).until);
    return until > Date.now() ? until : undefined;
  } catch {
    return undefined;
  }
}

function message(until: number): string {
  return `Claude plan quota is exhausted until ${new Date(until).toLocaleString()}; pi refuses to run on extra usage.`;
}

export default function extraUsageGuard(pi: ExtensionAPI): void {
  pi.on("after_provider_response", (event, ctx) => {
    const until = exhaustedUntil(event.headers as Record<string, string | undefined>);
    if (until === undefined) return;
    ctx.abort();
    process.stderr.write(`pi: ${message(until)}\n`);
    const file = guardFile();
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ until }));
    } catch {}
  });

  pi.on("input", (event) => {
    if (event.source === "extension") return { action: "continue" as const };
    const until = blockedUntil();
    if (until === undefined) return { action: "continue" as const };
    process.stderr.write(`pi: ${message(until)}\n`);
    return { action: "handled" as const };
  });
}
