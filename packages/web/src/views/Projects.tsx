import { DEFAULT_GITHUB_STATUS_LABELS } from "@orcai/core/github-sync";
import { ttlDaysLeft } from "@orcai/core/ttl";
import {
  defaultWorkspaceEnvironment,
  parseWorkspaceEnvironment,
  type WorkspaceEnvironment,
  WorkspaceEnvironmentSchema,
} from "@orcai/core/workspace-settings";
import { Plus, RotateCcw, Search, Send, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { Project, ProjectStatus, ProjectSummary, UpdateProjectInput } from "@/api/client";
import { BulkActionBar } from "@/components/BulkActionBar";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CreateProjectDialog } from "@/components/CreateProjectDialog";
import { CreateTaskDialog } from "@/components/CreateTaskDialog";
import { SendToOrc } from "@/components/connect/SendToOrc";
import { DetailField } from "@/components/DetailField";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { FormDialog } from "@/components/FormDialog";
import { GithubSyncFields } from "@/components/GithubSyncFields";
import { HelpPopover } from "@/components/HelpPopover";
import { ProjectLearningsField } from "@/components/ProjectLearningsField";
import { ProjectSecretsSettings } from "@/components/ProjectSecretsSettings";
import { ResponsiveFilters } from "@/components/ResponsiveFilters";
import { TaskDetailSheet } from "@/components/TaskDetailSheet";
import { Button } from "@/components/ui/button";
import { DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { FormStepActions, FormStepPanel, FormSteps, useFormSteps } from "@/components/useFormSteps";
import { ViewHeader } from "@/components/ViewHeader";
import { WorkspaceEnvironmentFields } from "@/components/WorkspaceEnvironmentFields";
import { useDetailRoute } from "@/hooks/useDetailRoute";
import { useListSelection } from "@/hooks/useListSelection";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { usePeers } from "@/hooks/usePeers";
import {
  useDeleteProject,
  useProjectSummary,
  useProjects,
  useRestoreProject,
  useSetProjectsStatus,
  useUpdateProject,
} from "@/hooks/useProjects";
import { useSsh } from "@/hooks/useSsh";
import { MEMORIES_PATH } from "@/lib/memory-routes";
import { PROJECT_STATUSES } from "@/lib/project-statuses";
import { useViewParam } from "@/lib/view-params";

const STATUS_TABS: Array<{ value: ProjectStatus | "all"; label: string }> = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
  { value: "paused", label: "Paused" },
];

