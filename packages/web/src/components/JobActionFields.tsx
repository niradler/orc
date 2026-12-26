import { type JobAction, NativeMemoryMode } from "@orcai/core/job-actions";
import { type ReactElement, useId } from "react";
import { AgentRunAccessFields } from "@/components/AgentRunEditor";
import { HelpPopover } from "@/components/HelpPopover";
import { JobAgentPicker } from "@/components/JobAgentPicker";
import { MarkdownFormField } from "@/components/MarkdownFormField";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useSavedFlows } from "@/hooks/useFlows";

export function jobActionValid(action: JobAction): boolean {
  if (action.type === "command") return Boolean(action.command.trim());
  if (action.type === "agent") return Boolean(action.prompt.trim() && action.agent.trim());
  if (action.type === "flow") return !!action.flow_id && (!action.event || !!action.correlation);
  return Boolean(action.title.trim());
}

function FlowAction({
  action,
  projectId,
  webhook,
  onChange,
}: {
  action: Extract<JobAction, { type: "flow" }>;
  projectId: string;
  webhook: boolean;
  onChange: (action: JobAction) => void;
}) {
  const id = useId();
  const { data, error, isFetching } = useSavedFlows(projectId);
  const flows = data?.flows ?? [];
  if (!projectId)
    return (
      <p className="text-sm text-muted-foreground">Choose a project to see its saved flows.</p>
    );
  if (error)
    return (
      <p role="alert" className="text-error">
        {error.message}
      </p>
    );
  return (
    <>
      <label className="block text-sm">
        Saved flow
        <select
          required
          className="mt-1 w-full min-h-11 sm:min-h-8 rounded-md border border-control-border bg-background px-3 text-base sm:text-sm"
          value={action.flow_id}
          data-testid="job-flow-id"
          onChange={(e) => onChange({ ...action, flow_id: e.target.value })}
        >
          <option value="">
            {isFetching ? "Loading flows…" : flows.length ? "Choose flow" : "No saved flows"}
          </option>
          {flows.map((flow) => (
            <option key={flow.id} value={flow.id}>
              {flow.definition.name} · v{flow.revision}
            </option>
          ))}
        </select>
      </label>
      {webhook && (
        <>
          <div className="flex gap-1 items-center">
            <span className="text-sm">
              {action.event ? "Signal a waiting run" : "Start a new run"}
            </span>
            <HelpPopover label="Flow webhook" testId="job-flow-help">
              Leave event blank to start a flow. Set an event and the path to a matching value in
              the signed payload to resume a waiting run.
            </HelpPopover>
          </div>
          <label className="block text-sm" htmlFor={`${id}-event`}>
            Event (optional)
            <Input
              id={`${id}-event`}
              maxLength={128}
              value={action.event ?? ""}
              data-testid="job-flow-event"
              placeholder="deployed"
              onChange={(e) => onChange({ ...action, event: e.target.value || undefined })}
            />
          </label>
          <label className="block text-sm" htmlFor={`${id}-correlation`}>
            Correlation path {action.event ? "" : "(optional)"}
            <Input
              id={`${id}-correlation`}
              maxLength={200}
              value={action.correlation ?? ""}
              required={!!action.event}
              data-testid="job-flow-correlation"
              placeholder="deployment.id"
              onChange={(e) => onChange({ ...action, correlation: e.target.value || undefined })}
            />
          </label>
        </>
      )}
    </>
  );
}

