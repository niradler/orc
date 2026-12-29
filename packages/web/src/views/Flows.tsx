import type { FactoryFlow } from "@orcai/core/factory";
import type { FlowDefinition } from "@orcai/core/flow";
import { flowTemplates } from "@orcai/core/flow-templates";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  BookOpen,
  BrainCircuit,
  ChevronRight,
  ClipboardList,
  Copy,
  Download,
  MessageSquare,
  Moon,
  Plus,
  Upload,
  Workflow,
} from "lucide-react";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type TaskFlowRunSummary } from "@/api/client";
import { FlowDetailSheet } from "@/components/flow/FlowDetailSheet";
import { FlowGraph } from "@/components/flow/FlowGraph";
import { DraftReview } from "@/components/flow/FlowPreview";
import { FlowRunPanel } from "@/components/flow/FlowRunPanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { ViewHeader } from "@/components/ViewHeader";
import { useFlows, useProjectTaskFlowRuns, useSavedFlows } from "@/hooks/useFlows";
import { useProject, useProjects } from "@/hooks/useProjects";
import { flowFile, maxFlowBytes, readFlowFile } from "@/lib/flow-file";
import { formatUnixTime, toFlowDefinition } from "@/lib/flow-graph";

const icons: Record<string, typeof Workflow> = {
  dreaming: Moon,
  "wiki-curator": BookOpen,
  "skill-improvement": BrainCircuit,
  "company-brain": Workflow,
  "project-report": ClipboardList,
};
type Selection = {
  definition: FlowDefinition;
  title: string;
  example?: string;
  saved?: FactoryFlow;
};
const touch = "max-md:min-h-11 max-md:min-w-11";

