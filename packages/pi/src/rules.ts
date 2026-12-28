// Pi's rule client is the shared ORC adapter; this module keeps the historical
// @orcai/pi surface stable for the extension and package consumers.

export { RULES_REFRESH_MS } from "@orcai/rule-client/gate";
export { parseHookOutput } from "@orcai/rule-client/hook";
export {
  BLOCKING_EVENTS,
  type HookDecision,
  type OrcRule,
  type OrcRulePolicy,
  type OrcRuleRevision,
  PI_NATIVE_PHASES,
  type PiHookRun as HookRun,
  type PiNativeEvent,
  type PiRuleGate as RuleGate,
  type PiRulePlan as RulePlan,
  planFromResponse,
  planRules,
  ruleHookGate,
  rulesForCwd,
  runRuleHook,
} from "@orcai/rule-client/pi";
export { removeRule, upsertRule } from "@orcai/rule-client/policy";
