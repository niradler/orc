import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { dialableHost } from "@orcai/core/dialable-host";
import { orcHome, userHome } from "@orcai/core/home";

// Settings that apply only to the process they are set for, so the server cannot honour them.
const PROCESS_SETTINGS =
  /^ORC_(RULES_ENABLED|GITHUB_TOKEN|SNAPSHOT_MAX_BYTES|SQLITE_VEC_PATH|PACKAGES_DIR|KB_PARSER_WORKER|RULE_ACTION|(TERMINALS|SSH|RUNNER|LAYER1|AGENT_MAX|AGENT_LOOP|KNOWLEDGE|SPEECH|TTS|MCP|OPENAI|GROQ|QWEN)_.+)$/;
const CALLER_ENV = [
  "ORC_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "ORC_AGENT",
  "CLAUDE_MODEL",
] as const;

type Json = Record<string, unknown>;

export interface BridgeTarget {
  url: string;
  secret: string;
  running: boolean;
  hello: Json;
}

function readJson(path: string): Json {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? (value as Json) : {};
  } catch {
    return {};
  }
}

function samePath(a: string, b: string) {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

function daemonRuns(port: number) {
  const record = readJson(join(orcHome(), "daemon.json"));
  if (typeof record.pid !== "number" || record.port !== port) return false;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function loopbackPort(base: string) {
  if (!URL.canParse(base)) return null;
  const { hostname, port } = new URL(base);
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname) ? Number(port) : null;
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function mcpOptions(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        mode: { type: "string" },
        include: { type: "string" },
        exclude: { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
      },
    });
    return positionals.length === 1 && positionals[0] === "mcp" ? values : null;
  } catch {
    return null;
  }
}

/** Where and how to reach the server, why this process must serve instead, or null for other commands. */
export function bridgeTarget(args: string[]): BridgeTarget | string | null {
  const options = mcpOptions(args);
  const { env } = process;
  if (!options) return null;
  const setting = Object.keys(env).find((name) => env[name] && PROCESS_SETTINGS.test(name));
  if (setting) return `${setting} is set for this process only.`;

  const globalPath = join(orcHome(), "config.json");
  const workspacePath = join(process.cwd(), ".orc", "config.json");
  const home = readJson(globalPath);
  const {
    api: _api,
    assistant: _assistant,
    assistant_state: _state,
    activeProject: workspaceProject,
    ...workspaceSettings
  } = samePath(globalPath, workspacePath) ? {} : readJson(workspacePath);
  if (Object.keys(workspaceSettings).length)
    return "This folder has its own settings in .orc/config.json.";

  const api = (home.api ?? {}) as Json;
  const secret = (env.ORC_API_SECRET ?? text(api.secret))?.trim();
  const installation = text(readJson(join(orcHome(), "identity", "identity.json")).id);
  const db =
    env.ORC_DB_PATH || text((home.db as Json | undefined)?.path) || join(orcHome(), "orc.db");
  if (!secret) return "No API secret is configured.";
  if (!installation) return "This ORC installation has no identity yet.";
  if (db === ":memory:") return "The database is in memory.";

  const host = options.host || env.ORC_API_HOST || text(api.host) || "127.0.0.1";
  const port = options.port || env.ORC_API_PORT || api.port || 7700;
  const configuredBase = env.ORC_API_BASE?.trim()
    .replace(/\/+$/, "")
    .replace(/\/api$/, "");
  const base = configuredBase || `http://${dialableHost(host)}:${port}`;
  const localPort = configuredBase ? loopbackPort(configuredBase) : Number(port);
  const caller: Json = {};
  for (const name of CALLER_ENV) if (env[name]) caller[name] = env[name];
  return {
    url: `${base.replace(/^http/, "ws")}/mcp/stdio/v1`,
    secret,
    running: localPort !== null && daemonRuns(localPort),
    hello: {
      installation,
      db: resolve(db.startsWith("~/") ? join(userHome(), db.slice(2)) : db),
      pid: process.pid,
      cwd: process.cwd(),
      active_project: env.ORC_ACTIVE_PROJECT ?? text(workspaceProject) ?? text(home.activeProject),
      mode: options.mode,
      include: options.include,
      exclude: options.exclude,
      env: caller,
    },
  };
}
