import {
  RULE_EVENT_ADAPTERS,
  type RuleHookBackend,
  ruleEventCapability,
} from "@orcai/core/rule-events";
import {
  type EventRule,
  EventRuleSchema,
  ORC_RULE_ACTIONS,
  type RuleOrcAction,
} from "@orcai/core/rule-types";
import { X } from "lucide-react";
import { useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useJobs } from "@/hooks/useJobs";

type Condition = {
  key: string;
  field: string;
  operator: string;
  value: string;
  valueType: "string" | "json";
  negate: boolean;
  ignoreCase: boolean;
  and?: EventRule["filter"]["conditions"][number]["and"];
};
const selectClass = "w-full rounded-md border border-control-border bg-background p-2 text-sm";
const agentNames: Record<RuleHookBackend, string> = {
  claude: "Claude",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
};

export function EventRuleEditor({
  rule,
  projectId,
  pending,
  onSave,
  isEditing = Boolean(rule),
}: {
  rule?: EventRule;
  projectId: string | null;
  pending: boolean;
  isEditing?: boolean;
  onSave: (rule: EventRule) => void;
}) {
  const [id, setId] = useState(rule?.id ?? `rule-${Date.now().toString(36)}`);
  const [reason, setReason] = useState(rule?.reason ?? "");
  const [agents, setAgents] = useState<string>(
    rule?.scope.agents === "all" || !rule ? "all" : rule.scope.agents.join(","),
  );
  const [eventNames, setEventNames] = useState(rule?.scope.events ?? ["pre_tool"]);
  const [eventKeys, setEventKeys] = useState(() =>
    (rule?.scope.events ?? ["pre_tool"]).map(() => crypto.randomUUID()),
  );
  const [match, setMatch] = useState(rule?.filter.match ?? "all");
  const [conditions, setConditions] = useState<Condition[]>(
    () =>
      rule?.filter.conditions.map(({ predicate, negate, and }) => ({
        key: crypto.randomUUID(),
        and,
        field: predicate.field,
        operator: predicate.operator,
        value:
          "value" in predicate
            ? Array.isArray(predicate.value)
              ? JSON.stringify(predicate.value)
              : String(predicate.value)
            : "",
        negate: negate ?? false,
        valueType: "value" in predicate && typeof predicate.value !== "string" ? "json" : "string",
        ignoreCase: "ignore_case" in predicate && (predicate.ignore_case ?? false),
      })) ?? [
        {
          key: crypto.randomUUID(),
          field: "",
          operator: "contains",
          value: "",
          valueType: "string",
          negate: false,
          ignoreCase: false,
        },
      ],
  );
  const [type, setType] = useState(rule?.target.type ?? "block");
  const [requestKind, setRequestKind] = useState<"question" | "approval">(
    rule?.target.type === "ask_user" ? rule.target.kind : "approval",
  );
  const [requestPrompt, setRequestPrompt] = useState(
    rule?.target.type === "ask_user" ? rule.target.prompt : "May this agent continue?",
  );
  const [requestChoices, setRequestChoices] = useState<Array<{ id: string; value: string }>>(() =>
    (rule?.target.type === "ask_user" ? rule.target.choices : []).map((value) => ({
      id: crypto.randomUUID(),
      value,
    })),
  );
  const [requestNotify, setRequestNotify] = useState<("telegram" | "slack" | "slack-user")[]>(
    rule?.target.type === "ask_user" ? rule.target.notify : [],
  );
  const [requestExpiry, setRequestExpiry] = useState(
    rule?.target.type === "ask_user" ? rule.target.expires_in_seconds : 86400,
  );
  const [content, setContent] = useState(
    rule?.target.type === "inject_context" ? rule.target.content : "",
  );
  const [jobId, setJobId] = useState(rule?.target.type === "job" ? rule.target.job_id : "");
  const [argv, setArgv] = useState(
    rule?.target.type === "script"
      ? JSON.stringify(rule.target.argv, null, 2)
      : '["bun", "C:/path/to/hook.ts"]',
  );
  const [mode, setMode] = useState(rule?.target.type === "script" ? rule.target.mode : "sync");
  const [timeout, setTimeoutValue] = useState(
    rule?.target.type === "script" ? rule.target.timeout_ms : 1000,
  );
  const [processorArgv, setProcessorArgv] = useState(
    rule?.target.type === "rewrite_command"
      ? JSON.stringify(rule.target.argv, null, 2)
      : '["rtk", "rewrite", "{command}"]',
  );
  const [processorTimeout, setProcessorTimeout] = useState(
    rule?.target.type === "rewrite_command" ? rule.target.timeout_ms : 1000,
  );
  const [rewriteCodes, setRewriteCodes] = useState(
    rule?.target.type === "rewrite_command"
      ? JSON.stringify(rule.target.rewrite_exit_codes)
      : "[0, 3]",
  );
  const [passthroughCodes, setPassthroughCodes] = useState(
    rule?.target.type === "rewrite_command"
      ? JSON.stringify(rule.target.passthrough_exit_codes)
      : "[1]",
  );
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [orcAction, setOrcAction] = useState<RuleOrcAction["action"]>(
    rule?.target.type === "orc_action" ? rule.target.action : "load_context",
  );
  const [orcTimeout, setOrcTimeout] = useState(
    rule?.target.type === "orc_action" ? rule.target.timeout_ms : 1000,
  );
  const [memoryDirectory, setMemoryDirectory] = useState(
    rule?.target.type === "orc_action" ? (rule.target.memory_directory ?? "auto") : "auto",
  );
  const [eventType, setEventType] = useState(
    rule?.target.type === "orc_action" ? (rule.target.event_type ?? "auto") : "auto",
  );
  const [error, setError] = useState("");
  const jobs = useJobs({ enabled: true });
  const selected =
    agents === "all"
      ? (Object.keys(agentNames) as RuleHookBackend[])
      : (agents.split(",") as RuleHookBackend[]);
  const catalog = [
    ...new Set(
      selected.flatMap((agent) => RULE_EVENT_ADAPTERS[agent]?.map((entry) => entry.event) ?? []),
    ),
  ];
  if (agents !== "all")
    catalog.push(
      ...selected.flatMap(
        (agent) => RULE_EVENT_ADAPTERS[agent]?.map((entry) => `native:${entry.native}`) ?? [],
      ),
    );
  if (selected.every((agent) => ["claude", "codex"].includes(agent)))
    catalog.push("runtime:permission_request", "runtime:question_request");
  const supports = (feature: "block" | "context" | "rewrite_command"): boolean =>
    eventNames.every((event) => {
      const entries = selected.flatMap((agent) => {
        const entry = ruleEventCapability(agent, event);
        return entry ? [entry] : [];
      });
      return entries.length > 0 && entries.every((entry) => entry[feature]);
    });
  const save = (): void => {
    try {
      const parsed = EventRuleSchema.parse({
        id,
        reason,
        kind: "event",
        enabled,
        scope: {
          agents: agents === "all" ? "all" : agents.split(","),
          events: eventNames,
        },
        filter: {
          match,
          conditions: conditions.map((condition) => ({
            negate: condition.negate,
            ...(condition.and ? { and: condition.and } : {}),
            predicate: {
              field: condition.field,
              operator: condition.operator,
              ...(condition.operator === "exists"
                ? {}
                : {
                    value:
                      condition.operator === "in" ||
                      (condition.operator === "equals" && condition.valueType === "json")
                        ? JSON.parse(condition.value)
                        : condition.value,
                  }),
              ...(["regex", "contains", "starts_with", "ends_with"].includes(condition.operator)
                ? { ignore_case: condition.ignoreCase }
                : {}),
            },
          })),
        },
        target:
          type === "ask_user"
            ? {
                type,
                kind: requestKind,
                prompt: requestPrompt,
                notify: requestNotify,
                expires_in_seconds: requestExpiry,
                choices:
                  requestKind === "question"
                    ? requestChoices.map((choice) => choice.value.trim()).filter(Boolean)
                    : [],
              }
            : type === "block"
              ? { type }
              : type === "inject_context"
                ? { type, content }
                : type === "job"
                  ? { type, job_id: jobId }
                  : type === "rewrite_command"
                    ? {
                        type,
                        argv: JSON.parse(processorArgv),
                        timeout_ms: processorTimeout,
                        rewrite_exit_codes: JSON.parse(rewriteCodes),
                        passthrough_exit_codes: JSON.parse(passthroughCodes),
                      }
                    : type === "orc_action"
                      ? {
                          type,
                          action: orcAction,
                          timeout_ms: orcTimeout,
                          ...(orcAction === "sync_agent_memory"
                            ? { memory_directory: memoryDirectory }
                            : {}),
                          ...(orcAction === "record_event" ? { event_type: eventType } : {}),
                        }
                      : { type, mode, argv: JSON.parse(argv), timeout_ms: timeout },
      });
      setError("");
      onSave(parsed);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const updateCondition = (index: number, values: Partial<Condition>): void =>
    setConditions((current) =>
      current.map((condition, position) =>
        position === index ? { ...condition, ...values } : condition,
      ),
    );
  return (
    <div data-testid="event-rule-editor" className="space-y-5 py-4">
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <Label htmlFor="event-rule-id">Rule name</Label>
          <Input
            id="event-rule-id"
            data-testid="event-rule-id"
            value={id}
            onChange={(event) => setId(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="event-rule-reason">Message / reason</Label>
          <Input
            id="event-rule-reason"
            data-testid="event-rule-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      </div>
      <fieldset className="space-y-3">
        <legend className="font-medium mb-2">1. Scope</legend>
        <Label htmlFor="rule-agent">Coding agent</Label>
        <select
          id="rule-agent"
          data-testid="rule-agent"
          className={selectClass}
          value={agents}
          onChange={(event) => {
            setAgents(event.target.value);
            setEventNames(["pre_tool"]);
            setEventKeys([crypto.randomUUID()]);
          }}
        >
          <option value="all">All agents</option>
          {Object.entries(agentNames).map(([agent, name]) => (
            <option key={agent} value={agent}>
              {name}
            </option>
          ))}
          {agents.includes(",") && <option value={agents}>{agents}</option>}
        </select>
        <Label>Events to listen to</Label>
        {eventNames.map((name, index) => (
          <div key={eventKeys[index]} className="flex flex-wrap gap-2">
            <select
              aria-label={`Event ${index + 1}`}
              data-testid="rule-event"
              className={selectClass}
              value={name}
              onChange={(event) =>
                setEventNames((current) =>
                  current.map((entry, position) =>
                    position === index ? event.target.value : entry,
                  ),
                )
              }
            >
              {[...new Set(catalog)].map((event) => (
                <option key={event} value={event}>
                  {event.split("_").join(" ")}
                </option>
              ))}
            </select>
            {eventNames.length > 1 && (
              <Button
                variant="outline"
                onClick={() => {
                  setEventNames((current) => current.filter((_, position) => position !== index));
                  setEventKeys((current) => current.filter((_, position) => position !== index));
                }}
              >
                Remove event
              </Button>
            )}
          </div>
        ))}
        <Button
          variant="outline"
          disabled={eventNames.length >= 40}
          onClick={() => {
            setEventNames((current) => [...current, "post_tool"]);
            setEventKeys((current) => [...current, crypto.randomUUID()]);
          }}
        >
          Add event
        </Button>
        <div data-testid="rule-event-coverage" className="text-xs text-muted-foreground space-y-1">
          {selected.map((agent) => (
            <p key={agent}>
              {agentNames[agent]}:{" "}
              {eventNames
                .map(
                  (event) =>
                    RULE_EVENT_ADAPTERS[agent].find(
                      (entry) => entry.event === event || `native:${entry.native}` === event,
                    )?.native ?? `${event} unavailable`,
                )
                .join(", ")}
            </p>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="mb-2 flex items-center gap-1 font-medium">
          2. Filtering
          <HelpPopover label="Filtering" testId="rule-filtering-help">
            No conditions matches every selected event. Regex uses RE2 syntax. Filters apply equally
            to every target.
          </HelpPopover>
        </legend>
        <select
          aria-label="Combine conditions"
          data-testid="rule-filter-match"
          className={selectClass}
          value={match}
          onChange={(event) => setMatch(event.target.value as "all" | "any")}
        >
          <option value="all">Match all conditions (AND)</option>
          <option value="any">Match any condition (OR)</option>
        </select>
        {conditions.map((condition, index) => (
          <div
            data-testid="rule-condition"
            key={condition.key}
            className="space-y-2 border-l border-outline-variant pl-3 py-1"
          >
            {condition.and && (
              <p className="text-xs text-muted-foreground" data-testid="rule-condition-and">
                and {condition.and.field} {condition.and.operator}{" "}
                {"value" in condition.and ? JSON.stringify(condition.and.value) : ""}
              </p>
            )}
            <div className="grid gap-2 md:grid-cols-3">
              <Input
                aria-label={`Field ${index + 1}`}
                data-testid="rule-filter-field"
                value={condition.field}
                placeholder="input.command or payload.prompt"
                onChange={(event) => updateCondition(index, { field: event.target.value })}
              />
              <select
                aria-label={`Operator ${index + 1}`}
                data-testid="rule-filter-operator"
                className={selectClass}
                value={condition.operator}
                onChange={(event) => updateCondition(index, { operator: event.target.value })}
              >
                {[
                  ["regex", "Regex"],
                  ["contains", "Contains"],
                  ["equals", "Equals"],
                  ["in", "In list (JSON)"],
                  ["starts_with", "Starts with"],
                  ["ends_with", "Ends with"],
                  ["exists", "Exists"],
                ].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              {condition.operator !== "exists" && (
                <Input
                  aria-label={`Value ${index + 1}`}
                  data-testid="rule-filter-value"
                  value={condition.value}
                  onChange={(event) => updateCondition(index, { value: event.target.value })}
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs">
              {condition.operator === "equals" && (
                <select
                  aria-label={`Value type ${index + 1}`}
                  data-testid="rule-filter-value-type"
                  className={selectClass}
                  value={condition.valueType}
                  onChange={(event) =>
                    updateCondition(index, {
                      valueType: event.target.value as Condition["valueType"],
                    })
                  }
                >
                  <option value="string">Text value</option>
                  <option value="json">JSON scalar (number, boolean, null)</option>
                </select>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={condition.negate}
                  onChange={(event) => updateCondition(index, { negate: event.target.checked })}
                />{" "}
                Negate (NOT)
              </label>
              {["regex", "contains", "starts_with", "ends_with"].includes(condition.operator) && (
                <label>
                  <input
                    type="checkbox"
                    checked={condition.ignoreCase}
                    onChange={(event) =>
                      updateCondition(index, {
                        ignoreCase: event.target.checked,
                      })
                    }
                  />{" "}
                  Ignore case
                </label>
              )}
              <Button
                variant="ghost"
                onClick={() =>
                  setConditions((current) => current.filter((_, position) => position !== index))
                }
              >
                Remove condition
              </Button>
            </div>
          </div>
        ))}
        <Button
          variant="outline"
          disabled={conditions.length >= 32}
          onClick={() =>
            setConditions((current) => [
              ...current,
              {
                key: crypto.randomUUID(),
                field: "tool",
                operator: "equals",
                value: "",
                valueType: "string",
                negate: false,
                ignoreCase: false,
              },
            ])
          }
        >
          Add condition
        </Button>
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="font-medium mb-2" data-testid="rule-target-heading">
          3. Target
        </legend>
        <select
          aria-label="Target"
          data-testid="rule-target"
          className={selectClass}
          value={type}
          onChange={(event) => setType(event.target.value as EventRule["target"]["type"])}
        >
          <option value="block" disabled={!supports("block")}>
            Block{!supports("block") ? " (unavailable for this scope)" : ""}
          </option>
          <option value="inject_context" disabled={!supports("context")}>
            Inject context
            {!supports("context") ? " (unavailable for this scope)" : ""}
          </option>
          <option value="job">Run ORC job</option>
          <option value="ask_user" disabled={!supports("block")}>
            Ask user
          </option>
          <option value="script">Run custom script</option>
          <option value="orc_action">Run built-in ORC action</option>
          <option value="rewrite_command" disabled={!supports("rewrite_command")}>
            Rewrite command with a processor
            {!supports("rewrite_command") ? " (select Claude pre tool)" : ""}
          </option>
        </select>
        {type === "ask_user" && (
          <div className="space-y-3">
            <Label htmlFor="rule-request-kind">Request</Label>
            <select
              id="rule-request-kind"
              data-testid="rule-request-kind"
              className={selectClass}
              value={requestKind}
              onChange={(event) => setRequestKind(event.target.value as "question" | "approval")}
            >
              <option value="approval">Approve or deny the proposed action</option>
              <option value="question" disabled={!supports("context")}>
                Answer a question
              </option>
            </select>
            <Label htmlFor="rule-request-prompt">Question / approval prompt</Label>
            <Input
              id="rule-request-prompt"
              data-testid="rule-request-prompt"
              value={requestPrompt}
              onChange={(event) => setRequestPrompt(event.target.value)}
            />
            <Label htmlFor="rule-request-expiry">Wait limit (seconds)</Label>
            <Input
              id="rule-request-expiry"
              data-testid="rule-request-expiry"
              type="number"
              min={1}
              max={604800}
              value={requestExpiry}
              onChange={(event) => setRequestExpiry(Number(event.target.value))}
            />
            <p className="text-xs text-outline">
              Expiration never grants approval. An installed native hook's timeout must be longer
              than this limit.
            </p>
            {requestKind === "question" && (
              <div className="space-y-2">
                <Label>Choices (optional)</Label>
                {requestChoices.map((choice, index) => (
                  <div key={choice.id} className="flex items-center gap-2">
                    <Input
                      aria-label={`Choice ${index + 1}`}
                      data-testid={`rule-request-choice-${index}`}
                      className="min-w-0 flex-1"
                      value={choice.value}
                      placeholder={`Choice ${index + 1}`}
                      onChange={(event) =>
                        setRequestChoices(
                          requestChoices.map((item) =>
                            item.id === choice.id ? { ...item, value: event.target.value } : item,
                          ),
                        )
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-11 shrink-0 lg:size-9"
                      aria-label={`Remove choice ${index + 1}`}
                      data-testid={`rule-request-choice-remove-${index}`}
                      onClick={() =>
                        setRequestChoices(requestChoices.filter((item) => item.id !== choice.id))
                      }
                    >
                      <X aria-hidden />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  data-testid="rule-request-choice-add"
                  onClick={() =>
                    setRequestChoices([...requestChoices, { id: crypto.randomUUID(), value: "" }])
                  }
                >
                  Add choice
                </Button>
              </div>
            )}
            <p className="text-xs text-outline">
              Waits in Notifications. Approval lets the agent act with its existing permissions.
            </p>
            <div className="flex gap-4 text-sm">
              {(["telegram", "slack", "slack-user"] as const).map((channel) => (
                <label key={channel} className="flex gap-2 items-center">
                  <input
                    type="checkbox"
                    data-testid={`rule-notify-${channel}`}
                    checked={requestNotify.includes(channel)}
                    onChange={(event) =>
                      setRequestNotify(
                        event.target.checked
                          ? [...requestNotify, channel]
                          : requestNotify.filter((item) => item !== channel),
                      )
                    }
                  />
                  Notify{" "}
                  {channel === "telegram"
                    ? "Telegram"
                    : channel === "slack-user"
                      ? "Slack (user session)"
                      : "Slack"}
                </label>
              ))}
            </div>
            <p className="text-xs text-outline">
              Uses authorized gateway chats with the same selected project. Channel replies never
              grant extra privileges.
            </p>
          </div>
        )}
        {type === "orc_action" && (
          <>
            <div className="flex items-center gap-1">
              <Label htmlFor="rule-orc-action">ORC action</Label>
              <HelpPopover label="ORC action" testId="rule-orc-action-help">
                Uses the existing ORC services and agent connection. Failures are visible in action
                history.
              </HelpPopover>
            </div>
            <select
              id="rule-orc-action"
              data-testid="rule-orc-action"
              className={selectClass}
              value={orcAction}
              onChange={(event) => setOrcAction(event.target.value as RuleOrcAction["action"])}
            >
              {ORC_RULE_ACTIONS.map((action) => (
                <option key={action} value={action}>
                  {action.split("_").join(" ")}
                </option>
              ))}
            </select>
            {orcAction === "sync_agent_memory" && (
              <>
                <div className="flex items-center gap-1">
                  <Label htmlFor="rule-memory-directory">Claude memory directory</Label>
                  <HelpPopover label="Claude memory directory" testId="rule-memory-directory-help">
                    Use auto or the absolute local directory. Only Markdown topic files inside that
                    directory are shared. Session end catches writes without file-tool events.
                  </HelpPopover>
                </div>
                <Input
                  id="rule-memory-directory"
                  data-testid="rule-memory-directory"
                  value={memoryDirectory}
                  onChange={(event) => setMemoryDirectory(event.target.value)}
                />
              </>
            )}
            {orcAction === "record_event" && (
              <>
                <Label htmlFor="rule-record-event-type">Recorded event type</Label>
                <select
                  id="rule-record-event-type"
                  data-testid="rule-record-event-type"
                  className={selectClass}
                  value={eventType}
                  onChange={(event) => setEventType(event.target.value as typeof eventType)}
                >
                  {[
                    "auto",
                    "file",
                    "task",
                    "rule",
                    "decision",
                    "git",
                    "env",
                    "error",
                    "plan",
                    "intent",
                    "subagent",
                  ].map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </>
            )}
            <Label htmlFor="rule-orc-timeout">Action timeout (milliseconds)</Label>
            <Input
              id="rule-orc-timeout"
              data-testid="rule-orc-timeout"
              type="number"
              min={100}
              max={2000}
              value={orcTimeout}
              onChange={(event) => setOrcTimeout(Number(event.target.value))}
            />
          </>
        )}
        {type === "inject_context" && (
          <textarea
            aria-label="Context to inject"
            data-testid="rule-context"
            className={`${selectClass} min-h-24`}
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
        )}
        {type === "job" && (
          <>
            <div className="flex items-center gap-1">
              <select
                aria-label="ORC job"
                data-testid="rule-job"
                className={selectClass}
                value={jobId}
                onChange={(event) => setJobId(event.target.value)}
              >
                <option value="">Select an enabled job</option>
                {jobs.data
                  ?.filter(
                    (job) =>
                      (job.project_id ?? null) === projectId &&
                      !job.command.startsWith("__internal:"),
                  )
                  .map((job) => (
                    <option key={job.id} value={job.id}>
                      {job.name}
                    </option>
                  ))}
              </select>
              <HelpPopover label="ORC job" testId="rule-job-help">
                Jobs run in the background and must belong to this policy's project.
              </HelpPopover>
            </div>
            {jobs.error && <p role="alert">{String(jobs.error)}</p>}
          </>
        )}
        {type === "script" && (
          <>
            <select
              aria-label="Script mode"
              data-testid="rule-script-mode"
              className={selectClass}
              value={mode}
              onChange={(event) => setMode(event.target.value as "sync" | "background")}
            >
              <option value="sync">Synchronous: return a decision or context</option>
              <option value="background">Background: run through the job queue</option>
            </select>
            <div className="flex items-center gap-1">
              <Label htmlFor="rule-script-argv">Executable and arguments (JSON array)</Label>
              <HelpPopover label="Script output" testId="rule-script-help">
                Event JSON is sent to stdin. Synchronous stdout:{" "}
                {`{"decision":"abstain","context":["..."]}`} or{" "}
                {`{"decision":"deny","reason":"..."}`}. Blocking/context results require event
                support. Background output is recorded in Jobs.
              </HelpPopover>
            </div>
            <textarea
              id="rule-script-argv"
              data-testid="rule-script-argv"
              className={`${selectClass} min-h-24 font-mono`}
              value={argv}
              onChange={(event) => setArgv(event.target.value)}
            />
            <Label htmlFor="rule-script-timeout">Timeout (milliseconds)</Label>
            <Input
              id="rule-script-timeout"
              data-testid="rule-script-timeout"
              type="number"
              min={100}
              max={mode === "sync" ? 2000 : 30000}
              value={timeout}
              onChange={(event) => setTimeoutValue(Number(event.target.value))}
            />
          </>
        )}
        {type === "rewrite_command" && (
          <>
            <div className="flex items-center gap-1">
              <Label htmlFor="rule-processor-argv">
                Command processor (executable and arguments)
              </Label>
              <HelpPopover label="Command processor" testId="rule-processor-help">
                Trusted local CLI. Event JSON goes to stdin; {"{command}"} passes the original
                command without shell interpolation. Stdout is the replacement command; other
                failures block the call.
              </HelpPopover>
            </div>
            <textarea
              id="rule-processor-argv"
              data-testid="rule-processor-argv"
              className={`${selectClass} min-h-24 font-mono`}
              value={processorArgv}
              onChange={(event) => setProcessorArgv(event.target.value)}
            />
            <Label htmlFor="rule-processor-timeout">Timeout (milliseconds)</Label>
            <Input
              id="rule-processor-timeout"
              data-testid="rule-processor-timeout"
              type="number"
              min={100}
              max={2000}
              value={processorTimeout}
              onChange={(event) => setProcessorTimeout(Number(event.target.value))}
            />
            <Label htmlFor="rule-processor-rewrite-codes">
              Exit codes returning a replacement (JSON array)
            </Label>
            <Input
              id="rule-processor-rewrite-codes"
              data-testid="rule-processor-rewrite-codes"
              value={rewriteCodes}
              onChange={(event) => setRewriteCodes(event.target.value)}
            />
            <Label htmlFor="rule-processor-passthrough-codes">
              Exit codes keeping the original command (JSON array)
            </Label>
            <Input
              id="rule-processor-passthrough-codes"
              data-testid="rule-processor-passthrough-codes"
              value={passthroughCodes}
              onChange={(event) => setPassthroughCodes(event.target.value)}
            />
          </>
        )}
      </fieldset>
      <label className="flex flex-wrap gap-2 text-sm">
        <input
          data-testid="event-rule-enabled"
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />{" "}
        Enabled
      </label>
      {error && (
        <p role="alert" data-testid="event-rule-error" className="text-xs whitespace-pre-wrap">
          {error}
        </p>
      )}
      <Button
        data-testid="event-rule-save"
        disabled={
          pending ||
          (type === "block" && !supports("block")) ||
          (type === "inject_context" && !supports("context")) ||
          (type === "rewrite_command" && !supports("rewrite_command"))
        }
        onClick={save}
      >
        {isEditing ? "Save rule changes" : "Save rule"}
      </Button>
    </div>
  );
}
