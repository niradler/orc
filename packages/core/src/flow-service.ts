import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changes } from "./changes.js";
import { FLOW_NAME_RE, type FlowDefinition, parseFlowDefinition } from "./flow.js";
import { BUILTIN_FLOW_SOURCES } from "./flows/builtin.js";
import { orcHome } from "./home.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FlowSource = "builtin" | "user" | "project";

export type FlowMeta = {
  name: string;
  description: string;
  source: FlowSource;
  path: string | null;
  version: number;
  entry: string;
  node_count: number;
  edge_count: number;
  /** The source this flow overrides, when it shadows one of the same name. */
  shadows: FlowSource | null;
};

export type FlowFull = FlowMeta & { definition: FlowDefinition };

export type ListFlowsOpts = {
  q?: string | undefined;
  source?: FlowSource | undefined;
  reload?: boolean | undefined;
  projectDir?: string | null | undefined;
};

export type BrokenFlow = { name: string; path: string; errors: string[] };

/** Distinguishes "already there" from "not valid" without string-matching a message. */
export class FlowConflictError extends Error {
  readonly shadows: FlowSource | null;
  constructor(message: string, shadows: FlowSource | null = null) {
    super(message);
    this.name = "FlowConflictError";
    this.shadows = shadows;
  }
}

export class FlowValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid flow definition:\n  ${errors.join("\n  ")}`);
    this.name = "FlowValidationError";
    this.errors = errors;
  }
}

// ---------------------------------------------------------------------------
// Directories
//
// Precedence mirrors config loading: builtin, then ~/.orc, then the project's
// ./.orc — a later source with the same name shadows the earlier one, so a repo
// can pin its own `orc-default` without touching the global install.
// ---------------------------------------------------------------------------

function userFlowsDir(): string {
  return join(orcHome(), "flows");
}

export function getUserFlowsDir(): string {
  return userFlowsDir();
}

export function getProjectFlowsDir(projectDir: string): string {
  return join(projectDir, ".orc", "flows");
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

type ScanResult = { flows: Map<string, FlowFull>; broken: BrokenFlow[] };

function flowFilePath(dir: string, name: string): string {
  return join(dir, name, "flow.json");
}

function scanDirectory(dir: string, source: FlowSource, into: ScanResult): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    const file = flowFilePath(dir, entry);
    try {
      if (!statSync(join(dir, entry)).isDirectory()) continue;
      if (!existsSync(file)) continue;
      const raw: unknown = JSON.parse(readFileSync(file, "utf-8"));
      const parsed = parseFlowDefinition(raw);
      if (!parsed.ok) {
        into.broken.push({ name: entry, path: file, errors: parsed.errors });
        continue;
      }
      if (parsed.definition.name !== entry) {
        into.broken.push({
          name: entry,
          path: file,
          errors: [
            `directory is "${entry}" but the definition is named "${parsed.definition.name}"`,
          ],
        });
        continue;
      }
      const shadowed = into.flows.get(parsed.definition.name);
      into.flows.set(
        parsed.definition.name,
        toFull(parsed.definition, source, file, shadowed?.source ?? null),
      );
    } catch (err) {
      into.broken.push({
        name: entry,
        path: file,
        errors: [err instanceof Error ? err.message : String(err)],
      });
    }
  }
}

function toFull(
  definition: FlowDefinition,
  source: FlowSource,
  path: string | null,
  shadows: FlowSource | null = null,
): FlowFull {
  return {
    name: definition.name,
    description: definition.description,
    source,
    path,
    version: definition.version,
    entry: definition.entry,
    node_count: Object.keys(definition.nodes).length,
    edge_count: definition.edges.length,
    shadows,
    definition,
  };
}

function scanAll(): ScanResult {
  const result: ScanResult = { flows: new Map(), broken: [] };

  for (const [name, raw] of Object.entries(BUILTIN_FLOW_SOURCES)) {
    const parsed = parseFlowDefinition(raw);
    if (!parsed.ok) {
      // A broken builtin is a bug in orc, not user error — surface it loudly
      // rather than silently shipping a flow nothing can run.
      result.broken.push({ name, path: "(builtin)", errors: parsed.errors });
      continue;
    }
    result.flows.set(name, toFull(parsed.definition, "builtin", null));
  }

  scanDirectory(userFlowsDir(), "user", result);
  return result;
}

// In-memory only, unlike the skills cache: flow definitions are small and are
// read on every flow start, and a stale on-disk cache silently running the
// wrong graph is a much worse failure than an extra directory scan.
let _cache: ScanResult | null = null;

function ensureCache(): ScanResult {
  if (!_cache) _cache = scanAll();
  return _cache;
}

export function reloadFlows(): void {
  _cache = null;
}

function scanFor(projectDir?: string | null): ScanResult {
  const base = ensureCache();
  if (!projectDir) return base;
  const result: ScanResult = { flows: new Map(base.flows), broken: [...base.broken] };
  scanDirectory(getProjectFlowsDir(projectDir), "project", result);
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function listFlows(opts?: ListFlowsOpts): FlowMeta[] {
  if (opts?.reload) reloadFlows();
  const cache = scanFor(opts?.projectDir);
  let flows = [...cache.flows.values()].map(({ definition: _definition, ...meta }) => meta);

  if (opts?.source) flows = flows.filter((f) => f.source === opts.source);
  if (opts?.q) {
    const q = opts.q.toLowerCase();
    flows = flows.filter(
      (f) => f.name.toLowerCase().includes(q) || f.description.toLowerCase().includes(q),
    );
  }
  return flows.sort((a, b) => a.name.localeCompare(b.name));
}

export function listBrokenFlows(projectDir?: string | null): BrokenFlow[] {
  return [...scanFor(projectDir).broken];
}

export function readFlow(name: string, projectDir?: string | null): FlowFull | null {
  return scanFor(projectDir).flows.get(name) ?? null;
}

export function flowExists(name: string, projectDir?: string | null): boolean {
  return scanFor(projectDir).flows.has(name);
}

export function createFlow(
  raw: unknown,
  opts?: { overwrite?: boolean; shadowBuiltin?: boolean },
): FlowFull {
  const parsed = parseFlowDefinition(raw);
  if (!parsed.ok) throw new FlowValidationError(parsed.errors);

  const definition = parsed.definition;
  if (!FLOW_NAME_RE.test(definition.name)) {
    throw new FlowValidationError([`name: invalid flow name "${definition.name}"`]);
  }

  const dir = join(userFlowsDir(), definition.name);
  const file = flowFilePath(userFlowsDir(), definition.name);
  if (existsSync(file) && !opts?.overwrite) {
    throw new FlowConflictError(`Flow already exists: ${definition.name}`, "user");
  }

  // Writing a user flow named after a builtin silently re-pipelines every task
  // that runs it — including orc-default. Require saying so on purpose.
  if (!existsSync(file) && definition.name in BUILTIN_FLOW_SOURCES && !opts?.shadowBuiltin) {
    throw new FlowConflictError(
      `"${definition.name}" is a built-in flow. Creating a user flow with that name would shadow it ` +
        "for every task that runs it — pass shadow_builtin to do that deliberately, or pick another name.",
      "builtin",
    );
  }

  const shadowedSource = ensureCache().flows.get(definition.name)?.source ?? null;

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(definition, null, 2)}\n`, "utf-8");
  reloadFlows();
  changes.publish("flows");

  return toFull(definition, "user", file, shadowedSource === "user" ? null : shadowedSource);
}