export default function Flows({ projectId }: { projectId: string }) {
  const allProjects = projectId === "all";
  const { data: project } = useProject(allProjects ? null : projectId);
  const { data, isPending, error } = useSavedFlows(projectId);
  const taskFlows = useProjectTaskFlowRuns(projectId);
  const localFlows = useFlows();
  const { data: projects } = useProjects();
  const projectName = (id: string) => projects?.find((p) => p.id === id)?.name ?? id;
  const [tab, setTab] = useState<"saved" | "templates">();
  const [selected, select] = useState<Selection>();
  const [selectedTaskFlow, selectTaskFlow] = useState<string>();
  const [problem, report] = useState("");
  const upload = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const saved = data?.flows ?? [];
  const taskFlowsByName = new Map<
    string,
    {
      name: string;
      description?: string;
      runs: TaskFlowRunSummary[];
    }
  >();
  for (const run of taskFlows.data?.runs ?? []) {
    const key = `${run.flow_source}:${run.flow_name}`;
    const group = taskFlowsByName.get(key) ?? { name: run.flow_name, runs: [] };
    group.runs.push(run);
    taskFlowsByName.set(key, group);
  }
  for (const flow of localFlows.data?.flows ?? []) {
    if (flow.source === "builtin") continue;
    const key = `${flow.source}:${flow.name}`;
    const runs = taskFlowsByName.get(key)?.runs ?? [];
    taskFlowsByName.set(key, { name: flow.name, description: flow.description, runs });
  }
  const savedCount = saved.length + taskFlowsByName.size;
  const templates = tab ? tab === "templates" : !savedCount;
  const selectedProject = selected?.saved?.project_id ?? (allProjects ? "" : projectId);
  const selectedTask = selectedTaskFlow ? taskFlowsByName.get(selectedTaskFlow) : undefined;
  const ask = (request: string, target = projectId) =>
    navigate(`/chat?assistant=1&project=${encodeURIComponent(target)}`, {
      state: {
        flowPrompt:
          "In project " +
          JSON.stringify(projectName(target)) +
          ", " +
          request +
          " Preview the graph before saving. Do not run it.",
      },
    });
  async function read(file: File) {
    report("");
    try {
      if (file.size > maxFlowBytes) throw Error("Flow file exceeds 480 KiB.");
      const definition = readFlowFile(await file.text());
      select({ title: `Import ${definition.name}`, definition });
    } catch (e) {
      report(e instanceof SyntaxError ? "Choose a valid JSON file." : String(e));
    }
  }
  const rows: Selection[] = templates
    ? flowTemplates
    : saved.map((flow) => ({
        title: flow.definition.name,
        definition: flow.definition,
        saved: flow,
      }));
  return (
    <div data-testid="flows-library" className="h-full overflow-y-auto px-4 py-3 md:px-6">
      <div className="mx-auto max-w-5xl space-y-4">
        <ViewHeader
          title="Flows"
          help="Clone a template or describe a new flow in Assistant. Saved includes local flow definitions and custom flows run on this project's tasks. Open a flow to see its graph and recent runs."
          action={
            <div className="flex gap-2">
              <input
                ref={upload}
                type="file"
                hidden
                accept=".json"
                data-testid="flow-file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void read(file);
                }}
              />
              <Button
                className={touch}
                variant="outline"
                disabled={!project}
                data-testid="flow-import"
                onClick={() => upload.current?.click()}
              >
                <Upload />
                Import
              </Button>
              <Button
                className={touch}
                disabled={!project}
                data-testid="flow-new"
                onClick={() =>
                  ask("help me design a new flow from scratch. Ask what outcome I want first.")
                }
              >
                <Plus />
                New flow
              </Button>
            </div>
          }
        />
        <div className="flex items-center gap-1 border-b border-border pb-2">
          {(["saved", "templates"] as const).map((key) => (
            <Button
              key={key}
              variant={(key === "templates") === templates ? "secondary" : "ghost"}
              className={touch}
              aria-pressed={(key === "templates") === templates}
              data-testid={`flow-tab-${key}`}
              onClick={() => setTab(key)}
            >
              {key === "saved" ? "Saved" : "Templates"}{" "}
              <span className="text-muted-foreground">
                {key === "saved" ? savedCount : flowTemplates.length}
              </span>
            </Button>
          ))}
          <span className="ml-auto min-w-0 truncate text-sm text-muted-foreground">
            {project?.name}
          </span>
        </div>
        {problem && (
          <p role="alert" className="text-error">
            {problem}
          </p>
        )}
        {!projectId ? (
          <p>Select a project to save flows.</p>
        ) : error ? (
          <p role="alert" className="text-error">
            {error.message}
          </p>
        ) : isPending ? (
          <p role="status">Loading flows…</p>
        ) : null}
        {templates && (
          <p className="text-sm text-muted-foreground">
            Start with a copy. These templates review evidence you supply and return suggestions
            without changing project data.
          </p>
        )}
        {!templates && taskFlows.error && (
          <p role="alert" className="text-error">
            Task flows could not be loaded. {taskFlows.error.message}
          </p>
        )}
        {!templates && localFlows.error && (
          <p role="alert" className="text-error">
            Local flow definitions could not be loaded. {localFlows.error.message}
          </p>
        )}
        {!templates && !savedCount && !taskFlows.isPending && (
          <Button variant="outline" onClick={() => setTab("templates")}>
            Browse templates <ArrowRight />
          </Button>
        )}
        <div className="divide-y divide-border">
          {rows.map((row) => {
            const { title, definition, saved } = row;
            const Icon = icons[definition.name] ?? Workflow;
            return (
              <button
                type="button"
                key={saved?.id ?? definition.name}
                data-testid={`flow-row-${definition.name}`}
                onClick={() => select(row)}
                className="flex w-full items-center gap-3 rounded-md px-1 py-4 text-left hover:bg-surface focus-visible:outline-focus sm:px-3"
              >
                <Icon className="size-5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                  <span className="block text-sm font-medium">
                    {title}{" "}
                    {saved && (
                      <span className="text-xs text-muted-foreground">v{saved.revision}</span>
                    )}{" "}
                    {saved && allProjects && (
                      <span
                        data-testid="flow-row-project"
                        className="rounded bg-surface px-1.5 py-0.5 text-xs text-muted-foreground"
                      >
                        {projectName(saved.project_id)}
                      </span>
                    )}
                  </span>
                  <span className="line-clamp-2 text-[13px] text-muted-foreground">
                    {definition.description}
                  </span>
                </span>
                <span className="hidden text-xs text-muted-foreground md:block">
                  {Object.values(definition.nodes).filter((n) => n.kind !== "terminal").length}{" "}
                  active steps
                </span>
                {saved ? (
                  <ChevronRight className="size-4" />
                ) : (
                  <span className="flex items-center gap-2 text-sm">
                    <Copy className="size-4" />
                    <span className="hidden sm:inline">Clone</span>
                  </span>
                )}
              </button>
            );
          })}
          {!templates &&
            Array.from(taskFlowsByName, ([key, { name, description, runs }]) => {
              const latest = runs[0];
              return (
                <button
                  type="button"
                  key={key}
                  data-testid={`task-flow-row-${name}`}
                  onClick={() => selectTaskFlow(key)}
                  className="flex w-full items-center gap-3 rounded-md px-1 py-4 text-left hover:bg-surface focus-visible:outline-focus sm:px-3"
                >
                  <Workflow className="size-5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-medium">{name}</span>
                    <span className="block truncate text-[13px] text-muted-foreground">
                      {latest?.task_title || description}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">Task flow</span>
                  <ChevronRight className="size-4 shrink-0" />
                </button>
              );
            })}
        </div>
      </div>
      {selected && (
        <Sheet
          open
          onOpenChange={(v) => {
            if (!v) select(undefined);
          }}
        >
          <SheetContent defaultWidth={800} resizeKey="flow-library">
            <SheetHeader>
              <SheetTitle>{selected.title}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <FlowActions
                key={`${selectedProject}:${selected.saved?.id ?? "copy"}`}
                item={selected}
                onSaved={(flow) => {
                  setTab("saved");
                  select({ title: flow.definition.name, definition: flow.definition, saved: flow });
                }}
                projectId={selectedProject}
                names={saved
                  .filter((f) => f.project_id === selectedProject)
                  .map((f) => f.definition.name)}
                ask={(request) => ask(request, selectedProject)}
              />
            </SheetBody>
          </SheetContent>
        </Sheet>
      )}
      {selectedTask && selectedTask.runs.length > 0 && (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) selectTaskFlow(undefined);
          }}
        >
          <SheetContent defaultWidth={800} resizeKey="flow-library">
            <SheetHeader>
              <SheetTitle>{selectedTask.name}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <TaskFlowHistory
                key={selectedTaskFlow}
                runs={selectedTask.runs}
                projectId={allProjects ? undefined : projectId}
              />
            </SheetBody>
          </SheetContent>
        </Sheet>
      )}
      {selectedTask && !selectedTask.runs.length && (
        <FlowDetailSheet
          flowName={selectedTask.name}
          projectId={allProjects ? undefined : projectId}
          open
          onClose={() => selectTaskFlow(undefined)}
          emptyRunHistory={!taskFlows.isFetching && !taskFlows.error}
        />
      )}
    </div>
  );
}

