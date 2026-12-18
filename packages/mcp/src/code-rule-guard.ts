import { loadConfig } from "@orcai/core/config";
import { ForbiddenError } from "@orcai/core/errors";
import { runHumanRuleActions } from "@orcai/core/human-request-client";
import { readRegistrations } from "@orcai/core/live-session";
import { RULE_EVENT_ADAPTERS, type RuleHookBackend } from "@orcai/core/rule-events";
import { matchesRuleFilter } from "@orcai/core/rule-filters";
import type { RuleDecision, RuleEvent } from "@orcai/core/rule-types";
import { getSqlite } from "@orcai/db/client";
import { RuleStore } from "@orcai/db/rules";

export function checkNestedTool(
  sessionId: string | null | undefined,
  name: string,
  input: Record<string, unknown>,
) {
  if (!loadConfig().rules.enabled) return;
  const db = getSqlite();
  const store = new RuleStore(db);
  const policies = store.active();
  if (!policies.length) return;
  const tool = `mcp__orc__${name}`;
  // Only the transport supplies the caller. Script arguments describe the target.
  const stored = sessionId
    ? db
        .query<{ cwd: string; backend: string }, [string, string, string]>(
          `SELECT json_extract(data, '$.cwd') cwd, coalesce(json_extract(data, '$.config.agent'), json_extract(data, '$.backend')) backend
     FROM chat_threads WHERE id = ?
     UNION ALL SELECT cwd, backend FROM gateway_sessions WHERE id = ? OR runtime_session_id = ? LIMIT 1`,
        )
        .get(sessionId, sessionId, sessionId)
    : undefined;
  const caller =
    stored || (sessionId ? readRegistrations().find((r) => r.externalId === sessionId) : undefined);
  if (!sessionId || !caller?.cwd || !caller.backend) {
    // An unbound client can still run targets we can rule out using the tool
    // and its arguments alone. Caller-dependent filters need the native hook.
    const needsCaller = policies.some(({ policy }) =>
      policy?.rules.some((rule) => {
        if (
          !rule.enabled ||
          !["ask_user", "block", "script", "rewrite_command"].includes(rule.target.type)
        )
          return false;
        if (
          !rule.scope.events.some(
            (e) =>
              e === "pre_tool" || e === "runtime:permission_request" || e.startsWith("native:"),
          )
        )
          return false;
        if (
          rule.filter.conditions.some(
            ({ predicate }) => predicate.field !== "tool" && !predicate.field.startsWith("input."),
          )
        )
          return true;
        return (
          matchesRuleFilter(rule.filter, { tool, input }) ||
          matchesRuleFilter(rule.filter, {
            tool,
            input: { ...input, _meta: { tool_params: input } },
          })
        );
      }),
    );
    if (!needsCaller) return;
    throw new ForbiddenError(
      "Workspace rules are active. Call the target tool directly so the agent can check its rules.",
    );
  }
  const backend = caller.backend.replace(/-cli$/, "");
  const event: RuleEvent = {
    id: crypto.randomUUID(),
    session_id: sessionId,
    cwd: caller.cwd,
    backend,
    tool,
    phase: "pre_tool",
    native_event: RULE_EVENT_ADAPTERS[backend as RuleHookBackend]?.find(
      (entry) => entry.event === "pre_tool",
    )?.native,
    input,
    payload: { tool_name: tool, tool_input: input },
    failed: false,
  };
  const events = [event];
  if (backend === "claude" || backend === "codex")
    events.push({
      ...event,
      id: crypto.randomUUID(),
      phase: "runtime:permission_request",
      native_event: undefined,
      input: backend === "codex" ? { ...input, _meta: { tool_params: input } } : input,
    });
  const pending: { target: RuleEvent; decision: RuleDecision }[] = [];
  for (const target of events) {
    const decision = store.evaluateCommand(target);
    if (decision.decision === "deny")
      throw new ForbiddenError(
        decision.reasons.map((r) => r.reason).join("; ") || "Denied by workspace rule",
      );
    if (decision.updated_input)
      throw new ForbiddenError("This target requires a rule rewrite. Call it directly.");
    if (decision.human_requests?.length) pending.push({ target, decision });
  }
  if (pending.length)
    return async (signal: AbortSignal) => {
      for (const { target, decision } of pending) {
        const result = await runHumanRuleActions(target, decision, signal);
        if (result.decision === "deny")
          throw new ForbiddenError(result.reasons.map((r) => r.reason).join("; "));
      }
    };
}