/**
 * Resolve what a task should actually run: an inline per-task graph wins over a
 * named flow, which wins over the configured default.
 */
export function resolveFlowForTask(opts: {
  flowOverride?: unknown;
  flowName?: string | null | undefined;
  defaultFlowName: string;
  projectDir?: string | null | undefined;
}): { definition: FlowDefinition; source: FlowSource | "task"; name: string } | { error: string } {
  if (opts.flowOverride !== undefined && opts.flowOverride !== null) {
    const parsed = parseFlowDefinition(opts.flowOverride);
    if (!parsed.ok) {
      return { error: `Invalid inline flow: ${parsed.errors.join("; ")}` };
    }
    return {
      definition: parsed.definition,
      source: "task",
      name: parsed.definition.name,
    };
  }

  const name = opts.flowName || opts.defaultFlowName;
  const flow = readFlow(name, opts.projectDir);
  if (!flow) {
    const retired = [
      "orc-plan-build-verify",
      "orc-fix-verify",
      "orc-supervisor",
      "orc-parallel-review",
      "orc-evidence-review",
    ].includes(name);
    return {
      error: `Flow not found: ${name}${retired ? ". This built-in was retired. Choose orc-default for development, orc-human-review for human sign-off, or orc-review-only for existing work; custom flows remain supported." : ""}`,
    };
  }
  return { definition: flow.definition, source: flow.source, name: flow.name };
}
