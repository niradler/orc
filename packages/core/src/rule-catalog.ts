import { type EventRule, EventRuleSchema } from "./rule-types.js";

export type RuleTemplate = {
  id: string;
  name: string;
  description: string;
  category: "Command routing" | "Guidance" | "Protection" | "Automation";
  configuration: string;
  rule: EventRule;
};

function commandFilter(pattern: string): EventRule["filter"] {
  return {
    match: "all",
    conditions: [
      { predicate: { field: "tool", operator: "equals", value: "Bash" } },
      { predicate: { field: "input.command", operator: "regex", value: pattern } },
    ],
  };
}

type Condition = EventRule["filter"]["conditions"][number];
const orcToolPrefix = "^mcp__[\\w-]*orc[\\w-]*__";
const nativeArgs = ["input", "input.arguments"];
const codexArgs = ["input._meta.tool_params", "input._meta.tool_params.arguments"];

function regex(field: string, value: string): Condition {
  return { predicate: { field, operator: "regex", value } };
}

function orcCalls(names: string, prefixes: string[]): Condition[] {
  return [
    regex("tool", `${orcToolPrefix}(?:${names})$`),
    ...prefixes
      .filter((prefix) => !prefix.endsWith("arguments"))
      .map((prefix) => regex(`${prefix}.code`, `\\b(?:${names})\\b`)),
  ];
}

function argEquals(key: string, value: string, prefixes: string[]): Condition[] {
  return prefixes.map((prefix) => ({
    predicate: { field: `${prefix}.${key}`, operator: "equals", value },
  }));
}

const skillWrites =
  "skill_create|skill_update|skill_file_write|skill_revert|agent_create|agent_update|agent_package_import|agent_package_update";
const assistantInvokeNames = `\\w+_delete|\\w*purge\\w*|channel_send|${skillWrites}`;

function invokeFilter(prefix: string): EventRule["filter"] {
  return {
    match: "all",
    conditions: [
      regex("tool", `${orcToolPrefix}tool_invoke$`),
      regex(`${prefix}.name`, `^(?:${assistantInvokeNames})$`),
    ],
  };
}

const assistantApprovals = [
  {
    id: "assistant-approve-delete",
    name: "ORC Assistant · Approve deletes",
    description:
      "Ask before ORC delete or purge tools, and KB delete actions, called directly, through tool_invoke or inside tool_execute.",
    prompt: "Allow this ORC delete?",
    conditions: (prefixes: string[]) => [
      ...orcCalls("\\w+_delete|\\w*purge\\w*", prefixes),
      ...argEquals("action", "delete", prefixes),
    ],
  },
  {
    id: "assistant-approve-channel-send",
    name: "ORC Assistant · Approve channel messages",
    description: "Ask before channel_send posts to Slack, Telegram or another channel.",
    prompt: "Allow this channel message?",
    conditions: (prefixes: string[]) => orcCalls("channel_send", prefixes),
  },
  {
    id: "assistant-approve-bypass-worker",
    name: "ORC Assistant · Approve bypassPermissions",
    description:
      "Ask before an ORC call sets permission_mode bypassPermissions or auto, such as session_start or session_update.",
    prompt: "Allow a session that approves its own tools?",
    conditions: (prefixes: string[]) => [
      ...prefixes.map((prefix) =>
        regex(`${prefix}.permission_mode`, "^(?:bypassPermissions|auto)$"),
      ),
      ...prefixes
        .filter((prefix) => !prefix.endsWith("arguments"))
        .map((prefix) => regex(`${prefix}.code`, "bypassPermissions")),
    ],
  },
  {
    id: "assistant-approve-skill-write",
    name: "ORC Assistant · Approve skill writes",
    description:
      "Ask before skill writes and agent or agent-package installs or updates, which load for every agent.",
    prompt: "Allow this skill change?",
    conditions: (prefixes: string[]) => orcCalls(skillWrites, prefixes),
  },
];

function template(value: Omit<RuleTemplate, "rule"> & { rule: unknown }): RuleTemplate {
  return { ...value, rule: EventRuleSchema.parse(value.rule) };
}

const base = { kind: "event", enabled: true };
const commandScope = { agents: ["claude"], events: ["pre_tool"] };
// OpenCode has no session-start hook; continuity actions need an explicit scope.
const sessionStartAgents = ["claude", "cursor", "gemini", "codex", "pi"];
const rtkTarget = {
  type: "rewrite_command",
  argv: ["rtk", "rewrite", "{command}"],
  timeout_ms: 1000,
  rewrite_exit_codes: [0, 3],
  passthrough_exit_codes: [1],
};