export function JobActionFields({
  value,
  onChange,
  executionHost,
  cwd,
  projectId,
  webhook,
  taskPickup,
}: {
  value: JobAction;
  onChange: (action: JobAction) => void;
  executionHost?: string | null | undefined;
  cwd?: string | undefined;
  projectId: string;
  webhook: boolean;
  taskPickup: boolean;
}): ReactElement {
  const id = useId();
  return (
    <section className="space-y-3 border-y border-border py-4" data-testid="job-action-fields">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-type`}>What should this job do?</Label>
        <select
          id={`${id}-type`}
          data-testid="job-action-type"
          disabled={taskPickup}
          className="w-full min-h-11 sm:min-h-8 rounded-md border border-control-border bg-background px-3 text-base sm:text-sm"
          value={value.type}
          onChange={(event) => {
            if (event.target.value === "command") onChange({ type: "command", command: "" });
            if (event.target.value === "agent")
              onChange({ type: "agent", agent: "codex-cli", prompt: "", permissions: "ask" });
            if (event.target.value === "task")
              onChange({ type: "task", title: "", body: "", start_automatically: false });
            if (event.target.value === "flow") onChange({ type: "flow", flow_id: "" });
          }}
        >
          <option value="command">Run command</option>
          <option value="agent">Run agent</option>
          <option value="task">Create task</option>
          <option value="flow">Run a saved flow</option>
        </select>
      </div>
      {value.type === "flow" && (
        <FlowAction
          key={projectId}
          action={value}
          projectId={projectId}
          webhook={webhook}
          onChange={onChange}
        />
      )}
      {value.type === "command" && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-command`}>Command</Label>
          <Textarea
            id={`${id}-command`}
            aria-label="Command"
            data-testid="job-command-input"
            value={value.command}
            onChange={(event) => onChange({ ...value, command: event.target.value })}
            rows={3}
            placeholder="bun run build"
            required
          />
        </div>
      )}
      {value.type === "agent" && (
        <>
          {value.memory_digest && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1">
                <Label htmlFor={`${id}-native`}>Native project memory</Label>
                <HelpPopover label="Native project memory" testId="job-native-help" side="top">
                  Learn checks project facts from local Claude and Codex notes against committed
                  files. Off skips native review. Separate sharing rules still apply.
                </HelpPopover>
              </div>
              <select
                id={`${id}-native`}
                data-testid="job-native-mode"
                className="w-full min-h-11 sm:min-h-8 rounded-md border border-control-border bg-background px-3 text-base sm:text-sm"
                value={value.memory_digest.native_mode ?? "off"}
                onChange={(event) => {
                  const native_mode = NativeMemoryMode.parse(event.target.value);
                  if (!value.memory_digest) return;
                  onChange({ ...value, memory_digest: { ...value.memory_digest, native_mode } });
                }}
              >
                <option value="off">Off</option>
                <option value="learn">Learn</option>
                <option value="maintain">Learn &amp; Maintain</option>
              </select>
              {value.memory_digest.native_mode === "maintain" && (
                <p className="text-sm text-foreground" data-testid="job-native-warning">
                  ORC can correct verified port numbers in this project’s Claude notes.
                </p>
              )}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Agent and model</Label>
            <div className="min-w-0">
              <JobAgentPicker value={value} onChange={onChange} host={executionHost} cwd={cwd} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-prompt`}>Instructions</Label>
            <Textarea
              id={`${id}-prompt`}
              data-testid="job-agent-prompt"
              value={value.prompt}
              onChange={(event) => onChange({ ...value, prompt: event.target.value })}
              required
              rows={4}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <AgentRunAccessFields
              value={value}
              onChange={(patch) => onChange({ ...value, ...patch })}
              testId="job-agent"
              help="Jobs run unattended: tool requests the permission level does not cover are denied. Read-only limits the agent to reading and searching."
            />
            <div className="grid min-w-0 gap-1 text-sm">
              <label htmlFor={`${id}-mcp`}>ORC tools</label>
              <select
                id={`${id}-mcp`}
                data-testid="job-agent-mcp"
                className="w-full min-h-8 rounded-md border border-control-border bg-background px-3 text-sm"
                value={value.mcp ?? "none"}
                onChange={(event) => {
                  const { mcp: _, ...rest } = value;
                  const mcp = event.target.value as NonNullable<typeof value.mcp>;
                  onChange(mcp === "none" ? rest : { ...rest, mcp });
                }}
              >
                <option value="none">None</option>
                <option value="meta">Meta</option>
                <option value="full">Full</option>
                <option value="restricted">Restricted</option>
              </select>
            </div>
          </div>
        </>
      )}
      {value.type === "task" && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-title`}>Task title</Label>
            <Input
              id={`${id}-title`}
              data-testid="job-task-title"
              value={value.title}
              onChange={(event) => onChange({ ...value, title: event.target.value })}
              required
              maxLength={200}
            />
          </div>
          <MarkdownFormField
            label="Task instructions"
            id={`${id}-body`}
            data-testid="job-task-body"
            value={value.body}
            onChange={(body) => onChange({ ...value, body })}
            rows={4}
          />
          <div className="flex items-center gap-1">
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                data-testid="job-task-autostart"
                checked={value.start_automatically}
                onChange={(event) =>
                  onChange({ ...value, start_automatically: event.target.checked })
                }
              />
              Start the task flow automatically
            </label>
            <HelpPopover label="Automatic task start" testId="job-task-autostart-help">
              Creates a task in this job's project. Automatic start is off by default; the task
              waits for a manual flow start.
            </HelpPopover>
          </div>
          {value.start_automatically && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-flow`}>Flow (blank uses the configured default)</Label>
              <Input
                id={`${id}-flow`}
                data-testid="job-task-flow"
                value={value.flow_name ?? ""}
                onChange={(event) =>
                  onChange({ ...value, flow_name: event.target.value || undefined })
                }
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
