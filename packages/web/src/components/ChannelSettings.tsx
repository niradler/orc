import type { AgentDefinition } from "@orcai/core/agent-instances";
import {
  CHANNEL_ANY,
  ChannelCommandsSchema,
  type ChannelCondition,
  type ChannelConnection,
  ChannelConnectionSchema,
  type ChannelProviderId,
  type ChannelProviderInfo,
  ChannelReadChatsSchema,
  type ChannelRoute,
  ChannelRouteSchema,
  type ChannelTarget,
  ChannelTargetSchema,
  type ChannelView,
  channelCommands,
  channelReadChats,
  isChannelCatchAll,
  validChannelCondition,
} from "@orcai/core/channels";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, LoaderCircle, Pencil, Trash2 } from "lucide-react";
import { cloneElement, type ReactElement, useId, useState } from "react";
import { api } from "@/api/client";
import { AgentRunEditor, permissionLabels } from "@/components/AgentRunEditor";
import {
  ChannelConditionBuilder,
  channelConditionSummary,
} from "@/components/ChannelConditionBuilder";
import {
  ChannelNotificationFilters,
  ChannelNotificationSettings,
} from "@/components/ChannelNotificationSettings";
import { ChannelRetryList } from "@/components/ChannelRetryList";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useEnabledAgents } from "@/hooks/useAgents";
import { useBackends } from "@/hooks/useBackends";
import { useJobs } from "@/hooks/useJobs";
import { viewingPeer } from "@/lib/orc-servers";

const conditionDefault: ChannelCondition = { field: "is_direct", op: "is", value: true };
const defaultRouteCondition: ChannelCondition = {
  all: [{ field: "kind", op: "is", value: "message" }, conditionDefault],
};
const githubRouteCondition: ChannelCondition = { field: "is_mention", op: "is", value: true };
const control = "form-control form-control-single w-full";
const sessionLabels = {
  continue: "Continue the conversation",
  thread: "New session per thread",
  message: "New session per message",
} as const;
type Project = { id: string; name: string; scope?: string | null };
type Reply = Extract<ChannelRoute["action"], { type: "agent" }>;
type AssistantReply = Reply & { instance_id: string };

function isAssistant(action: ChannelRoute["action"]): action is AssistantReply {
  return action.type === "agent" && !!action.instance_id;
}
function assistantReply(project_id: string, instance_id = "assistant"): AssistantReply {
  return {
    type: "agent",
    agent: "default",
    instance_id,
    project_id,
    permissions: "read_only",
    session: "continue",
  };
}
function assistantName(id: string) {
  return id === "assistant" ? "ORC Assistant" : `Agent · ${id}`;
}
function targetValue(action: Reply) {
  return action.instance_id ? `assistant:${action.instance_id}` : action.agent;
}
function changeTarget(current: Reply, target: string): Reply {
  if (target === targetValue(current)) return current;
  const { project_id, session } = current;
  if (target.startsWith("assistant:"))
    return {
      ...assistantReply(project_id, target.slice("assistant:".length)),
      session,
      permissions: current.permissions === "read_only" ? "read_only" : "ask",
    };
  return {
    type: "agent",
    agent: target,
    project_id,
    session,
    permissions: current.permissions === "read_only" ? "read_only" : "ask",
  };
}
function AssistantOptions({
  instances,
  selected,
}: {
  instances: AgentDefinition[];
  selected: ChannelRoute["action"];
}) {
  const ids = new Set(["assistant", ...instances.map((i) => i.id)]);
  return (
    <>
      {Array.from(ids, (id) => (
        <option key={id} value={`assistant:${id}`}>
          {id === "assistant" ? "Use ORC Assistant" : assistantName(id)}
        </option>
      ))}
      {isAssistant(selected) && !ids.has(selected.instance_id) && (
        <option disabled value={targetValue(selected)}>
          {selected.instance_id} (unavailable)
        </option>
      )}
    </>
  );
}

function AssistantAccess({
  action,
  instances,
  testId,
}: {
  action: AssistantReply;
  instances: AgentDefinition[];
  testId: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1 text-sm">
      <span className="min-w-0 break-words text-muted-foreground">
        {action.session === "message" ? "New side session per message" : "Side session per chat"}
      </span>
      <HelpPopover label="Agent side session" testId={`${testId}-context-help`}>
        Runs with this agent's memory, tools and rules. Only approved senders. Approvals appear here
        as buttons.
      </HelpPopover>
      {!instances.some((item) => item.id === action.instance_id) && (
        <p role="alert" className="text-error">
          Choose an available persistent agent.
        </p>
      )}
    </div>
  );
}
function routeActionLabel(route: Pick<ChannelRoute, "action">, projects: Project[]): string {
  const action = route.action;
  if (action.type === "ignore") return "Ignore silently · no agent starts";
  if (action.type === "job") return `Run job ${action.job_id} · reply with its output`;
  const project = projects.find((project) => project.id === action.project_id);
  if (action.instance_id)
    return `${assistantName(action.instance_id)} · ${sessionLabels[action.session]} · Side session`;
  return `${action.profile ? `Profile: ${action.profile} · ` : ""}Agent: ${action.agent} · Project: ${project?.name ?? action.project_id} · ${sessionLabels[action.session]}${action.permissions !== "ask" ? ` · ${permissionLabels[action.permissions]}` : ""}${action.model ? ` · Model: ${action.model}` : ""}`;
}

function connectionDraft(view: ChannelView): ChannelConnection {
  const {
    status: _status,
    identity: _identity,
    error: _error,
    credentials: _credentials,
    ...data
  } = view;
  return ChannelConnectionSchema.parse({ ...data, credentials: {} });
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-primary"
      />
      {label}
    </label>
  );
}
function Field({
  label,
  help,
  children,
}: {
  label: string;
  help?: ReactElement;
  children: ReactElement<{ id?: string }>;
}) {
  const id = useId();
  const control = cloneElement(children, { id });
  if (help)
    return (
      <div className="grid min-w-0 gap-1 text-sm">
        <div className="flex items-center gap-1">
          <label htmlFor={id}>{label}</label>
          {help}
        </div>
        {control}
      </div>
    );
  return (
    <label htmlFor={id} className="grid min-w-0 gap-1 text-sm">
      <span>{label}</span>
      {control}
    </label>
  );
}