function TaskFlowHistory({
  runs,
  projectId,
}: {
  runs: TaskFlowRunSummary[];
  projectId?: string | undefined;
}) {
  const [runId, selectRun] = useState<string>();
  const selected = runs.find((run) => run.id === runId) ?? runs[0];
  return (
    <div className="space-y-4" data-testid="library-task-flow">
      <section aria-label="Recent runs" className="space-y-1">
        <h3 className="text-sm font-medium">Recent runs</h3>
        {runs.map((run) => (
          <Button
            key={run.id}
            variant={selected.id === run.id ? "secondary" : "ghost"}
            aria-pressed={selected.id === run.id}
            data-testid={`task-flow-history-${run.id}`}
            onClick={() => selectRun(run.id)}
            className="min-h-11 w-full flex-col items-stretch gap-0 py-1.5 text-left"
          >
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{run.task_title}</span>
              <span className="text-xs text-muted-foreground">{run.status}</span>
            </span>
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="truncate">{formatUnixTime(run.started_at)}</span>
              <span className="font-mono">{run.id}</span>
            </span>
          </Button>
        ))}
      </section>
      <FlowRunPanel
        key={selected.id}
        taskId={selected.task_id}
        projectId={projectId}
        runId={selected.id}
        inline
      />
    </div>
  );
}