export default function Projects() {
  const desktop = useBreakpoint("xl");
  const { data: projects, isLoading, error, refetch } = useProjects();
  const shareable = usePeers().data?.projects;
  const canSend = (project: Project): boolean =>
    !project.delete_after && !!shareable?.some((item) => item.id === project.id);
  const [query, setQuery] = useViewParam<string>("projectQuery", "");
  const [, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useViewParam<ProjectStatus | "all">("status", "all", [
    "all",
    "active",
    "archived",
    "paused",
  ]);
  const [creating, setCreating] = useState(false);
  const [firstTaskProject, setFirstTaskProject] = useState<string | null>(null);
  const [createdTask, setCreatedTask] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [sending, setSending] = useState<Project | null>(null);
  const {
    selectedId: editingId,
    openDetail: openEdit,
    closeDetail: closeEdit,
  } = useDetailRoute("/projects", "projectId");
  const deleteProject = useDeleteProject();
  const restoreProject = useRestoreProject();
  const editing = editingId ? ((projects ?? []).find((p) => p.id === editingId) ?? null) : null;

  const matches = useMemo(() => {
    const search = query.trim().toLowerCase();
    return (projects ?? []).filter(
      (project) =>
        !search ||
        `${project.name} ${project.description ?? ""} ${project.scope ?? ""} ${(project.tags ?? []).join(" ")}`
          .toLowerCase()
          .includes(search),
    );
  }, [projects, query]);
  const visible = useMemo(
    () => (filter === "all" ? matches : matches.filter((project) => project.status === filter)),
    [matches, filter],
  );
  const listScope = JSON.stringify([filter, query]);

  const selection = useListSelection(
    visible.map((project) => project.id),
    listScope,
  );
  const bulkUpdate = useSetProjectsStatus();
  const bulkResult = bulkUpdate.data?.scope === listScope ? bulkUpdate.data : undefined;

  async function setSelectedStatus(status: ProjectStatus): Promise<void> {
    const result = await bulkUpdate.mutateAsync({
      ids: selection.selectedIds,
      status,
      scope: listScope,
    });
    selection.select(result.failed.map((item) => item.id));
  }

  const counts = useMemo(() => {
    return matches.reduce(
      (acc, p) => {
        acc[p.status] = (acc[p.status] ?? 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );
  }, [matches]);

  if (error) return <ErrorState message={error.message} onRetry={() => refetch()} />;

  return (
    <div>
      <ViewHeader
        title="Projects"
        meta={
          query || filter !== "all"
            ? `${visible.length} of ${(projects ?? []).length}`
            : (projects ?? []).length
        }
        action={
          <Button
            data-testid="new-project-button"
            size="sm"
            onClick={() => setCreating(true)}
            className="font-label text-sm  bg-primary text-primary-foreground hover:bg-primary/90"
          >
            <Plus size={12} className="mr-1" />
            New project
          </Button>
        }
      />

      <Tabs
        value={filter}
        onValueChange={(v) => setFilter(v as ProjectStatus | "all")}
        className="mb-4"
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 lg:max-w-md">
            <Search
              size={14}
              aria-hidden
              className="absolute left-3 top-1/2 -translate-y-1/2 text-outline"
            />
            <Input
              type="search"
              data-testid="project-search"
              aria-label="Search projects"
              placeholder="Search projects…"
              value={query}
              onChange={(event) => setQuery(event.target.value, { replace: true })}
              className="pl-9"
            />
          </div>
          <ResponsiveFilters activeCount={Number(filter !== "all")}>
            <TabsList
              aria-label="Project status"
              className="bg-transparent gap-1 h-auto max-w-full flex-wrap justify-start p-0"
            >
              {STATUS_TABS.map(({ value, label }) => (
                <TabsTrigger
                  key={value}
                  data-testid={`projects-filter-${value}`}
                  value={value}
                  className="font-label text-[13px] px-3 py-1.5 rounded-md
                data-[state=active]:bg-surface-highest data-[state=active]:text-on-surface data-[state=active]:shadow-none
                text-muted-foreground hover:text-on-surface"
                >
                  {label}
                  {value !== "all" && counts[value] != null && (
                    <span className="ml-1.5 text-xs text-muted-foreground px-1.5 py-0.5">
                      {counts[value]}
                    </span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </ResponsiveFilters>
        </div>
        {visible.length > 0 && (
          <BulkActionBar
            resourceLabel="projects"
            count={selection.selectedIds.length}
            allSelected={selection.allSelected}
            someSelected={selection.someSelected}
            onSelectAll={selection.selectAll}
            onClear={selection.clear}
            disabled={bulkUpdate.isPending}
          >
            {PROJECT_STATUSES.map((status) => (
              <Button
                key={status}
                type="button"
                size="sm"
                variant="outline"
                disabled={bulkUpdate.isPending}
                data-testid={`projects-bulk-${status}`}
                onClick={() => void setSelectedStatus(status)}
              >
                {status === "active" ? "Activate" : status === "paused" ? "Pause" : "Archive"}{" "}
                selected
              </Button>
            ))}
          </BulkActionBar>
        )}
        {bulkUpdate.isPending && (
          <p role="status" className="mb-3 text-sm text-outline">
            Updating selected projects...
          </p>
        )}
        {!bulkUpdate.isPending && bulkResult && (
          <div role="status" className="mb-3 space-y-1 text-sm" data-testid="projects-bulk-result">
            <p>
              {bulkResult.succeeded.length}{" "}
              {bulkResult.succeeded.length === 1 ? "project" : "projects"} set to{" "}
              {bulkResult.status}.
            </p>
            {bulkResult.failed.map((item) => (
              <p key={item.id} className="text-error">
                {projects?.find((project) => project.id === item.id)?.name ?? item.id}: {item.error}
                . Still selected for retry.
              </p>
            ))}
          </div>
        )}

        <TabsContent value={filter}>
          {isLoading ? (
            <div className="space-y-2">
              {[...Array(3)].map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
                <Skeleton key={i} className="h-12 w-full bg-surface-highest" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            query || filter !== "all" ? (
              <div
                data-testid="empty-state"
                className="flex flex-col items-center justify-center gap-2 py-16 text-sm text-outline"
              >
                <p>No matching projects</p>
                <Button
                  variant="ghost"
                  data-testid="project-clear-filters"
                  onClick={() =>
                    setSearchParams((previous) => {
                      const next = new URLSearchParams(previous);
                      next.delete("projectQuery");
                      next.delete("status");
                      return next;
                    })
                  }
                >
                  Clear filters
                </Button>
              </div>
            ) : (
              <EmptyState message="No projects" />
            )
          ) : !desktop ? (
            <div className="divide-y divide-border">
              {visible.map((project) => (
                <article
                  key={project.id}
                  data-testid="project-row"
                  data-project-id={project.id}
                  data-project-name={project.name}
                  className="flex min-w-0 items-start gap-1 py-3"
                >
                  <label className="flex size-11 shrink-0 items-center justify-center">
                    <input
                      type="checkbox"
                      data-testid="project-select"
                      aria-label={`Select ${project.name}`}
                      className="size-4 accent-primary"
                      checked={selection.selectedIds.includes(project.id)}
                      disabled={bulkUpdate.isPending}
                      onChange={() => selection.toggle(project.id)}
                    />
                  </label>
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      data-testid="project-open"
                      aria-label={`Edit project: ${project.name}`}
                      className="min-h-11 w-full text-left text-sm font-medium wrap-break-word hover:text-primary"
                      onClick={() => openEdit(project.id)}
                    >
                      {project.name}
                    </button>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5 capitalize">
                        <span
                          aria-hidden
                          className={`size-1.5 rounded-full ${project.status === "active" ? "bg-secondary" : project.status === "paused" ? "bg-tertiary" : "bg-outline"}`}
                        />
                        {project.status}
                      </span>
                      {project.max_workers != null && <span>{project.max_workers} workers</span>}
                      {project.delete_after && (
                        <span data-testid="project-deletes" className="text-destructive">
                          deletes in {ttlDaysLeft(new Date(project.delete_after))} days
                        </span>
                      )}
                    </div>
                    {project.description && (
                      <p className="mt-2 text-sm leading-relaxed text-muted-foreground wrap-break-word">
                        {project.description}
                      </p>
                    )}
                  </div>
                  {project.delete_after && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-testid="project-restore"
                      aria-label={`Restore project: ${project.name}`}
                      disabled={restoreProject.isPending}
                      onClick={() => restoreProject.mutate(project.id)}
                      className="shrink-0 text-muted-foreground hover:text-primary"
                    >
                      <RotateCcw size={14} />
                    </Button>
                  )}
                  {canSend(project) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-testid="send-orc-project"
                      aria-label={`Send to another ORC: ${project.name}`}
                      onClick={() => setSending(project)}
                      className="shrink-0 text-muted-foreground hover:text-primary"
                    >
                      <Send size={14} />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    data-testid="project-delete"
                    aria-label={`Delete project: ${project.name}`}
                    onClick={() => setDeleting(project)}
                    className="shrink-0 text-muted-foreground hover:text-error"
                  >
                    <Trash2 size={14} />
                  </Button>
                </article>
              ))}
            </div>
          ) : (
            <div className="overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow className="border-b border-outline-variant hover:bg-transparent">
                    <TableHead className="w-11">
                      <span className="sr-only">Select projects</span>
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground">
                      Name
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground">
                      Description
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground w-28">
                      Status
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground w-36">
                      Tags
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground w-24">
                      Max workers
                    </TableHead>
                    <TableHead className="font-label text-sm  text-muted-foreground w-24">
                      Created
                    </TableHead>
                    <TableHead className="w-10">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((p) => (
                    <TableRow
                      key={p.id}
                      data-testid="project-row"
                      data-project-id={p.id}
                      data-project-name={p.name}
                      className="border-b border-outline-variant/50 hover:bg-surface-high cursor-pointer"
                      onClick={() => openEdit(p.id)}
                    >
                      <TableCell>
                        <input
                          type="checkbox"
                          data-testid="project-select"
                          aria-label={`Select ${p.name}`}
                          className="size-4 accent-primary"
                          checked={selection.selectedIds.includes(p.id)}
                          disabled={bulkUpdate.isPending}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => selection.toggle(p.id)}
                        />
                      </TableCell>
                      <TableCell className="font-body text-sm font-medium text-on-surface">
                        <button
                          type="button"
                          className="min-h-8 text-left hover:text-primary"
                          aria-label={`Edit project: ${p.name}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            openEdit(p.id);
                          }}
                        >
                          {p.name}
                        </button>
                      </TableCell>
                      <TableCell className="font-body text-sm text-muted-foreground max-w-xs truncate">
                        {p.description ?? "\u2014"}
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex items-center gap-2 text-xs font-normal capitalize text-muted-foreground">
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${p.status === "active" ? "bg-secondary" : p.status === "paused" ? "bg-tertiary" : "bg-outline"}`}
                          />
                          {p.status}
                        </span>
                        {p.delete_after && (
                          <span
                            data-testid="project-deletes"
                            className="mt-0.5 block text-xs text-destructive"
                          >
                            deletes in {ttlDaysLeft(new Date(p.delete_after))} days
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {(p.tags ?? []).map((t) => (
                            <span
                              key={t}
                              className="font-label text-sm px-1.5 py-0.5 text-muted-foreground"
                            >
                              {t}
                            </span>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="font-label text-sm text-on-surface text-center">
                        {p.max_workers ?? "\u2014"}
                      </TableCell>
                      <TableCell className="font-label text-sm text-muted-foreground">
                        {new Date(p.created_at).toLocaleDateString()}
                      </TableCell>
                      <TableCell>
                        {p.delete_after && (
                          <button
                            type="button"
                            data-testid="project-restore"
                            aria-label={`Restore project: ${p.name}`}
                            disabled={restoreProject.isPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              restoreProject.mutate(p.id);
                            }}
                            className="text-muted-foreground hover:text-primary transition-colors p-1"
                          >
                            <RotateCcw size={12} />
                          </button>
                        )}
                        {canSend(p) && (
                          <button
                            type="button"
                            data-testid="send-orc-project"
                            aria-label={`Send to another ORC: ${p.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSending(p);
                            }}
                            className="text-muted-foreground hover:text-primary transition-colors p-1"
                          >
                            <Send size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="project-delete"
                          aria-label={`Delete project: ${p.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleting(p);
                          }}
                          className="text-muted-foreground hover:text-error transition-colors p-1"
                        >
                          <Trash2 size={12} />
                        </button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </TabsContent>
      </Tabs>
      {creating && (
        <CreateProjectDialog
          open={creating}
          onClose={() => setCreating(false)}
          onFirstTask={setFirstTaskProject}
        />
      )}
      {firstTaskProject && (
        <CreateTaskDialog
          open
          defaultProjectId={firstTaskProject}
          onClose={() => setFirstTaskProject(null)}
          onCreated={setCreatedTask}
        />
      )}
      <TaskDetailSheet
        taskId={createdTask}
        open={Boolean(createdTask)}
        onOpenChange={(open) => {
          if (!open) setCreatedTask(null);
        }}
      />

      {editing && (
        <EditProjectDialog
          key={editing.id}
          open={Boolean(editing)}
          project={editing}
          onClose={closeEdit}
          onFirstTask={(id) => {
            closeEdit();
            setFirstTaskProject(id);
          }}
        />
      )}

      {restoreProject.error && (
        <p role="alert" className="mb-3 text-sm text-error">
          {restoreProject.error.message}
        </p>
      )}
      {sending && (
        <SendToOrc
          item={{ kind: "project", ref: sending.id, title: sending.name }}
          onClose={() => setSending(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open={Boolean(deleting)}
          title="Delete project"
          description="The project is archived now and permanently deleted after 30 days. Restore it with its status before then. Its memories, scratchpads, comments and secrets are deleted with it; its tasks, jobs and sessions are kept without a project."
          confirmLabel="Schedule deletion"
          variant="destructive"
          isPending={deleteProject.isPending}
          onConfirm={() => {
            deleteProject.mutate(
              { id: deleting.id },
              {
                onSuccess: () => setDeleting(null),
              },
            );
          }}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

function EditProjectDialog({
  open,
  project,
  onClose,
  onFirstTask,
}: {
  open: boolean;
  project: Project;
  onClose: () => void;
  onFirstTask: (id: string) => void;
}) {
  const steps = useFormSteps(
    [
      { id: "details", label: "Details" },
      { id: "configuration", label: "Configuration" },
      { id: "workspace", label: "Workspace" },
      { id: "secrets", label: "Secrets" },
    ],
    open,
  );
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const [status, setStatus] = useState<ProjectStatus>(project.status);
  const [tags, setTags] = useState((project.tags ?? []).join(", "));
  const [scope, setScope] = useState(project.scope ?? "");
  const [host, setHost] = useState(project.host ?? "");
  const [browsingScope, setBrowsingScope] = useState(false);
  const scopeFolderTrigger = useRef<HTMLButtonElement>(null);
  const { data: ssh } = useSsh();
  const [gitRemoteUrl, setGitRemoteUrl] = useState(project.git_remote_url ?? "");
  const [learnings, setLearnings] = useState(project.learnings_enabled ?? false);
  const [githubSync, setGithubSync] = useState(
    project.github_sync ?? { enabled: false, status_labels: DEFAULT_GITHUB_STATUS_LABELS },
  );
  const [uploadDirectory, setUploadDirectory] = useState(project.upload_directory ?? "");
  const [maxWorkers, setMaxWorkers] = useState(
    project.max_workers != null ? String(project.max_workers) : "",
  );
  const [workspace, setWorkspace] = useState<WorkspaceEnvironment>(() =>
    project.workspace
      ? parseWorkspaceEnvironment(project.workspace)
      : defaultWorkspaceEnvironment(),
  );
  const updateProject = useUpdateProject();
  const { data: summary } = useProjectSummary(project.id);
  const dirty =
    JSON.stringify([
      name,
      description,
      status,
      tags,
      scope,
      host,
      gitRemoteUrl,
      learnings,
      githubSync,
      maxWorkers,
      uploadDirectory,
      workspace,
    ]) !==
    JSON.stringify([
      project.name,
      project.description ?? "",
      project.status,
      (project.tags ?? []).join(", "),
      project.scope ?? "",
      project.host ?? "",
      project.git_remote_url ?? "",
      project.learnings_enabled ?? false,
      project.github_sync ?? { enabled: false, status_labels: DEFAULT_GITHUB_STATUS_LABELS },
      project.max_workers != null ? String(project.max_workers) : "",
      project.upload_directory ?? "",
      project.workspace
        ? parseWorkspaceEnvironment(project.workspace)
        : defaultWorkspaceEnvironment(),
    ]);

  const handleSubmit = (e: React.FormEvent, closeAfterSave: () => void) => {
    e.preventDefault();
    if (!name.trim()) return;
    const parsedWorkspace = WorkspaceEnvironmentSchema.safeParse(workspace);
    if (!parsedWorkspace.success) {
      steps.invalid("workspace", parsedWorkspace.error.issues[0].message);
      return;
    }
    const input: UpdateProjectInput & { id: string } = {
      id: project.id,
      name: name.trim(),
      description: description.trim() || null,
      status,
      tags: tags.trim()
        ? tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : null,
      scope: scope.trim() || null,
      host: host.trim() || null,
      git_remote_url: gitRemoteUrl.trim() || null,
      ...(learnings !== (project.learnings_enabled ?? false)
        ? { learnings_enabled: learnings }
        : {}),
      github_sync: githubSync,
      max_workers: maxWorkers ? Number(maxWorkers) : null,
      upload_directory: uploadDirectory.trim() || null,
      workspace: parsedWorkspace.data,
    };
    updateProject.mutate(input, {
      onSuccess: closeAfterSave,
    });
  };

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      dirty={dirty}
      busy={updateProject.isPending}
      testId="edit-project-dialog"
    >
      {(requestClose, closeAfterSave) => (
        <>
          <DialogHeader>
            <DialogTitle className="font-headline text-base  text-on-surface">
              Edit project
            </DialogTitle>
          </DialogHeader>

          <form
            noValidate
            ref={steps.form}
            onSubmit={(event) => steps.submit(event, () => handleSubmit(event, closeAfterSave))}
            className="min-h-0"
          >
            <FormSteps steps={steps}>
              <div className="work-form-body space-y-4">
                <FormStepPanel steps={steps} id="details">
                  {summary && (
                    <div className="md:col-span-2">
                      <ProjectSummaryBar summary={summary} allowNavigation={!dirty} />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 md:col-span-2">
                    <Button
                      type="button"
                      data-testid="project-create-task"
                      variant="outline"
                      size="sm"
                      onClick={() => onFirstTask(project.id)}
                      disabled={dirty || updateProject.isPending}
                    >
                      Create task in this project
                    </Button>
                    {dirty && (
                      <span className="text-xs text-muted-foreground">
                        Save changes before opening related work.
                      </span>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label className="font-label text-sm  text-muted-foreground">Name *</Label>
                    <Input
                      aria-label="Name"
                      data-testid="edit-project-name-input"
                      required
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="bg-background border-control-border text-on-surface font-body text-sm"
                      autoFocus
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="font-label text-sm  text-muted-foreground">Description</Label>
                    <Textarea
                      aria-label="Description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      rows={2}
                      className="bg-background border-control-border text-on-surface font-body text-sm resize-none"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="font-label text-sm  text-muted-foreground">Status</Label>
                    <Select value={status} onValueChange={(v) => setStatus(v as ProjectStatus)}>
                      <SelectTrigger
                        aria-label="Status"
                        className="bg-background border-control-border text-on-surface font-label text-sm"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-surface border-outline-variant">
                        {PROJECT_STATUSES.map((s) => (
                          <SelectItem key={s} value={s} className="font-label text-sm">
                            {s}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="font-label text-sm  text-muted-foreground">
                      Tags (comma separated)
                    </Label>
                    <Input
                      aria-label="Tags (comma separated)"
                      value={tags}
                      onChange={(e) => setTags(e.target.value)}
                      className="bg-background border-control-border text-on-surface font-body text-sm"
                    />
                  </div>
                </FormStepPanel>
                <FormStepPanel steps={steps} id="configuration">
                  <div className="space-y-1.5">
                    <div className="flex min-h-11 items-center lg:min-h-8">
                      <Label className="font-label text-sm text-muted-foreground">Scope</Label>
                    </div>
                    <Input
                      aria-label="Scope"
                      value={scope}
                      onChange={(e) => setScope(e.target.value)}
                      className="bg-background border-control-border text-on-surface font-body text-sm"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      ref={scopeFolderTrigger}
                      data-testid="edit-project-pick-folder"
                      onClick={() => setBrowsingScope(true)}
                    >
                      Choose folder
                    </Button>
                    <FolderPickerDialog
                      open={browsingScope}
                      onOpenChange={setBrowsingScope}
                      host={host === "local" ? null : host || ssh?.host || null}
                      initial={scope}
                      onPick={setScope}
                      returnFocusRef={scopeFolderTrigger}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex min-h-11 items-center gap-1 lg:min-h-8">
                      <Label
                        htmlFor="edit-project-host"
                        className="font-label text-sm text-muted-foreground"
                      >
                        Execution host
                      </Label>
                      <HelpPopover label="execution host" testId="edit-project-host-help">
                        Where sessions for this project run by default. Leave on Settings default to
                        follow global execution host settings.
                      </HelpPopover>
                    </div>
                    <select
                      id="edit-project-host"
                      data-testid="edit-project-host"
                      className="form-control form-control-single w-full bg-background border-control-border text-on-surface font-body text-sm"
                      value={host}
                      onChange={(event) => setHost(event.target.value)}
                    >
                      <option value="">
                        Settings default{ssh?.host ? ` (${ssh.host})` : " (local)"}
                      </option>
                      <option value="local">This computer (local)</option>
                      {Array.from(
                        new Set([
                          ...(ssh?.hosts ?? []),
                          ...(host && host !== "local" ? [host] : []),
                        ]),
                      ).map((entry) => (
                        <option key={entry} value={entry}>
                          {entry}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5 md:col-span-2">
                    <div className="flex items-center gap-1">
                      <Label
                        htmlFor="edit-project-git-remote-url"
                        className="font-label text-sm text-muted-foreground"
                      >
                        Git remote URL (optional)
                      </Label>
                      <HelpPopover label="git remote URL" testId="edit-project-git-remote-help">
                        Clear this field to remove the saved address.
                      </HelpPopover>
                    </div>
                    <Input
                      id="edit-project-git-remote-url"
                      className="bg-background border-control-border text-on-surface font-body text-sm"
                      data-testid="edit-project-git-remote-url"
                      value={gitRemoteUrl}
                      onChange={(event) => setGitRemoteUrl(event.target.value)}
                      placeholder="https://github.com/owner/repo.git or git@github.com:owner/repo.git"
                    />
                  </div>
                  <div className="space-y-1.5 md:col-span-2">
                    <div className="flex items-center gap-1">
                      <Label htmlFor="edit-project-upload-directory">
                        Upload directory (optional)
                      </Label>
                      <HelpPopover
                        label="upload directory"
                        testId="edit-project-upload-directory-help"
                      >
                        Relative to the conversation folder, or an absolute path on its execution
                        host. External folders may require agent read permission. Empty uses
                        .orc/sessions.
                      </HelpPopover>
                    </div>
                    <Input
                      id="edit-project-upload-directory"
                      data-testid="edit-project-upload-directory"
                      value={uploadDirectory}
                      onChange={(event) => setUploadDirectory(event.target.value)}
                      placeholder=".orc/sessions"
                    />
                  </div>
                  <ProjectLearningsField
                    enabled={learnings}
                    onChange={setLearnings}
                    active={status === "active"}
                  />
                  <GithubSyncFields
                    value={githubSync}
                    onChange={setGithubSync}
                    state={project.github_sync_state}
                  />
                  <div className="space-y-1.5">
                    <Label className="font-label text-sm  text-muted-foreground">Max workers</Label>
                    <Input
                      aria-label="Max Workers"
                      type="number"
                      min={1}
                      value={maxWorkers}
                      onChange={(e) => setMaxWorkers(e.target.value)}
                      placeholder="1"
                      className="bg-background border-control-border text-on-surface font-body text-sm"
                    />
                  </div>
                </FormStepPanel>
                <FormStepPanel steps={steps} id="workspace">
                  <WorkspaceEnvironmentFields value={workspace} onChange={setWorkspace} />
                </FormStepPanel>
                <FormStepPanel steps={steps} id="secrets">
                  <ProjectSecretsSettings projectId={project.id} active={open} embedded />
                </FormStepPanel>
                {updateProject.error && (
                  <p role="alert" className="text-sm text-error md:col-span-2">
                    {updateProject.error.message}
                  </p>
                )}
                {steps.error && (
                  <p role="alert" className="text-sm text-error">
                    {steps.error}
                  </p>
                )}
              </div>
              <DialogFooter className="work-form-footer">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={requestClose}
                  className="font-label text-sm text-muted-foreground"
                >
                  Cancel
                </Button>
                <FormStepActions steps={steps} busy={updateProject.isPending}>
                  <Button
                    data-testid="edit-project-submit"
                    type="submit"
                    size="sm"
                    disabled={updateProject.isPending}
                    className="font-label text-sm bg-primary text-primary-foreground hover:bg-primary/90"
                  >
                    {updateProject.isPending ? "Saving…" : "Save changes"}
                  </Button>
                </FormStepActions>
              </DialogFooter>
            </FormSteps>
          </form>
        </>
      )}
    </FormDialog>
  );
}

function ProjectSummaryBar({
  summary,
  allowNavigation = true,
}: {
  summary: ProjectSummary;
  allowNavigation?: boolean;
}) {
  return (
    <div className="grid grid-cols-3 gap-4 py-3 border-t border-outline-variant mt-2">
      <DetailField label="Tasks">
        <span className="font-label text-sm text-primary">{summary.tasks.total}</span>
        {Object.keys(summary.tasks.by_status).length > 0 && (
          <span className="text-muted-foreground text-sm ml-1">
            (
            {Object.entries(summary.tasks.by_status)
              .map(([s, n]) => `${n} ${s}`)
              .join(", ")}
            )
          </span>
        )}
      </DetailField>
      <DetailField label="Memories">
        {allowNavigation ? (
          <Link
            data-testid="project-memories-link"
            to={`${MEMORIES_PATH}?project=${encodeURIComponent(summary.project.id)}`}
            className="font-label text-sm text-primary underline"
          >
            {summary.memories}
          </Link>
        ) : (
          <span className="font-label text-sm text-muted-foreground">{summary.memories}</span>
        )}
      </DetailField>
      <DetailField label="Jobs">
        <span className="font-label text-sm text-primary">{summary.jobs}</span>
      </DetailField>
    </div>
  );
}