function TargetEditor({
  provider,
  value,
  projects,
  onSave,
  onCancel,
}: {
  provider: ChannelProviderId;
  value: ChannelTarget;
  projects: Project[];
  onSave: (v: ChannelTarget) => void;
  onCancel: () => void;
}) {
  const [target, setTarget] = useState(value);
  const github = provider === "github";
  const [error, setError] = useState("");
  return (
    <div className="space-y-3 border-t border-border py-3" data-testid="channel-target-editor">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Recipient alias">
          <Input
            data-testid="channel-target-id"
            value={target.id}
            onChange={(e) => setTarget({ ...target, id: e.target.value })}
          />
        </Field>
        <Field label="Display name">
          <Input
            data-testid="channel-target-name"
            value={target.name}
            onChange={(e) => setTarget({ ...target, name: e.target.value })}
          />
        </Field>
        <Field label={github ? "Repository" : "Provider chat / channel ID"}>
          <Input
            data-testid="channel-target-chat"
            value={target.chat_id === CHANNEL_ANY ? "" : target.chat_id}
            disabled={github || target.chat_id === CHANNEL_ANY}
            placeholder={target.chat_id === CHANNEL_ANY ? "Any chat" : ""}
            onChange={(e) => setTarget({ ...target, chat_id: e.target.value })}
          />
        </Field>
        <Field label={github ? "Issue or PR number (optional)" : "Thread ID (optional)"}>
          <Input
            data-testid="channel-target-thread"
            value={target.thread_id ?? ""}
            onChange={(e) => {
              const { thread_id: _thread, ...rest } = target;
              setTarget(e.target.value ? { ...rest, thread_id: e.target.value } : rest);
            }}
          />
        </Field>
      </div>
      <Field label="Approved sender IDs (comma separated)">
        <Input
          data-testid="channel-target-users"
          value={target.user_ids.filter((id) => id !== CHANNEL_ANY).join(", ")}
          onChange={(e) =>
            setTarget({
              ...target,
              user_ids: [
                ...(target.user_ids.includes(CHANNEL_ANY) ? [CHANNEL_ANY] : []),
                ...e.target.value.split(",").map((s) => s.trim()),
              ],
            })
          }
        />
      </Field>
      {!github && (
        <div className="flex flex-wrap items-center gap-x-5">
          <Check
            label="Any chat"
            checked={target.chat_id === CHANNEL_ANY}
            onChange={(v) =>
              setTarget(
                v
                  ? {
                      ...target,
                      chat_id: CHANNEL_ANY,
                      attention: false,
                      notifications: undefined,
                      thread_id: undefined,
                    }
                  : { ...target, chat_id: "" },
              )
            }
          />
          <Check
            label="Any sender"
            checked={target.user_ids.includes(CHANNEL_ANY)}
            onChange={(v) => {
              const named = target.user_ids.filter((id) => id !== CHANNEL_ANY);
              setTarget({ ...target, user_ids: v ? [CHANNEL_ANY, ...named] : named });
            }}
          />
          <HelpPopover label="Any chat and any sender" testId="channel-target-any-help">
            Lets people other than you reach the agent, for example every DM to the bot. They get
            replies only: no chat controls, commands, approvals or notifications. Pair it with a
            read-only rule and an agent profile whose tools are limited.
          </HelpPopover>
        </div>
      )}
      <div className="flex flex-wrap gap-x-5">
        <Check
          label="Allow outbound"
          checked={target.outbound}
          onChange={(v) => setTarget({ ...target, outbound: v })}
        />
        <Check
          label="Allow inbound"
          checked={target.inbound}
          onChange={(v) => setTarget({ ...target, inbound: v })}
        />
        {!github && (
          <Check
            label="Interactive questions and approvals"
            checked={target.attention}
            onChange={(v) => setTarget({ ...target, attention: v })}
          />
        )}
      </div>
      {(!github || target.thread_id) && (
        <ChannelNotificationFilters
          target={target}
          projects={projects}
          onChange={(notifications) => setTarget({ ...target, notifications })}
        />
      )}
      <details>
        <summary className="min-h-11 cursor-pointer py-3 text-sm">
          <span className="inline-flex items-center gap-1">
            Project restrictions ({target.project_ids.length || "all projects"})
            <HelpPopover label="Project restrictions" testId="channel-target-projects-help">
              No selection allows all projects. Inbound always requires approved sender IDs.
            </HelpPopover>
          </span>
        </summary>
        <div className="flex flex-wrap gap-x-4">
          {projects.map((p) => (
            <Check
              key={p.id}
              label={p.name}
              checked={target.project_ids.includes(p.id)}
              onChange={(v) =>
                setTarget({
                  ...target,
                  project_ids: v
                    ? [...target.project_ids, p.id]
                    : target.project_ids.filter((id) => id !== p.id),
                })
              }
            />
          ))}
        </div>
      </details>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          data-testid="channel-target-apply"
          onClick={() => {
            try {
              const parsed = ChannelTargetSchema.parse({
                ...target,
                user_ids: target.user_ids.filter(Boolean),
              });
              if (parsed.inbound && !parsed.user_ids.length)
                throw new Error("Inbound requires at least one approved sender ID.");
              onSave(parsed);
            } catch (e) {
              setError(e instanceof Error ? e.message : "Invalid recipient");
            }
          }}
        >
          Apply recipient
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function RouteEditor({
  instances,
  value,
  projects,
  onSave,
  onCancel,
}: {
  value: ChannelRoute;
  instances: AgentDefinition[];
  projects: Project[];
  onSave: (v: ChannelRoute) => void;
  onCancel: () => void;
}) {
  const [route, setRoute] = useState(value);
  const [error, setError] = useState("");
  const [conditionValid, setConditionValid] = useState(validChannelCondition(value.condition));
  const jobs = useJobs();
  return (
    <div className="space-y-3 border-t border-border py-3" data-testid="channel-route-editor">
      <Field label="Rule name">
        <Input
          data-testid="channel-route-name"
          value={route.name}
          onChange={(e) => setRoute({ ...route, name: e.target.value })}
        />
      </Field>
      <div className="flex items-center gap-1">
        <Check
          label="Rule enabled"
          checked={route.enabled}
          onChange={(v) => setRoute({ ...route, enabled: v })}
        />
        {isChannelCatchAll(route.condition) && (
          <HelpPopover label="Fallback rule" testId="channel-route-fallback-help">
            Runs only when no enabled rule above matches. Recipient and project permissions still
            apply.
          </HelpPopover>
        )}
      </div>
      {!isChannelCatchAll(route.condition) && validChannelCondition(value.condition) && (
        <ChannelConditionBuilder
          value={value.condition}
          onChange={(condition) => setRoute({ ...route, condition })}
          onValidity={setConditionValid}
        />
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Then">
          <select
            aria-label="Route action"
            data-testid="channel-route-action"
            className={control}
            value={isAssistant(route.action) ? targetValue(route.action) : route.action.type}
            onChange={(e) =>
              setRoute({
                ...route,
                action:
                  e.target.value === "ignore"
                    ? { type: "ignore" }
                    : e.target.value === "job"
                      ? { type: "job", job_id: jobs.data?.[0]?.id ?? "" }
                      : changeTarget(
                          route.action.type === "agent"
                            ? route.action
                            : assistantReply(projects[0]?.id ?? ""),
                          e.target.value === "agent" ? "default" : e.target.value,
                        ),
              })
            }
          >
            <AssistantOptions instances={instances} selected={route.action} />
            <option value="agent">Chat Settings or custom agent</option>
            <option value="job">Run job</option>
            <option value="ignore">Ignore silently</option>
          </select>
        </Field>
        {route.action.type === "job" && (
          <Field label="Job">
            <select
              data-testid="channel-route-job"
              className={control}
              value={route.action.job_id}
              onChange={(e) =>
                setRoute({ ...route, action: { type: "job", job_id: e.target.value } })
              }
            >
              <option value="">Choose a job</option>
              {jobs.data?.map((job) => (
                <option key={job.id} value={job.id}>
                  {job.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {route.action.type === "agent" && (
          <>
            <Field label="Project">
              <select
                data-testid="channel-route-project"
                className={control}
                value={route.action.project_id}
                onChange={(e) => {
                  if (route.action.type === "agent")
                    setRoute({ ...route, action: { ...route.action, project_id: e.target.value } });
                }}
              >
                <option value="">Choose a project</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Session">
              <select
                data-testid="channel-route-session"
                className={control}
                value={route.action.session}
                onChange={(e) => {
                  if (route.action.type === "agent")
                    setRoute({
                      ...route,
                      action: {
                        ...route.action,
                        session: e.target.value as keyof typeof sessionLabels,
                      },
                    });
                }}
              >
                {Object.entries(sessionLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </>
        )}
      </div>
      {isAssistant(route.action) && (
        <AssistantAccess testId="channel-route" instances={instances} action={route.action} />
      )}
      {route.action.type === "agent" && !route.action.instance_id && (
        <details>
          <summary
            data-testid="channel-route-agent-settings"
            className="min-h-11 cursor-pointer py-3 text-sm"
          >
            Agent and permissions ·{" "}
            {route.action.agent === "default" ? "Default agent" : route.action.agent}
          </summary>
          <AgentRunEditor
            testId="channel-route-run"
            value={route.action}
            onChange={(action) => setRoute({ ...route, action })}
          />
        </details>
      )}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          data-testid="channel-route-apply"
          disabled={
            !conditionValid ||
            (isAssistant(route.action) &&
              !instances.some(
                (i) => isAssistant(route.action) && i.id === route.action.instance_id,
              ))
          }
          onClick={() => {
            try {
              const parsed = ChannelRouteSchema.safeParse(route);
              if (!parsed.success) {
                const field = parsed.error.issues[0]?.path[0];
                setError(
                  field === "name"
                    ? "Give this rule a name."
                    : field === "action"
                      ? route.action.type === "job"
                        ? "Choose a job."
                        : "Choose a project and a valid agent, model and profile."
                      : "Complete the rule conditions.",
                );
                return;
              }
              onSave(parsed.data);
            } catch (e) {
              setError(e instanceof Error ? e.message : "Invalid rule");
            }
          }}
        >
          Apply rule
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function ConnectionEditor({
  instances,
  draft,
  connected,
  provider,
  projects,
  saved,
  update,
  run,
  onClose,
  onRemoved,
}: {
  draft: ChannelConnection;
  instances: AgentDefinition[];
  connected: boolean;
  provider: ChannelProviderInfo;
  projects: Project[];
  saved?: ChannelView;
  update: (v: ChannelConnection) => void;
  run: (work: () => Promise<string>) => Promise<void>;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const client = useQueryClient();
  const [target, setTarget] = useState<{ original: string | null; value: ChannelTarget } | null>(
    null,
  );
  const [rule, setRule] = useState<ChannelRoute | null>(null);
  const [replyTarget, setReplyTarget] = useState<string | null>(null);
  const [reply, setReply] = useState<Reply>(() => assistantReply(""));
  const recipient = draft.targets.find((t) => t.id === replyTarget);
  const replyProjects = projects.filter(
    (p) => !recipient?.project_ids.length || recipient.project_ids.includes(p.id),
  );
  const existingReply = draft.routes.find((route) => route.id === `replies-${replyTarget}`);
  const { data: backends } = useBackends();
  const enabled = useEnabledAgents();
  const replyAgents = Array.from(
    new Set([
      "default",
      ...enabled,
      ...(backends?.backends.map((backend) => backend.name) ?? []),
      ...(reply.type === "agent" ? [reply.agent] : []),
    ]),
  );

  const [shortcut, setShortcut] = useState<{
    original: string | null;
    command: string;
    description: string;
    prompt: string;
  } | null>(null);
  const shortcuts = channelCommands(draft.config);
  const setShortcuts = (commands: typeof shortcuts) => {
    const next = { ...draft.config, commands };
    update({ ...draft, config: next });
    setConfigText(JSON.stringify(next, null, 2));
  };
  const [pair, setPair] = useState<{ id: string; url: string; message: string } | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [configText, setConfigText] = useState(JSON.stringify(draft.config, null, 2));
  const [configError, setConfigError] = useState("");
  const savedReadChats = ChannelReadChatsSchema.safeParse(draft.config.read_chats ?? []);
  const readChats = savedReadChats.success ? savedReadChats.data : [];
  const [readText, setReadText] = useState(
    readChats.filter((chat) => chat !== CHANNEL_ANY).join(", "),
  );
  const [choosingReads, setChoosingReads] = useState(false);
  const reading = readChats.includes(CHANNEL_ANY)
    ? "all"
    : readChats.length || choosingReads
      ? "chosen"
      : "off";
  const setReadChats = (read_chats: string[]) => {
    const config = { ...draft.config, read_chats };
    update({ ...draft, config });
    setConfigText(JSON.stringify(config, null, 2));
  };
  const chatIds = (text: string) => [
    ...new Set(
      text
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id && id !== CHANNEL_ANY),
    ),
  ];
  const pairState = useQuery({
    queryKey: ["channel-pairing", pair?.id],
    queryFn: () => api.channels.pairing(pair?.id ?? ""),
    enabled: !!pair,
  });
  const agentReading = provider.reading;
  const github = draft.provider === "github";
  const signedWebhook = github && draft.config.transport === "webhook";
  const webhookUrl = `${viewingPeer() ? "https://<this ORC's own address>" : window.location.origin}/webhooks/github-channels/${encodeURIComponent(draft.id)}`;
  const [probe, setProbe] = useState({
    sender: "",
    chat: "",
    thread: "",
    text: "",
    is_direct: !github,
    is_mention: false,
  });
  const [preview, setPreview] = useState<{ message: string; error?: boolean }>();
  const [previewing, setPreviewing] = useState(false);
  const updateProbe = (changes: Partial<typeof probe>) => {
    setProbe({ ...probe, ...changes });
    setPreview(undefined);
  };
  const previewRule = async () => {
    setPreviewing(true);
    setPreview(undefined);
    try {
      const [saved, result] = await Promise.all([
        api.channels.list(),
        api.channels.routeTest(draft.id, {
          ...probe,
          ...(github
            ? {
                chat: String(draft.config.repository ?? "")
                  .trim()
                  .toLowerCase(),
                is_mention: /^\/orc(?:\s|$)/i.test(probe.text.trim()),
              }
            : {}),
          thread: probe.thread.trim() || undefined,
        }),
      ]);
      const action = ChannelRouteSchema.shape.action.safeParse(result.action);
      const matched = saved
        .find((channel) => channel.id === draft.id)
        ?.routes.find((route) => route.id === result.route_id);
      const blocked = {
        destination: "No inbound recipient covers this conversation.",
        sender: "This sender is outside the recipient’s approved list.",
        project: "The matched rule’s project is outside the recipient’s allowed projects.",
      };
      const message = result.blocked_by
        ? blocked[result.blocked_by]
        : matched && action.success
          ? `${isChannelCatchAll(matched.condition) ? "Otherwise" : `Matched ${matched.name}`} · ${routeActionLabel({ action: action.data }, projects)}`
          : github
            ? "No matching rule. ORC stays silent."
            : "No matching rule. ORC shows setup guidance.";
      setPreview({ message });
    } catch (error) {
      setPreview({
        message: error instanceof Error ? error.message : "Could not preview the saved rules.",
        error: true,
      });
    } finally {
      setPreviewing(false);
    }
  };

  const ruleEditor = rule && (
    <RouteEditor
      key={rule.id}
      instances={instances}
      value={rule}
      projects={projects}
      onCancel={() => setRule(null)}
      onSave={(value) => {
        const exists = draft.routes.some((r) => r.id === value.id);
        const routes = exists
          ? draft.routes.map((r) => (r.id === value.id ? value : r))
          : isChannelCatchAll(value.condition)
            ? [...draft.routes, value]
            : [
                ...draft.routes.filter((r) => !isChannelCatchAll(r.condition)),
                value,
                ...draft.routes.filter((r) => isChannelCatchAll(r.condition)),
              ];
        update({ ...draft, routes });
        setRule(null);
      }}
    />
  );
  const setupSteps = (
    <ol className="list-decimal space-y-1 pl-5" data-testid="channel-setup-steps">
      {provider.setup.map((step) => (
        <li key={step}>{step}</li>
      ))}
    </ol>
  );
  const fallback = draft.routes.find((route) => isChannelCatchAll(route.condition));
  return (
    <div className="space-y-4 border-t border-border pt-4" data-testid="channel-editor">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-medium">
          {draft.revision ? "Edit connection" : "Set up connection"}
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            data-testid="channel-save"
            disabled={!!target || !!rule || !!shortcut || !!replyTarget || !!configError}
            onClick={() =>
              void run(async () => {
                if (reading === "chosen" && !readChats.length)
                  throw new Error(
                    "Agent reading has no chosen conversations. Add at least one, or set it to Off.",
                  );
                const result = await api.channels.save(draft);
                update(connectionDraft(result));
                setConfigText(JSON.stringify(result.config, null, 2));
                setChoosingReads(false);
                setReadText(
                  channelReadChats(result.config)
                    .filter((chat) => chat !== CHANNEL_ANY)
                    .join(", "),
                );
                await client.invalidateQueries({ queryKey: ["channels"] });
                return result.error ? `Saved. ${result.error}` : "Connection saved.";
              })
            }
          >
            Save connection
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
      <Tabs defaultValue="connection" activationMode="automatic">
        <TabsList
          aria-label="Channel configuration"
          className="mb-2 flex w-full justify-start gap-0.5 overflow-x-auto p-0 sm:w-auto"
        >
          <TabsTrigger
            value="connection"
            data-testid="channel-connection-tab"
            className="px-2 text-xs sm:px-3 sm:text-sm"
          >
            Connection
          </TabsTrigger>
          <TabsTrigger
            value="recipients"
            data-testid="channel-recipients"
            className="px-2 text-xs sm:px-3 sm:text-sm"
          >
            Recipients ({draft.targets.length})
          </TabsTrigger>
          <TabsTrigger
            value="routing"
            data-testid="channel-routing"
            className="px-2 text-xs sm:px-3 sm:text-sm"
          >
            Routing ({draft.routes.length})
          </TabsTrigger>
          <TabsTrigger
            value="commands"
            data-testid="channel-commands"
            className="px-2 text-xs sm:px-3 sm:text-sm"
          >
            Commands ({shortcuts.length})
          </TabsTrigger>
        </TabsList>
        <TabsContent
          value="connection"
          forceMount
          className="space-y-4 data-[state=inactive]:hidden"
          data-testid="channel-connection-panel"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Connection ID">
              <Input
                data-testid="channel-id"
                disabled={draft.revision > 0}
                value={draft.id}
                onChange={(e) => update({ ...draft, id: e.target.value })}
              />
            </Field>
            <Field label="Name">
              <Input
                data-testid="channel-name"
                value={draft.name}
                onChange={(e) => update({ ...draft, name: e.target.value })}
              />
            </Field>
          </div>
          {!github && (
            <div className="flex items-start gap-1 text-xs text-muted-foreground">
              {setupSteps}
              {draft.provider === "slack-user" && (
                <HelpPopover label="Slack session credentials" testId="channel-slack-user-help">
                  <p>
                    The session cookie is full access to your Slack account — treat it like a
                    password. Stored values are encrypted; environment references keep them out of
                    the database.
                  </p>
                  <p className="mt-2">
                    Trigger keywords default to <code>@orc</code>; set <code>config.triggers</code>{" "}
                    under Provider configuration.
                  </p>
                </HelpPopover>
              )}
            </div>
          )}
          {github && (
            <Field
              label="Repository"
              help={
                <HelpPopover label="GitHub channel setup" testId="channel-github-setup-help">
                  {setupSteps}
                </HelpPopover>
              }
            >
              <Input
                data-testid="channel-github-repository"
                placeholder="owner/repository"
                value={String(draft.config.repository ?? "")}
                onChange={(e) => {
                  const config = { ...draft.config, repository: e.target.value };
                  update({ ...draft, config });
                  setConfigText(JSON.stringify(config, null, 2));
                }}
              />
            </Field>
          )}
          {github && (
            <>
              <Field label="Delivery">
                <select
                  className={control}
                  data-testid="channel-github-transport"
                  value={signedWebhook ? "webhook" : "relay"}
                  onChange={(event) => {
                    const config = { ...draft.config, transport: event.target.value };
                    update({ ...draft, config });
                    setConfigText(JSON.stringify(config, null, 2));
                  }}
                >
                  <option value="webhook">Signed webhook</option>
                  <option value="relay">Development relay</option>
                </select>
              </Field>
              {signedWebhook && (
                <Field label="Webhook URL">
                  <Input
                    data-testid="channel-github-webhook-url"
                    readOnly
                    value={webhookUrl}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </Field>
              )}
            </>
          )}
          {provider.credentials
            .filter((field) => field.key !== "webhook_secret" || signedWebhook)
            .map((field) => {
              const value = draft.credentials[field.key];
              const envRef = value?.startsWith("env:") ? value : undefined;
              const status = saved?.credentials?.[field.key];
              const configured = !!status?.configured;
              const envMissing =
                (envRef && !field.env_set) ||
                (!value && status?.source === "environment" && !configured);
              return (
                <div key={field.key} className="flex flex-wrap items-end gap-2">
                  <div className="w-full min-w-0 sm:w-auto sm:flex-1">
                    <Field label={field.label}>
                      {envRef ? (
                        <Input
                          readOnly
                          data-testid={`channel-credential-${field.key}`}
                          value={envRef}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                      ) : (
                        <Input
                          autoComplete="off"
                          type="password"
                          data-testid={`channel-credential-${field.key}`}
                          value={value ?? ""}
                          placeholder={
                            configured
                              ? "Leave blank to keep the configured credential"
                              : status?.source === "environment"
                                ? `Enter ${field.label.toLowerCase()} or set ${field.env}`
                                : `Enter ${field.label.toLowerCase()}`
                          }
                          onChange={(e) =>
                            update({
                              ...draft,
                              credentials: { ...draft.credentials, [field.key]: e.target.value },
                            })
                          }
                        />
                      )}
                    </Field>
                    {envMissing && (
                      <p role="alert" className="mt-1 text-xs text-error">
                        {field.env} is not set on the server. Set it or enter a value instead.
                      </p>
                    )}
                  </div>
                  {envRef ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() =>
                        update({
                          ...draft,
                          credentials: { ...draft.credentials, [field.key]: "" },
                        })
                      }
                    >
                      Enter a value
                    </Button>
                  ) : (
                    field.env_set && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          update({
                            ...draft,
                            credentials: { ...draft.credentials, [field.key]: `env:${field.env}` },
                          })
                        }
                      >
                        Use {field.env}
                      </Button>
                    )
                  )}
                </div>
              );
            })}
          {draft.provider === "slack-user" && (
            <Button
              type="button"
              variant="outline"
              data-testid="channel-slack-user-fill"
              onClick={() =>
                void run(async () => {
                  const session = await api.channels.slackUserSession();
                  update({
                    ...draft,
                    credentials: {
                      ...draft.credentials,
                      token: session.token,
                      cookie: session.cookie,
                    },
                  });
                  return "Filled the token and cookie from the local Slack app.";
                })
              }
            >
              Fill from local Slack
            </Button>
          )}
          {draft.provider === "slack-user" && (
            <details className="text-xs text-muted-foreground">
              <summary className="flex min-h-11 cursor-pointer items-center sm:min-h-8">
                Manual token and cookie
              </summary>
              <p className="pb-2">
                Open app.slack.com → DevTools → Console for <code>TS.boot_data.api_token</code>{" "}
                (xoxc), then Application → Cookies → <code>d</code> (xoxd).
              </p>
            </details>
          )}
          {draft.provider === "slack" && (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const manifest = await api.channels.manifest();
                  await navigator.clipboard.writeText(JSON.stringify(manifest, null, 2));
                  return "Slack app manifest copied. Create an app at api.slack.com/apps using this manifest.";
                })
              }
            >
              Copy Slack app manifest
            </Button>
          )}
          {agentReading.read.available ? (
            <>
              <Field
                label="Agent reading"
                help={
                  <HelpPopover label="Agent reading" testId="channel-read-help">
                    Lets agents in every project read messages through this connection. Chosen
                    conversations keeps the rest private. {agentReading.chat_help}
                  </HelpPopover>
                }
              >
                <select
                  className={control}
                  data-testid="channel-read-access"
                  value={reading}
                  onChange={(event) => {
                    setChoosingReads(event.target.value === "chosen");
                    setReadChats(
                      event.target.value === "all"
                        ? [CHANNEL_ANY]
                        : event.target.value === "chosen"
                          ? chatIds(readText)
                          : [],
                    );
                  }}
                >
                  <option value="off">Off</option>
                  <option value="chosen">Chosen conversations</option>
                  <option value="all">Everything this connection can see</option>
                </select>
              </Field>
              {reading === "chosen" && (
                <Field label={agentReading.chat_label}>
                  <Input
                    data-testid="channel-read-chats"
                    placeholder={agentReading.chat_placeholder}
                    value={readText}
                    onChange={(event) => {
                      setChoosingReads(true);
                      setReadText(event.target.value);
                      setReadChats(chatIds(event.target.value));
                    }}
                  />
                </Field>
              )}
              {reading === "all" && (
                <p
                  role="status"
                  data-testid="channel-read-everything"
                  className="text-sm text-muted-foreground"
                >
                  Agents in every project can read {agentReading.everything}.
                </p>
              )}
              {!agentReading.search.available && (
                <p
                  data-testid="channel-search-unavailable"
                  className="text-sm text-muted-foreground"
                >
                  {agentReading.search.note}
                </p>
              )}
            </>
          ) : (
            <div data-testid="channel-read-unavailable" className="space-y-1 text-sm">
              <p className="font-medium">Agent reading is not available</p>
              <p className="text-muted-foreground">{agentReading.read.note}</p>
            </div>
          )}
          <details>
            <summary className="min-h-11 cursor-pointer py-3 text-sm">
              <span className="inline-flex items-center gap-1">
                Provider configuration (advanced)
                <HelpPopover label="Provider configuration" testId="channel-provider-config-help">
                  Set connection-wide native message options under message_defaults. Per-message
                  overrides take precedence. Keep credentials in the credential fields above.
                </HelpPopover>
              </span>
            </summary>
            <textarea
              aria-label="Provider configuration JSON"
              className="form-control min-h-28 w-full font-mono text-xs"
              value={configText}
              onChange={(e) => {
                setConfigText(e.target.value);
                try {
                  const parsed = ChannelConnectionSchema.parse({
                    ...draft,
                    config: JSON.parse(e.target.value),
                  });
                  update(parsed);
                  setConfigError("");
                } catch {
                  setConfigError("Enter a valid JSON object for provider configuration.");
                }
              }}
            />
            {configError && (
              <p role="alert" className="text-sm text-error">
                {configError}
              </p>
            )}
          </details>
          <Check
            label="Connection enabled"
            checked={draft.enabled}
            onChange={(enabled) => update({ ...draft, enabled })}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const identity = await api.channels.verify(draft.id);
                  return `Verified ${identity.name} (${identity.id}).`;
                })
              }
            >
              Verify identity
            </Button>
            {draft.provider !== "github" && (
              <Button
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const result = await api.channels.pair(draft.id);
                    setPair(result);
                    return draft.provider === "telegram"
                      ? "Open the pairing link, start the bot, then confirm the recipient here."
                      : draft.provider === "slack-user"
                        ? "Open your workspace, send the pairing text below in a direct message to yourself, then confirm the recipient here."
                        : "Open your workspace, message the ORC app with the pairing text below, then confirm the recipient here.";
                  })
                }
              >
                Pair my {draft.provider === "telegram" ? "Telegram" : "Slack"}
              </Button>
            )}
          </div>
          {draft.revision > 0 && (
            <div className="flex items-center gap-1 border-t border-border pt-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="channel-remove"
                onClick={() => setRemoveOpen(true)}
                className="text-error"
              >
                <Trash2 size={14} />
                Remove connection
              </Button>
              <HelpPopover label="Remove connection" testId="channel-remove-help">
                Stops the connection and deletes its recipients, routing rules and stored
                credentials. This cannot be undone.
              </HelpPopover>
            </div>
          )}
          {pair && (
            <div className="space-y-2 border-l-2 border-border pl-3">
              <a
                href={pair.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center underline"
              >
                {draft.provider === "telegram"
                  ? "Open Telegram pairing link"
                  : "Open Slack workspace"}
              </a>
              {draft.provider !== "telegram" && (
                <div>
                  <p className="text-sm">
                    {draft.provider === "slack-user"
                      ? "Send this text in a direct message to yourself (the “you” conversation):"
                      : "Send this text in a direct message to the ORC app:"}
                  </p>
                  <code className="break-all text-xs">{pair.message}</code>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      void run(async () => {
                        await navigator.clipboard.writeText(pair.message);
                        return "Pairing text copied.";
                      })
                    }
                  >
                    Copy pairing text
                  </Button>
                </div>
              )}
              {pairState.error && <p role="alert">{pairState.error.message}</p>}
              {pairState.data?.candidate && !pairState.data.confirmed && (
                <>
                  <p className="text-sm">
                    Confirm user {pairState.data.candidate.user_id} in chat{" "}
                    {pairState.data.candidate.chat_id}. This sets the recipient alias “me”.
                  </p>
                  <Button
                    onClick={() =>
                      void run(async () => {
                        await api.channels.confirmPairing(pair.id);
                        const saved = (await api.channels.list()).find((c) => c.id === draft.id);
                        if (saved) update(connectionDraft(saved));
                        setPair(null);
                        await client.invalidateQueries({ queryKey: ["channels"] });
                        return "Recipient me paired. Enable inbound and add a route to invoke an agent.";
                      })
                    }
                  >
                    Confirm recipient
                  </Button>
                </>
              )}
            </div>
          )}
        </TabsContent>
        <TabsContent
          value="recipients"
          forceMount
          className="space-y-3 data-[state=inactive]:hidden"
          data-testid="channel-recipients-panel"
        >
          <div className="divide-y divide-border">
            {draft.targets.map((t) => (
              <div
                key={t.id}
                className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-1"
              >
                <div className="min-w-0 text-sm">
                  <span className="font-medium">{t.name}</span>
                  <span className="ml-2 text-muted-foreground">
                    {t.id} ·{" "}
                    {t.inbound && t.outbound
                      ? "send + receive"
                      : t.inbound
                        ? "receive only"
                        : "send only"}
                  </span>
                </div>
                <div className="flex gap-1">
                  {t.chat_id === CHANNEL_ANY ? (
                    <span className="self-center text-xs text-muted-foreground">
                      Use Routing for any-chat recipients.
                    </span>
                  ) : (
                    <Button
                      variant="ghost"
                      data-testid={`channel-enable-replies-${t.id}`}
                      onClick={() => {
                        setReplyTarget(t.id);
                        const current = draft.routes.find(
                          (r) => r.id === `replies-${t.id}`,
                        )?.action;
                        const projectId =
                          projects.find(
                            (p) => !t.project_ids.length || t.project_ids.includes(p.id),
                          )?.id ?? "";
                        setReply(current?.type === "agent" ? current : assistantReply(projectId));
                      }}
                    >
                      Set up agent replies
                    </Button>
                  )}
                  <Button variant="ghost" onClick={() => setTarget({ original: t.id, value: t })}>
                    Edit {t.id}
                  </Button>
                  {(draft.provider !== "github" || t.thread_id) && (
                    <Button
                      variant="ghost"
                      onClick={() =>
                        void run(async () => {
                          const r = await api.channels.send({
                            connection: draft.id,
                            target: t.id,
                            message: {
                              text: "**ORC connected**\nYour channel is ready for messages.",
                              format: "markdown",
                              links: [],
                            },
                            idempotency_key: crypto.randomUUID(),
                          });
                          if (r.status !== "accepted") throw new Error(r.error ?? r.status);
                          return `Test accepted by provider. Receipt ${r.id}.`;
                        })
                      }
                    >
                      Test {t.id}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <Button
            variant="outline"
            data-testid="channel-target-add"
            disabled={draft.provider === "github" && !draft.config.repository}
            onClick={() =>
              setTarget({
                original: null,
                value: {
                  id: draft.targets.length ? `recipient-${draft.targets.length + 1}` : "me",
                  name: "",
                  chat_id:
                    draft.provider === "github"
                      ? String(draft.config.repository).trim().toLowerCase()
                      : "",
                  user_ids: [],
                  project_ids: [],
                  inbound: false,
                  outbound: true,
                  attention: false,
                },
              })
            }
          >
            Add recipient
          </Button>
          {replyTarget && (
            <div
              className="space-y-2 border-t border-border py-3"
              data-testid="channel-replies-setup"
            >
              <div className="grid gap-2 sm:grid-cols-2">
                <Field
                  label="Reply project"
                  help={
                    <HelpPopover label="Agent replies" testId="channel-replies-senders-help">
                      Allow approved senders for {replyTarget} to talk to an agent and answer its
                      questions.
                    </HelpPopover>
                  }
                >
                  <select
                    className={control}
                    value={reply.project_id}
                    onChange={(e) => setReply({ ...reply, project_id: e.target.value })}
                    data-testid="channel-replies-project"
                  >
                    <option value="">Choose project</option>
                    {replyProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Reply agent">
                  <select
                    className={control}
                    value={targetValue(reply)}
                    onChange={(e) => setReply(changeTarget(reply, e.target.value))}
                    data-testid="channel-replies-agent"
                  >
                    <AssistantOptions instances={instances} selected={reply} />
                    {replyAgents.map((agent) => (
                      <option key={agent} value={agent}>
                        {agent === "default" ? "Default (Chat Settings)" : agent}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {isAssistant(reply) ? (
                <AssistantAccess testId="channel-replies" instances={instances} action={reply} />
              ) : (
                <Field label="Reply model (optional)">
                  <Input
                    data-testid="channel-replies-model"
                    value={reply.model ?? ""}
                    onChange={(e) => setReply({ ...reply, model: e.target.value || undefined })}
                    placeholder="Use the agent default"
                  />
                </Field>
              )}
              {!replyProjects.length && (
                <p role="alert" className="text-sm text-error">
                  No eligible projects. Check recipient restrictions.
                </p>
              )}
              {existingReply && existingReply.action.type !== "agent" && (
                <p role="alert" className="text-sm text-error">
                  This recipient has a custom rule. Edit it in Routing.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="channel-replies-apply"
                  disabled={
                    !replyProjects.some((p) => p.id === reply.project_id) ||
                    (isAssistant(reply) && !instances.some((i) => i.id === reply.instance_id)) ||
                    !!(existingReply && existingReply.action.type !== "agent")
                  }
                  onClick={() =>
                    void run(async () => {
                      if (!recipient?.user_ids.length)
                        throw new Error("Pair this recipient or add approved sender IDs first.");
                      const rule = ChannelRouteSchema.parse({
                        id: `replies-${recipient.id}`,
                        name: `Replies to ${recipient.name}`,
                        enabled: true,
                        condition: {
                          all: [
                            { field: "kind", op: "is", value: "message" },
                            { field: "chat", op: "is", value: recipient.chat_id },
                            ...(draft.provider === "github"
                              ? [{ field: "is_mention", op: "is", value: true }]
                              : []),
                            ...(recipient.thread_id
                              ? [{ field: "thread", op: "is", value: recipient.thread_id }]
                              : []),
                          ],
                        },
                        ...(existingReply ?? {}),
                        action: reply,
                      });
                      update({
                        ...draft,
                        targets: draft.targets.map((t) =>
                          t.id === recipient.id
                            ? {
                                ...t,
                                inbound: existingReply ? t.inbound : true,
                                outbound: existingReply ? t.outbound : true,
                                attention: existingReply
                                  ? t.attention
                                  : !github &&
                                    t.chat_id !== CHANNEL_ANY &&
                                    !t.user_ids.includes(CHANNEL_ANY),
                              }
                            : t,
                        ),
                        routes: existingReply
                          ? draft.routes.map((r) => (r.id === rule.id ? rule : r))
                          : [
                              ...draft.routes.filter((r) => !isChannelCatchAll(r.condition)),
                              rule,
                              ...draft.routes.filter((r) => isChannelCatchAll(r.condition)),
                            ],
                      });
                      setReplyTarget(null);
                      return "Agent replies configured. Save the connection to activate them.";
                    })
                  }
                >
                  Apply agent replies
                </Button>
                <HelpPopover label="Agent reply routing" testId="channel-replies-help">
                  Earlier matching rules take priority. ORC Assistant uses its current settings.
                  Default follows Chat Settings. Apply, then save the connection.
                </HelpPopover>
                <Button variant="ghost" onClick={() => setReplyTarget(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {target && (
            <TargetEditor
              key={target.original ?? "new"}
              value={target.value}
              provider={draft.provider}
              projects={projects}
              onCancel={() => setTarget(null)}
              onSave={(v) => {
                if (draft.targets.some((t) => t.id === v.id && t.id !== target.original))
                  throw new Error("Recipient alias already exists");
                update({
                  ...draft,
                  targets: [...draft.targets.filter((t) => t.id !== target.original), v],
                });
                setTarget(null);
              }}
            />
          )}
        </TabsContent>
        <TabsContent
          value="routing"
          forceMount
          className="space-y-3 data-[state=inactive]:hidden"
          data-testid="channel-routing-panel"
        >
          <div className="flex items-center gap-1">
            <h4 className="text-sm font-medium">Inbound routing</h4>
            <HelpPopover label="Inbound routing" testId="channel-routing-help">
              The first enabled rule that matches handles the message. Only approved senders and
              permitted projects can invoke an agent.
            </HelpPopover>
          </div>
          <ol className="divide-y divide-border" data-testid="channel-route-order">
            {draft.routes
              .filter((r) => !isChannelCatchAll(r.condition))
              .map((r, i, routes) => (
                <li key={r.id} className="min-w-0 py-3" data-testid="channel-route-row">
                  <div className="flex min-w-0 items-start gap-2">
                    <span
                      className="flex size-8 shrink-0 items-center justify-center text-sm text-muted-foreground"
                      title={`Priority ${i + 1}`}
                    >
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="break-words text-sm font-medium">
                        {r.name}
                        {!r.enabled && (
                          <span className="ml-2 font-normal text-muted-foreground">
                            Disabled · skipped
                          </span>
                        )}
                      </p>
                      <p
                        className="line-clamp-2 break-words text-xs text-muted-foreground"
                        title={channelConditionSummary(r.condition)}
                      >
                        {channelConditionSummary(r.condition)}
                      </p>
                      <p className="break-words text-xs">{routeActionLabel(r, projects)}</p>
                    </div>
                    <div className="flex shrink-0 gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={i === 0}
                        aria-label={`Move ${r.name} up`}
                        onClick={() => {
                          const ordered = [...draft.routes];
                          [ordered[i - 1], ordered[i]] = [
                            ordered[i] as ChannelRoute,
                            ordered[i - 1] as ChannelRoute,
                          ];
                          update({ ...draft, routes: ordered });
                        }}
                      >
                        <ArrowUp className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={i === routes.length - 1}
                        aria-label={`Move ${r.name} down`}
                        onClick={() => {
                          const ordered = [...draft.routes];
                          [ordered[i], ordered[i + 1]] = [
                            ordered[i + 1] as ChannelRoute,
                            ordered[i] as ChannelRoute,
                          ];
                          update({ ...draft, routes: ordered });
                        }}
                      >
                        <ArrowDown className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit rule ${r.name}`}
                        onClick={() => setRule(r)}
                      >
                        <Pencil className="size-4" />
                      </Button>
                    </div>
                  </div>
                  {rule?.id === r.id && ruleEditor}
                </li>
              ))}
          </ol>
          {!draft.routes.some((r) => !isChannelCatchAll(r.condition)) && (
            <p className="py-3 text-sm text-muted-foreground">
              No conditions yet. Add a rule for messages that need a specific agent or project.
            </p>
          )}
          <Button
            variant="outline"
            className="mt-2"
            data-testid="channel-route-add"
            onClick={() =>
              setRule({
                id: crypto.randomUUID(),
                name: "New rule",
                enabled: true,
                condition:
                  draft.provider === "github" ? githubRouteCondition : defaultRouteCondition,
                action: assistantReply(projects[0]?.id ?? ""),
              })
            }
          >
            Add routing rule
          </Button>
          {rule &&
            !isChannelCatchAll(rule.condition) &&
            !draft.routes.some((route) => route.id === rule.id) &&
            ruleEditor}
          <div className="my-3 border-y border-border py-3" data-testid="channel-route-default">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium">Otherwise</p>
                <p className="break-words text-sm">
                  {fallback?.enabled
                    ? routeActionLabel(fallback, projects)
                    : `${fallback ? "Default disabled. " : ""}${draft.provider === "github" ? "Ignore silently · no agent starts." : "Show setup guidance; no agent starts."}`}
                </p>
              </div>
              <Button
                variant="ghost"
                onClick={() =>
                  setRule(
                    draft.routes.find((r) => isChannelCatchAll(r.condition)) ?? {
                      id: crypto.randomUUID(),
                      name: "Otherwise",
                      enabled: true,
                      condition: { always: true },
                      action: { type: "ignore" },
                    },
                  )
                }
              >
                {fallback ? "Edit default" : "Set default"}
              </Button>
            </div>
            {rule && isChannelCatchAll(rule.condition) && ruleEditor}
          </div>
          <p className="text-xs text-muted-foreground">
            Apply each rule, then save the connection to activate changes. Preview below uses the
            last saved rules.
          </p>
          {github && draft.revision > 0 && (
            <ChannelRetryList connection={draft.id} connected={connected} />
          )}
          <details className="mt-3">
            <summary
              data-testid="channel-preview-toggle"
              className="min-h-11 cursor-pointer py-3 text-sm"
            >
              Preview saved routing
            </summary>
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Sender ID">
                <Input
                  data-testid="channel-preview-sender"
                  value={probe.sender}
                  onChange={(e) => updateProbe({ sender: e.target.value })}
                />
              </Field>
              <Field label={github ? "Repository" : "Chat ID"}>
                <Input
                  data-testid="channel-preview-chat"
                  readOnly={github}
                  value={github ? String(draft.config.repository ?? "") : probe.chat}
                  onChange={(e) => updateProbe({ chat: e.target.value })}
                />
              </Field>
              <Field label={github ? "Issue or PR number" : "Thread ID"}>
                <Input
                  data-testid="channel-preview-thread"
                  value={probe.thread}
                  onChange={(e) => updateProbe({ thread: e.target.value })}
                />
              </Field>
              <Field label={github ? "Comment text" : "Incoming text"}>
                <Input
                  data-testid="channel-preview-text"
                  value={probe.text}
                  onChange={(e) => updateProbe({ text: e.target.value })}
                />
              </Field>
              {!github && (
                <div className="flex flex-wrap gap-x-4 sm:col-span-2">
                  <Check
                    label="Direct message"
                    checked={probe.is_direct}
                    onChange={(v) => updateProbe({ is_direct: v })}
                  />
                  <Check
                    label="Mentions bot"
                    checked={probe.is_mention}
                    onChange={(v) => updateProbe({ is_mention: v })}
                  />
                </div>
              )}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                data-testid="channel-preview-run"
                variant="outline"
                disabled={!draft.revision || previewing}
                onClick={() => void previewRule()}
              >
                {previewing ? "Checking…" : "Preview rule"}
              </Button>
              {preview && (
                <p
                  data-testid="channel-preview-result"
                  className={preview.error ? "text-sm text-error" : "text-sm"}
                  role="status"
                >
                  {preview.message}
                </p>
              )}
            </div>
          </details>
        </TabsContent>
        <TabsContent
          value="commands"
          forceMount
          className="space-y-3 data-[state=inactive]:hidden"
          data-testid="channel-commands-panel"
        >
          <div className="flex items-center gap-1">
            <h4 className="text-sm font-medium">Custom commands</h4>
            <HelpPopover label="Custom commands" testId="channel-commands-help">
              Shortcuts send a prompt to the routed agent. Use $ARGUMENTS for the rest of the
              comment or message. Built-in ORC commands are reserved.
            </HelpPopover>
          </div>
          {shortcuts.map((c) => (
            <div
              key={c.command}
              className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-border py-1"
            >
              <span className="min-w-0 text-sm">
                /{c.command} · {c.description}
              </span>
              <Button variant="ghost" onClick={() => setShortcut({ ...c, original: c.command })}>
                Edit /{c.command}
              </Button>
            </div>
          ))}
          {!shortcut && (
            <Button
              variant="outline"
              onClick={() =>
                setShortcut({ original: null, command: "", description: "", prompt: "" })
              }
            >
              Add custom command
            </Button>
          )}
          {shortcut && (
            <div className="space-y-2 py-3" data-testid="channel-command-editor">
              <Field label="Command name">
                <Input
                  data-testid="channel-command-name"
                  value={shortcut.command}
                  onChange={(e) => setShortcut({ ...shortcut, command: e.target.value })}
                  placeholder="summary"
                />
              </Field>
              <Field label="Command description">
                <Input
                  data-testid="channel-command-description"
                  value={shortcut.description}
                  onChange={(e) => setShortcut({ ...shortcut, description: e.target.value })}
                />
              </Field>
              <Field label="Agent prompt">
                <textarea
                  className="form-control min-h-24 w-full"
                  data-testid="channel-command-prompt"
                  value={shortcut.prompt}
                  onChange={(e) => setShortcut({ ...shortcut, prompt: e.target.value })}
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  data-testid="channel-command-apply"
                  onClick={() =>
                    void run(async () => {
                      const { original, ...value } = shortcut;
                      const parsed = ChannelCommandsSchema.parse([
                        ...shortcuts.filter((c) => c.command !== original),
                        value,
                      ]);
                      setShortcuts(parsed);
                      setShortcut(null);
                      return "Command applied. Save the connection to activate it.";
                    })
                  }
                >
                  Apply command
                </Button>
                {shortcut.original && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setShortcuts(shortcuts.filter((c) => c.command !== shortcut.original));
                      setShortcut(null);
                    }}
                  >
                    Remove command
                  </Button>
                )}
                <Button variant="ghost" onClick={() => setShortcut(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        open={removeOpen}
        title="Remove connection"
        description={`Remove "${draft.name}" and its stored credentials? Its recipients and routing rules are also deleted. This cannot be undone.`}
        confirmLabel="Remove"
        onConfirm={() => {
          setRemoveOpen(false);
          void run(async () => {
            await api.channels.remove(draft.id);
            await client.invalidateQueries({ queryKey: ["channels"] });
            onRemoved();
            return "Connection removed.";
          });
        }}
        onCancel={() => setRemoveOpen(false)}
      />
    </div>
  );
}

export function ChannelSettings({ active }: { active: boolean }) {
  const channels = useQuery({
    queryKey: ["channels"],
    queryFn: api.channels.list,
    enabled: active,
  });
  const providers = useQuery({
    queryKey: ["channel-providers"],
    queryFn: api.channels.providers,
    enabled: active,
  });
  const projects = useQuery({
    queryKey: ["channel-projects"],
    queryFn: () => api.projects.listAll(),
    enabled: active,
  });
  const inventory = useQuery({
    queryKey: ["agent-instances"],
    queryFn: api.agentInstances.list,
    enabled: active,
  });
  const privateFolders = new Set(Object.values(inventory.data?.folders ?? {}));
  const channelProjects =
    projects.data?.projects.filter(
      (project) => !project.scope || !privateFolders.has(project.scope),
    ) ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ChannelConnection>>({});
  const [provider, setProvider] = useState<ChannelProviderId>("telegram");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState(false);
  const run = async (work: () => Promise<string>) => {
    if (pending) return;
    setPending(true);
    setError("");
    setFeedback("");
    try {
      setFeedback(await work());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Channel action failed");
    } finally {
      setPending(false);
    }
  };
  const edit = (c: ChannelView) => {
    const {
      credentials: _credentials,
      status: _status,
      identity: _identity,
      error: _error,
      ...data
    } = c;
    setDrafts((prev) => ({
      ...prev,
      [c.id]: prev[c.id] ?? ChannelConnectionSchema.parse({ ...data, credentials: {} }),
    }));
    setSelected(c.id);
  };
  return (
    <section
      aria-label="Channel settings"
      className="max-w-3xl space-y-4"
      data-testid="channel-settings"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-medium">Channels</h2>
        <div className="flex items-center gap-2">
          <select
            className="form-control form-control-single w-44 min-w-0"
            aria-label="New channel provider"
            data-testid="channel-provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value as typeof provider)}
          >
            {(providers.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <Button
            data-testid="channel-add"
            className="shrink-0"
            onClick={() => {
              const id = `new-${crypto.randomUUID()}`;
              setDrafts((prev) => ({
                ...prev,
                [id]: ChannelConnectionSchema.parse({
                  id: `${provider}-${Date.now()}`,
                  name:
                    provider === "telegram"
                      ? "Personal Telegram"
                      : provider === "slack-user"
                        ? "My Slack session"
                        : provider === "github"
                          ? "GitHub comments"
                          : "Work Slack",
                  provider,
                  ...(provider === "github" ? { config: { transport: "webhook" } } : {}),
                }),
              }));
              setSelected(id);
            }}
          >
            Add channel
          </Button>
        </div>
      </div>
      <ChannelNotificationSettings active={active} />
      {(error || channels.error || providers.error || projects.error || inventory.error) && (
        <p role="alert" className="break-words text-sm text-error">
          {error ||
            channels.error?.message ||
            providers.error?.message ||
            projects.error?.message ||
            inventory.error?.message}
        </p>
      )}
      {pending ? (
        <p
          role="status"
          data-testid="channel-pending"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <LoaderCircle size={14} aria-hidden className="motion-safe:animate-spin" />
          Working…
        </p>
      ) : (
        feedback && (
          <p role="status" className="break-words text-sm">
            {feedback}
          </p>
        )
      )}
      {channels.isPending && <p className="text-sm">Loading channels…</p>}
      <div className="divide-y divide-border">
        {channels.data?.map((c) => (
          <div key={c.id} className="py-2" data-testid={`channel-row-${c.id}`}>
            <div className="flex min-h-11 items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium" title={c.name}>
                  {c.name}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {c.provider} · {c.identity?.name ?? c.status} · {c.targets.length}{" "}
                  {c.targets.length === 1 ? "recipient" : "recipients"}
                </div>
              </div>
              <Button
                variant="ghost"
                className="h-11 min-w-11 shrink-0 px-3 sm:h-8"
                aria-label={`Edit ${c.name}`}
                aria-expanded={selected === c.id}
                onClick={() => edit(c)}
              >
                Edit
              </Button>
            </div>
            {c.error && (
              <p role="alert" className="break-words text-sm text-error">
                {c.error}
              </p>
            )}
          </div>
        ))}
      </div>
      {!channels.isPending && !channels.data?.length && (
        <p className="py-3 text-sm text-muted-foreground">
          No channels configured. Add Telegram or Slack to get started.
        </p>
      )}
      <fieldset disabled={pending} className="min-w-0">
        {Object.entries(drafts).map(
          ([editorId, draft]) =>
            providers.data?.find((p) => p.id === draft.provider) && (
              <div key={editorId} hidden={selected !== editorId}>
                <ConnectionEditor
                  draft={draft}
                  connected={
                    channels.data?.find((channel) => channel.id === draft.id)?.status === "ready"
                  }
                  provider={
                    providers.data.find((p) => p.id === draft.provider) as ChannelProviderInfo
                  }
                  projects={channelProjects}
                  saved={channels.data?.find((channel) => channel.id === draft.id)}
                  instances={inventory.data?.instances ?? []}
                  update={(value) => {
                    if (value.revision > 0 && value.id !== editorId) {
                      setDrafts((prev) => {
                        const { [editorId]: _previous, ...rest } = prev;
                        return { ...rest, [value.id]: value };
                      });
                      setSelected(value.id);
                    } else setDrafts((prev) => ({ ...prev, [editorId]: value }));
                  }}
                  run={run}
                  onClose={() => setSelected(null)}
                  onRemoved={() => {
                    setDrafts((prev) => {
                      const { [editorId]: _removed, ...rest } = prev;
                      return rest;
                    });
                    setSelected(null);
                  }}
                />
              </div>
            ),
        )}
      </fieldset>
    </section>
  );
}
