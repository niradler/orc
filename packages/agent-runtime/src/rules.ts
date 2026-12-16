import { configuredApiSecret, loadConfig, resolveApiBase } from "@orcai/core/config";
import type { RuleDecision, RuleEvent } from "@orcai/core/rules";
import { sessionExecHost } from "./execution-host.js";
import {
  openCodeMajorVersion,
  openCodeSessionEnv,
  resolveOpenCodePluginDir,
} from "./opencode-config.js";
import type { SessionOpts } from "./types.js";

export type SessionRuleGuard = {
  evaluate: (event: RuleEvent, validation?: boolean) => RuleDecision;
  evaluateCommand?: (event: RuleEvent) => RuleDecision;
  context: string;
  builtinActions?: boolean;
  humanWaitSeconds?: number;
};

/**
 * A protected workspace the selected backend cannot enforce. The session still
 * starts, but ORC reports that rules are advisory for it instead of failing closed.
 */
export type RuleGap = {
  backend: string;
  agent: string;
  /** Active policies that apply to the session folder. */
  policies: string[];
  reason: "no_blocking_pre_tool_hook" | "evaluation_unavailable";
  message: string;
};

function gapMessage(agent: string): string {
  return `${agent} has no ACP-level pre-tool hook in ORC, so active workspace rules cannot be enforced in this session. ORC still shows the agent's tool activity, but it cannot block or rewrite it. Use Claude when a session must be enforced.`;
}

export async function sessionRules(backend: string, opts: SessionOpts): Promise<SessionOpts> {
  if (opts.isolation) return opts;
  const config = loadConfig();
  if (!config.rules.enabled) return opts;
  const [{ getSqlite }, { RuleStore }] = await Promise.all([
    import("@orcai/db/client"),
    import("@orcai/db/rules"),
  ]);
  const store = new RuleStore(getSqlite());
  const agent =
    backend === "acp"
      ? (opts.acpAgent ?? opts.acpxAgent ?? backend)
      : backend === "claude-cli"
        ? "claude"
        : backend === "codex-cli"
          ? "codex"
          : backend;
  const matching = () =>
    store
      .active(opts.cwd)
      .filter((policy) =>
        policy.policy?.rules.some(
          (rule) =>
            rule.enabled &&
            (rule.scope.agents === "all" ||
              rule.scope.agents.includes(agent as "claude" | "cursor" | "gemini" | "codex")),
        ),
      );
  if (backend !== "claude") {
    let policies: ReturnType<typeof matching>;
    try {
      policies = matching();
    } catch (error) {
      const message = error instanceof Error ? error.message : "storage unavailable";
      // OpenCode has a verified interception path, so a storage failure must not
      // silently drop its plugin and permission baseline. Other backends keep
      // the advisory gap; Claude rethrows below.
      if (agent === "opencode")
        throw new Error(
          `ORC rules are enabled in this workspace, but the OpenCode session could not read them (${message}). Restore the ORC rule database, or disable rules to run without enforcement.`,
        );
      return {
        ...opts,
        ruleGap: {
          backend,
          agent,
          policies: [],
          reason: "evaluation_unavailable",
          message: `ORC could not read the workspace rules (${message}), so this session runs without rule enforcement.`,
        },
      };
    }
    if (!policies.length && agent !== "opencode") return opts;
    if (
      backend === "codex-cli" &&
      policies.every((policy) =>
        policy.policy?.rules.every(
          (rule) =>
            !rule.enabled ||
            (rule.scope.agents !== "all" && !rule.scope.agents.includes("codex")) ||
            (rule.scope.events.every((event) => event.startsWith("runtime:")) &&
              rule.target.type === "ask_user"),
        ),
      )
    )
      return { ...opts, interactive: true };
    if (agent === "opencode") {
      const pluginDir = policies.length ? resolveOpenCodePluginDir() : undefined;
      const configured = config.agent_loop.acp_commands?.opencode;
      const openCodeMajor = await openCodeMajorVersion(
        sessionExecHost(opts),
        configured
          ? [configured.command, ...configured.args]
          : [opts.providerExecutable ?? "opencode", "acp"],
        opts.env,
      );
      return {
        ...opts,
        env: openCodeSessionEnv({
          policies: policies.map((policy) => policy.id),
          pluginDir,
          remote: sessionExecHost(opts).kind !== "local",
          dbPath: store.db.filename,
          apiBase: resolveApiBase(config),
          apiSecret: configuredApiSecret(config.api.secret),
          existingEnv: opts.env,
          openCodeMajor,
        }),
      };
    }
    return {
      ...opts,
      ruleGap: {
        backend,
        agent,
        policies: policies.map((policy) => policy.id),
        reason: "no_blocking_pre_tool_hook",
        message: `Workspace rules are active here, but ${gapMessage(agent)}`,
      },
    };
  }
  const policies = matching();
  return {
    ...opts,
    ruleGuard: {
      humanWaitSeconds: Math.max(
        0,
        ...policies.flatMap(
          (policy) =>
            policy.policy?.rules.map((rule) =>
              rule.enabled && rule.target.type === "ask_user" ? rule.target.expires_in_seconds : 0,
            ) ?? [],
        ),
      ),
      builtinActions: opts.ruleBuiltinActions !== false,
      context: `ORC rules active: ${policies.map((p) => p.id).join(", ")}. Pre-tool rules apply regardless of automatic permissions.`,
      evaluate: (event, validation) =>
        store.evaluate({ ...event, cwd: opts.cwd }, true, validation),
      evaluateCommand: (event) => store.evaluateCommand({ ...event, cwd: opts.cwd }),
    },
  };
}
