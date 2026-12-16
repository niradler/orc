import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type ApiConfig = { host?: string; port?: number; secret?: string };

function home(): string {
  return (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();
}

function orcHome(): string {
  return process.env.ORC_HOME?.trim() || join(home(), ".orc");
}

function readApi(): ApiConfig {
  const path = join(orcHome(), "config.json");
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { api?: ApiConfig };
    return raw.api ?? {};
  } catch {
    return {};
  }
}

function dialableHost(host: string | undefined): string {
  const target = !host || ["0.0.0.0", "::", "[::]", ""].includes(host) ? "127.0.0.1" : host;
  return target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
}

/** Origin of the local ORC API, without a trailing slash or `/api`. */
export function resolveApiBase(): string {
  const env = process.env.ORC_API_BASE?.trim();
  if (env) return env.replace(/\/+$/, "").replace(/\/api$/, "");
  const api = readApi();
  const port = process.env.ORC_API_PORT ? Number(process.env.ORC_API_PORT) : (api.port ?? 7700);
  const host = process.env.ORC_API_HOST || api.host;
  return `http://${dialableHost(host)}:${port}`;
}

/** Bearer secret for the ORC API, if one is configured locally. */
export function resolveApiSecret(): string | undefined {
  const env = process.env.ORC_API_SECRET;
  if (env !== undefined) return env;
  return readApi().secret;
}