export const RULE_CATALOG: readonly RuleTemplate[] = [
  template({
    id: "orc-native-questions",
    name: "ORC · Agent questions",
    category: "Guidance",
    description: "Send Claude and Codex questions and non-secret MCP forms to Notifications.",
    configuration:
      "For ORC-managed Claude/Codex sessions. Native tool choices override template choices. Enable optional channel notifications in the action.",
    rule: {
      ...base,
      id: "orc-native-questions",
      reason: "Collect the human answer before continuing",
      scope: { agents: ["claude", "codex"], events: ["runtime:question_request"] },
      filter: { match: "all", conditions: [] },
      target: { type: "ask_user", kind: "question", prompt: "Agent question" },
    },
  }),
  template({
    id: "orc-native-approvals",
    name: "ORC · Agent tool approvals",
    category: "Protection",
    description: "Review native command, file and permission requests in Notifications.",
    configuration:
      "For ORC-managed Claude/Codex sessions. Select default permissions so the agent emits native approvals. Existing agent permissions still apply.",
    rule: {
      ...base,
      id: "orc-native-approvals",
      reason: "Review the exact proposed action",
      scope: { agents: ["claude", "codex"], events: ["runtime:permission_request"] },
      filter: { match: "all", conditions: [] },
      target: {
        type: "ask_user",
        kind: "approval",
        prompt: "May this agent perform the shown action?",
      },
    },
  }),
  template({
    id: "orc-claude-hook-questions",
    name: "ORC · External Claude questions",
    category: "Guidance",
    description:
      "Collect AskUserQuestion answers from an independently launched Claude through its native command hook.",
    configuration:
      "Install Claude PreToolUse hooks with a timeout longer than this request lifetime. Requires an existing ORC CLI/API connection on that machine; no helper installation.",
    rule: {
      ...base,
      id: "orc-claude-hook-questions",
      reason: "Collect real native question answers",
      scope: { agents: ["claude"], events: ["pre_tool"] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "tool", operator: "equals", value: "AskUserQuestion" } },
        ],
      },
      target: {
        type: "ask_user",
        kind: "question",
        prompt: "Agent question",
        expires_in_seconds: 1800,
      },
    },
  }),
  template({
    id: "orc-claude-hook-approvals",
    name: "ORC · External Claude approvals",
    category: "Protection",
    description: "Route an independently launched Claude's permission prompts into Notifications.",
    configuration:
      "Install Claude PermissionRequest hooks with --timeout-seconds 1815. Native permission prompts must be enabled. This does not grant additional OS privileges.",
    rule: {
      ...base,
      id: "orc-claude-hook-approvals",
      reason: "Review the exact proposed action",
      scope: { agents: ["claude"], events: ["permission_request"] },
      filter: { match: "all", conditions: [] },
      target: {
        type: "ask_user",
        kind: "approval",
        prompt: "May this agent perform the shown action?",
        expires_in_seconds: 1800,
      },
    },
  }),
  template({
    id: "orc-load-context",
    name: "ORC · Load project context",
    category: "Guidance",
    description:
      "Load active tasks and key shared memories at session start using ORC's existing context service.",
    configuration: "Uses this policy's project scope. Requires the configured ORC API connection.",
    rule: {
      ...base,
      id: "orc-load-context",
      reason: "Load shared workspace context",
      scope: { agents: sessionStartAgents, events: ["session_start"] },
      filter: {
        match: "all",
        conditions: [
          {
            predicate: { field: "payload.source", operator: "in", value: ["compact", "resume"] },
            negate: true,
          },
        ],
      },
      target: { type: "orc_action", action: "load_context", timeout_ms: 1000 },
    },
  }),
  template({
    id: "orc-record-events",
    name: "ORC · Record work events",
    category: "Automation",
    description:
      "Record file, task, Git, environment and other significant tool events with the existing session-event service.",
    configuration:
      "Customize scope, tool filters and event type. Command text and memory contents are not copied into event history.",
    rule: {
      ...base,
      id: "orc-record-events",
      reason: "Retain significant work events",
      scope: { agents: "all", events: ["post_tool"] },
      filter: { match: "all", conditions: [] },
      target: { type: "orc_action", action: "record_event", event_type: "auto", timeout_ms: 1000 },
    },
  }),
  template({
    id: "orc-snapshot",
    name: "ORC · Snapshot before compaction",
    category: "Automation",
    description:
      "Save session events and project tasks through ORC's existing bounded snapshot service.",
    configuration: "Uses the agent's native session identity and this policy's project scope.",
    rule: {
      ...base,
      id: "orc-snapshot",
      reason: "Preserve continuity before compaction",
      scope: { agents: "all", events: ["pre_compact"] },
      filter: { match: "all", conditions: [] },
      target: { type: "orc_action", action: "snapshot_session", timeout_ms: 1000 },
    },
  }),
  template({
    id: "orc-restore",
    name: "ORC · Restore session context",
    category: "Guidance",
    description: "Restore the native session's snapshot after compaction or on resume.",
    configuration: "Delivered through the connected agent's native context response.",
    rule: {
      ...base,
      id: "orc-restore",
      reason: "Restore saved session state",
      scope: { agents: sessionStartAgents, events: ["session_start"] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "payload.source", operator: "in", value: ["compact", "resume"] } },
        ],
      },
      target: { type: "orc_action", action: "restore_session", timeout_ms: 1000 },
    },
  }),
  template({
    id: "claude-share-memory",
    name: "Claude · Share auto-memory with ORC",
    category: "Automation",
    description:
      "Sync Claude memory topic files into project-scoped ORC memory after writes and at session end.",
    configuration:
      "Auto detects the usual local Claude directory and custom settings; choose an explicit directory if needed. MEMORY.md is an index and is skipped. Updates retain source identity and audit history; captures are agent-origin facts, not verified lessons.",
    rule: {
      ...base,
      id: "claude-share-memory",
      reason: "Share native Claude memory across agents",
      scope: { agents: ["claude"], events: ["post_tool", "session_end"] },
      filter: { match: "all", conditions: [] },
      target: {
        type: "orc_action",
        action: "sync_agent_memory",
        memory_directory: "auto",
        timeout_ms: 2000,
      },
    },
  }),
  template({
    id: "rtk-git",
    name: "Compact Git output with RTK",
    category: "Command routing",
    description: "Route Git status, diff and log through an installed RTK executable.",
    configuration:
      "RTK must be installed on the agent host and available on PATH. Review command filters before saving.",
    rule: {
      ...base,
      id: "rtk-git",
      reason: "Compact Git command output",
      scope: commandScope,
      filter: commandFilter("^git\\s+(status|diff|log)(\\s|$)"),
      target: rtkTarget,
    },
  }),
  template({
    id: "rtk-tests",
    name: "Compact test output with RTK",
    category: "Command routing",
    description: "Route Bun, npm, pnpm, Cargo, Go and pytest test commands through RTK.",
    configuration:
      "RTK must be available on the agent host. Unsupported commands explicitly pass through.",
    rule: {
      ...base,
      id: "rtk-tests",
      reason: "Compact test command output",
      scope: commandScope,
      filter: commandFilter("^(?:(?:bun|npm|pnpm|cargo|go)\\s+test|pytest)(\\s|$)"),
      target: rtkTarget,
    },
  }),
  template({
    id: "custom-command-router",
    name: "Use my own command processor",
    category: "Command routing",
    description:
      "Start with the generic CLI contract and choose your own executable and exit codes.",
    configuration:
      "Replace your-command-processor, narrow the filter, and configure the executable's exit-code contract.",
    rule: {
      ...base,
      id: "custom-command-router",
      reason: "Use my configured command processor",
      scope: commandScope,
      filter: commandFilter("^git\\s+status(\\s|$)"),
      target: {
        type: "rewrite_command",
        argv: ["your-command-processor", "{command}"],
        timeout_ms: 1000,
        rewrite_exit_codes: [0],
        passthrough_exit_codes: [],
      },
    },
  }),
  template({
    id: "block-command-pattern",
    name: "Block Bash command text matching rm -rf",
    category: "Protection",
    description:
      "Block Bash pre-tool calls whose command text matches the rm -rf regex shown below.",
    configuration:
      "A command-text regex, including quoted text. Matches rm -rf; does not cover rm -fr, split flags, Python deletion, PowerShell or other tools. Edit the tool and pattern.",
    rule: {
      ...base,
      id: "block-command-pattern",
      reason: "Command matches a blocked pattern",
      scope: { agents: "all", events: ["pre_tool"] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "tool", operator: "equals", value: "Bash" } },
          { predicate: { field: "input.command", operator: "regex", value: "\\brm\\s+-rf\\b" } },
        ],
      },
      target: { type: "block" },
    },
  }),
  template({
    id: "block-powershell-remove-item",
    name: "Block command text containing Remove-Item",
    category: "Protection",
    description:
      "Block pre-tool calls whose tool is Bash, PowerShell or shell_command and whose command text contains Remove-Item.",
    configuration:
      "A case-insensitive text check, including quoted text. Other tool names, aliases and other deletion methods are not covered. Edit the tool list and command pattern.",
    rule: {
      ...base,
      id: "block-powershell-remove-item",
      reason: "Command text matched Remove-Item",
      scope: { agents: "all", events: ["pre_tool"] },
      filter: {
        match: "all",
        conditions: [
          {
            predicate: {
              field: "tool",
              operator: "in",
              value: ["Bash", "PowerShell", "shell_command"],
            },
          },
          {
            predicate: {
              field: "input.command",
              operator: "regex",
              value: "\\bRemove-Item\\b",
              ignore_case: true,
            },
          },
        ],
      },
      target: { type: "block" },
    },
  }),
  template({
    id: "block-git-force-push",
    name: "Block direct git push commands with force flags",
    category: "Protection",
    description:
      "Block Bash command text starting with git push and containing --force, --force-with-lease or -f.",
    configuration:
      "Text matching only. Commands using git -C, aliases, wrappers or other spellings are not covered. Change the pattern to match your workflow.",
    rule: {
      ...base,
      id: "block-git-force-push",
      reason: "Direct git push command matched a force flag",
      scope: { agents: "all", events: ["pre_tool"] },
      filter: commandFilter("^git\\s+push\\b.*(?:--force(?:-with-lease)?\\b|\\s-f(?:\\s|$))"),
      target: { type: "block" },
    },
  }),
  template({
    id: "block-env-write",
    name: "Block Write/Edit calls targeting .env files",
    category: "Protection",
    description:
      "Block Write, Edit and MultiEdit calls when input.file_path ends in .env or .env.<name>.",
    configuration:
      "Checks the supplied file_path text. Reads, shell commands, other tools and paths supplied in other fields are unaffected. Edit the tool list and path pattern.",
    rule: {
      ...base,
      id: "block-env-write",
      reason: "Structured edit targets an .env filename",
      scope: { agents: "all", events: ["pre_tool"] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "tool", operator: "in", value: ["Write", "Edit", "MultiEdit"] } },
          {
            predicate: {
              field: "input.file_path",
              operator: "regex",
              value: "(?:^|[/\\\\])\\.env(?:\\.[^/\\\\]+)?$",
              ignore_case: true,
            },
          },
        ],
      },
      target: { type: "block" },
    },
  }),
  template({
    id: "block-write-comment-markers",
    name: "Block Write content containing // or /*",
    category: "Protection",
    description:
      "Block Write calls to JS/TS filenames when the supplied content contains // or /*.",
    configuration:
      "Text matching, not language parsing: URLs and strings containing these markers match too. Edit, shell commands and other tools are unaffected. Customize the tool, extensions or pattern.",
    rule: {
      ...base,
      id: "block-write-comment-markers",
      reason: "Write content matched a comment-marker text pattern",
      scope: { agents: "all", events: ["pre_tool"] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "tool", operator: "equals", value: "Write" } },
          {
            predicate: {
              field: "input.file_path",
              operator: "regex",
              value: "\\.[cm]?[jt]sx?$",
              ignore_case: true,
            },
          },
          { predicate: { field: "input.content", operator: "regex", value: "//|/\\*" } },
        ],
      },
      target: { type: "block" },
    },
  }),
  template({
    id: "comments-guidance",
    name: "Ask the agent to avoid adding comments",
    category: "Guidance",
    description:
      "Send a session-start instruction asking the agent to avoid new comments unless requested.",
    configuration:
      "Advisory context, not a blocking check. Edit the instruction and selected agents.",
    rule: {
      ...base,
      id: "comments-guidance",
      reason: "Session guidance about code comments",
      scope: { agents: "all", events: ["session_start"] },
      filter: { match: "all", conditions: [] },
      target: {
        type: "inject_context",
        content:
          "Avoid adding new code comments unless the user requests them. Explain your changes in your response instead.",
      },
    },
  }),
  template({
    id: "session-guidance",
    name: "Give guidance at session start",
    category: "Guidance",
    description: "Inject workspace instructions through the connected agent's session-start event.",
    configuration: "Customize the guidance and select the agents that should receive it.",
    rule: {
      ...base,
      id: "session-guidance",
      reason: "Workspace session guidance",
      scope: { agents: "all", events: ["session_start"] },
      filter: { match: "all", conditions: [] },
      target: {
        type: "inject_context",
        content:
          "Run the relevant checks before reporting work complete. Report any unresolved failures.",
      },
    },
  }),
  template({
    id: "sync-guard-script",
    name: "Run my own guard script",
    category: "Automation",
    description: "Evaluate a trusted synchronous script on matching pre-tool events.",
    configuration:
      "Replace the script path and narrow the filter. The script receives event JSON and returns a decision/context JSON object.",
    rule: {
      ...base,
      id: "sync-guard-script",
      reason: "Custom workspace guard",
      scope: commandScope,
      filter: commandFilter("^git\\s+status(\\s|$)"),
      target: {
        type: "script",
        mode: "sync",
        argv: ["bun", "C:/path/to/guard.ts"],
        timeout_ms: 1000,
      },
    },
  }),
  ...assistantApprovals.map((entry) =>
    template({
      id: entry.id,
      name: entry.name,
      category: "Protection",
      description: entry.description,
      configuration:
        "Enforced on Claude through its pre-tool hook. Pi sessions report that workspace rules are advisory. Codex uses the Codex approval preset.",
      rule: {
        ...base,
        id: entry.id,
        reason: entry.prompt,
        scope: { agents: ["claude", "pi"], events: ["pre_tool"] },
        filter: { match: "any", conditions: entry.conditions(nativeArgs) },
        target: { type: "ask_user", kind: "approval", prompt: entry.prompt },
      },
    }),
  ),
  template({
    id: "assistant-approve-invoke",
    name: "ORC Assistant · Approve dangerous tool_invoke calls",
    category: "Protection",
    description:
      "Ask before tool_invoke runs an ORC delete or purge, channel_send or a skill write. tool_describe and tool_search stay free.",
    configuration:
      "Enforced on Claude through its pre-tool hook. Pi sessions report that workspace rules are advisory.",
    rule: {
      ...base,
      id: "assistant-approve-invoke",
      reason: "Allow this ORC call?",
      scope: { agents: ["claude", "pi"], events: ["pre_tool"] },
      filter: invokeFilter("input"),
      target: { type: "ask_user", kind: "approval", prompt: "Allow this ORC call?" },
    },
  }),
  template({
    id: "assistant-approve-codex-invoke",
    name: "ORC Assistant · Approve Codex dangerous tool_invoke calls",
    category: "Protection",
    description:
      "Ask before Codex's tool_invoke runs an ORC delete or purge, channel_send or a skill write.",
    configuration:
      "Applies when Codex asks to approve an ORC MCP call, in default permission mode.",
    rule: {
      ...base,
      id: "assistant-approve-codex-invoke",
      reason: "Allow this ORC call?",
      scope: { agents: ["codex"], events: ["runtime:permission_request"] },
      filter: invokeFilter("input._meta.tool_params"),
      target: { type: "ask_user", kind: "approval", prompt: "Allow this ORC call?" },
    },
  }),
  template({
    id: "assistant-approve-codex",
    name: "ORC Assistant · Approve Codex dangerous ORC calls",
    category: "Protection",
    description:
      "Ask before Codex runs ORC deletes, channel_send, bypassPermissions sessions or skill writes.",
    configuration:
      "Applies when Codex asks to approve an ORC MCP call, which it does only in default permission mode. Other modes pre-approve ORC tools.",
    rule: {
      ...base,
      id: "assistant-approve-codex",
      reason: "Allow this ORC call?",
      scope: { agents: ["codex"], events: ["runtime:permission_request"] },
      filter: {
        match: "any",
        conditions: assistantApprovals.flatMap((entry) => entry.conditions(codexArgs)),
      },
      target: { type: "ask_user", kind: "approval", prompt: "Allow this ORC call?" },
    },
  }),
];

export const ASSISTANT_RULE_IDS = [
  ...assistantApprovals.map((entry) => entry.id),
  "assistant-approve-invoke",
  "assistant-approve-codex",
  "assistant-approve-codex-invoke",
];

export function copyRuleTemplate(id: string): EventRule {
  const selected = RULE_CATALOG.find((entry) => entry.id === id);
  if (!selected) throw new Error("Unknown rule template");
  return EventRuleSchema.parse(structuredClone(selected.rule));
}