function FlowActions({
  item,
  onSaved,
  projectId,
  names,
  ask,
}: {
  item: Selection;
  onSaved: (flow: FactoryFlow) => void;
  projectId: string;
  names: string[];
  ask: (request: string) => void;
}) {
  const { definition, saved, example } = item;
  const [name, setName] = useState(() => {
    let value = definition.name;
    for (let i = 2; names.includes(value); i++) value = `${definition.name.slice(0, 57)}-${i}`;
    return value;
  });
  const cache = useQueryClient();
  const graph = toFlowDefinition(definition);
  const evidenceKey = ["flow-evidence-draft", projectId, saved?.id];
  const [evidence, setEvidence] = useState(() => cache.getQueryData<string>(evidenceKey) ?? "");
  const navigate = useNavigate();
  const preview = useMutation({
    mutationFn: () => api.factory.preview(projectId, { ...definition, name }),
  });
  const history = useQuery({
    queryKey: ["library-runs", projectId, saved?.id],
    enabled: !!saved,
    queryFn: () => api.factory.runs(projectId, saved?.id ?? ""),
  });
  const [key, setKey] = useState(() => crypto.randomUUID());
  const start = useMutation({
    mutationFn: () =>
      api.factory.start({
        project_id: projectId,
        flow_id: saved?.id ?? "",
        revision: saved?.revision ?? 0,
        key,
        input: evidence.trim() ? { evidence } : {},
      }),
    onSuccess: (run) => {
      cache.setQueryData(evidenceKey, "");
      navigate(`/flows/runs/${run.id}?project=${encodeURIComponent(projectId)}`);
    },
  });
  const [exportError, setExportError] = useState("");
  function download() {
    try {
      const url = URL.createObjectURL(
        new Blob([flowFile(definition)], { type: "application/json" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = `${definition.name}.orc-flow.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setExportError(String(e));
    }
  }
  return (
    <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
      <p>{definition.description}</p>
      {graph && <FlowGraph definition={graph} />}
      {saved && (
        <p role="status" data-testid="library-saved">
          Saved v{saved.revision} · {saved.definition.name}
        </p>
      )}
      {example && (
        <>
          <ol className="space-y-2">
            {Object.entries(definition.nodes)
              .filter(([, node]) => node.kind === "agent")
              .map(([id, node], i) => (
                <li key={id} className="flex items-center gap-3">
                  <span className="text-xs text-muted-foreground">0{i + 1}</span>
                  {node.description}
                </li>
              ))}
          </ol>
          <details>
            <summary data-testid="flow-example" className="cursor-pointer py-3">
              Example evidence
            </summary>
            <p className="text-muted-foreground">{example}</p>
          </details>
        </>
      )}
      <details>
        <summary className="cursor-pointer py-3">Review full definition</summary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">
          {JSON.stringify(definition, null, 2)}
        </pre>
      </details>
      {saved ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              className={touch}
              data-testid="flow-edit"
              onClick={() =>
                ask(
                  "help me edit saved flow " +
                    saved.id +
                    " at revision " +
                    saved.revision +
                    ". Load its definition and ask what to change.",
                )
              }
            >
              <MessageSquare />
              Edit in chat
            </Button>
            <Button
              className={touch}
              variant="outline"
              onClick={() =>
                ask(
                  "clone saved flow " +
                    saved.id +
                    " into a new flow. Ask how to customize the copy.",
                )
              }
            >
              <Copy />
              Clone in chat
            </Button>
          </div>
          <label htmlFor="run-evidence" className="block space-y-2">
            Evidence for this run
            <Textarea
              id="run-evidence"
              className="mt-2 max-md:text-base"
              data-testid="flow-evidence"
              value={evidence}
              onChange={(e) => {
                cache.setQueryData(evidenceKey, e.target.value);
                setEvidence(e.target.value);
                setKey(crypto.randomUUID());
              }}
              placeholder="Paste approved notes with source labels"
              maxLength={16000}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            Review all steps before starting. Runs execute with project permissions. Input may be
            stored and sent to the configured provider.
          </p>
          <Button
            className={touch}
            disabled={start.isPending}
            data-testid="flow-start"
            onClick={() => start.mutate()}
          >
            Run v{saved.revision}
          </Button>
          {start.error && (
            <p role="alert" className="text-error">
              {start.error.message}
            </p>
          )}
          {history.error && <p role="alert">{history.error.message}</p>}
          {!!history.data?.runs.length && (
            <details>
              <summary className="cursor-pointer py-3">
                Recent runs ({history.data.runs.length})
              </summary>
              {history.data.runs.map((r) => (
                <Link
                  className="block py-3 underline"
                  key={r.id}
                  to={`/flows/runs/${r.id}?project=${encodeURIComponent(projectId)}`}
                >
                  {r.id} · {r.status}
                </Link>
              ))}
            </details>
          )}
        </>
      ) : (
        <>
          <label htmlFor="copy-name" className="block">
            Copy name
            <Input
              id="copy-name"
              className="mt-2 max-md:text-base"
              data-testid="flow-copy-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                preview.reset();
              }}
              disabled={preview.isPending}
              maxLength={64}
            />
          </label>
          {names.includes(name) && <p role="alert">Choose a unique name.</p>}
          {!projectId && (
            <p className="text-sm text-muted-foreground" data-testid="flow-copy-needs-project">
              Pick a project to copy this template.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              className={touch}
              disabled={!projectId || !name || names.includes(name) || preview.isPending}
              data-testid="flow-clone"
              onClick={() => preview.mutate()}
            >
              Preview copy
            </Button>
            {example && (
              <Button
                variant="outline"
                className={touch}
                data-testid="flow-customize"
                disabled={!projectId || !name || names.includes(name)}
                onClick={() =>
                  ask(
                    "clone the flow template template:" +
                      definition.name +
                      " as " +
                      JSON.stringify(name) +
                      " and ask me how to adapt it.",
                  )
                }
              >
                <MessageSquare />
                Customize in chat
              </Button>
            )}
          </div>
          {preview.error && (
            <p role="alert" className="text-error">
              {preview.error.message}
            </p>
          )}
          {preview.data && (
            <DraftReview
              key={preview.data.id}
              draft={preview.data}
              onSaved={(flow) =>
                onSaved({ ...flow, definition: preview.data.definition, project_id: projectId })
              }
            />
          )}
        </>
      )}
      <details>
        <summary data-testid="flow-export-options" className="cursor-pointer py-3">
          Export JSON
        </summary>
        <p>Check prompts for private text before sharing. Only portable steps are supported.</p>
        <Button
          variant="outline"
          className={`${touch} mt-2`}
          data-testid="flow-export"
          onClick={download}
        >
          <Download />
          Download flow
        </Button>
        {exportError && <p role="alert">{exportError}</p>}
      </details>
    </div>
  );
}
