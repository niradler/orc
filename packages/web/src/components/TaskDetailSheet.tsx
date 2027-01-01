import { Link2, MessageSquare, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Task, TaskLinkType, TaskPriority, TaskStatus } from "@/api/client";
import {
  BackendPicker,
  USE_DEFAULT_BACKEND,
  useEffectiveBackend,
} from "@/components/BackendPicker";
import { SendToOrcButton } from "@/components/connect/SendToOrc";
import { DetailField } from "@/components/DetailField";
import { ErrorState } from "@/components/ErrorState";
import { FormDialog } from "@/components/FormDialog";
import { FlowPicker, USE_DEFAULT_FLOW, useEffectiveFlow } from "@/components/flow/FlowPicker";
import { FlowSectionHeading } from "@/components/flow/FlowRunPanel";
import { GoalPanel } from "@/components/flow/GoalPanel";
import { TaskFactoryRuns } from "@/components/flow/TaskFactoryRuns";
import { GithubIssueSessions } from "@/components/GithubIssueSessions";
import { HelpPopover } from "@/components/HelpPopover";
import { Markdown } from "@/components/Markdown";
import { MarkdownFormField } from "@/components/MarkdownFormField";
import { PriorityBadge } from "@/components/PriorityBadge";
import { ResourceLink } from "@/components/ResourceLink";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskAttachments } from "@/components/TaskAttachments";
import { TaskGitLinks } from "@/components/TaskGitLinks";
import { TaskSessions } from "@/components/TaskSessions";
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
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useTaskFactoryRuns } from "@/hooks/useFlows";
import { useProjects } from "@/hooks/useProjects";
import {
  useAddTaskComment,
  useCreateTaskLink,
  useDeleteTaskLink,
  useTask,
  useTaskComments,
  useTaskLinks,
  useUpdateTask,
} from "@/hooks/useTasks";

const ALL_STATUSES: TaskStatus[] = ["todo", "doing", "review", "blocked", "done"];

const PRIORITIES: TaskPriority[] = ["low", "normal", "high", "critical"];

const LINK_TYPES: TaskLinkType[] = [
  "blocks",
  "blocked_by",
  "relates_to",
  "duplicates",
  "clones",
  "subtask_of",
  "parent_of",
];

interface TaskDetailSheetProps {
  taskId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectScope?: string;
}

export function TaskDetailSheet({
  taskId,
  open,
  onOpenChange,
  projectScope = "all",
}: TaskDetailSheetProps) {
  const { data: fetchedTask, isLoading, error, refetch } = useTask(taskId);
  const inScope =
    fetchedTask &&
    (projectScope === "all" ||
      (projectScope === "unassigned"
        ? fetchedTask.project_id === null
        : fetchedTask.project_id === projectScope));
  const task = inScope ? fetchedTask : undefined;
  useEffect(() => {
    if (open && fetchedTask && !inScope) onOpenChange(false);
  }, [open, fetchedTask, inScope, onOpenChange]);
  const { data: comments } = useTaskComments(task?.id ?? null);
  const { data: references } = useTaskLinks(task?.id ?? null);
  const links = references?.links;
  const { data: projects } = useProjects();
  const addComment = useAddTaskComment();
  const createLink = useCreateTaskLink();
  const deleteLink = useDeleteTaskLink();

  const [commentText, setCommentText] = useState("");
  const [commentAuthor, setCommentAuthor] = useState("human");
  const [showAddLink, setShowAddLink] = useState(false);
  const [linkToTaskId, setLinkToTaskId] = useState("");
  const [linkType, setLinkType] = useState<TaskLinkType>("relates_to");
  const [editing, setEditing] = useState(false);

  const handleAddComment = () => {
    if (!taskId || !commentText.trim()) return;
    addComment.mutate(
      {
        id: taskId,
        content: commentText.trim(),
        author: commentAuthor || "human",
      },
      {
        onSuccess: () => {
          setCommentText("");
        },
      },
    );
  };

  const handleAddLink = () => {
    if (!taskId || !linkToTaskId.trim()) return;
    createLink.mutate(
      { id: taskId, to_task_id: linkToTaskId.trim(), link_type: linkType },
      {
        onSuccess: () => {
          setLinkToTaskId("");
          setShowAddLink(false);
        },
      },
    );
  };

  const linksByType = useMemo(() => {
    if (!links) return {};
    return links.reduce(
      (acc, link) => {
        const key = link.link_type;
        if (!acc[key]) acc[key] = [];
        acc[key].push(link);
        return acc;
      },
      {} as Record<string, typeof links>,
    );
  }, [links]);

  const effectiveFlow = useEffectiveFlow(task ?? {});
  const factory = useTaskFactoryRuns(open ? (task?.id ?? null) : null);
  const activeFlows = factory.data?.runs
    ?.filter((run) => run.status === "running")
    .map((run) => run.definition.name);
  const effectiveBackend = useEffectiveBackend(task ?? {});

  const projectName = useMemo(() => {
    if (!task?.project_id || !projects) return null;
    return projects.find((p) => p.id === task.project_id)?.name ?? task.project_id.slice(-6);
  }, [task?.project_id, projects]);

  const formatDate = (d: string | null) => {
    if (!d) return "-";
    return new Date(d).toLocaleString();
  };

  const isOverdue = (d: string | null) => {
    if (!d) return false;
    return new Date(d) < new Date();
  };

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        {/* Wider than the default sheet so the flow graph has somewhere to go. */}
        <SheetContent data-testid="task-detail-sheet" defaultWidth={620} resizeKey="tasks">
          <SheetHeader>
            {isLoading ? (
              <Skeleton className="h-5 w-48 bg-surface-highest" />
            ) : task ? (
              <div className="space-y-2 pr-6">
                <SheetTitle>{task.title}</SheetTitle>
                {task.github_sync && (
                  <div className="space-y-1 text-xs text-muted-foreground">
                    <div className="flex items-center gap-1">
                      <a
                        data-testid="task-github-issue-link"
                        href={task.github_issue ?? undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="underline"
                      >
                        GitHub #{task.github_sync.number}
                      </a>
                      <HelpPopover label="GitHub sync" testId="task-github-sync-help">
                        Title, description and labels come from GitHub. Status changes sync both
                        ways.
                      </HelpPopover>
                    </div>
                    {task.github_sync.error ? (
                      <p role="alert" className="text-error">
                        {task.github_sync.error}
                      </p>
                    ) : task.status !== task.github_sync.status ? (
                      <p>Status awaiting GitHub sync.</p>
                    ) : null}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <StatusBadge status={task.status} />
                  <PriorityBadge priority={task.priority} />
                  <SendToOrcButton item={{ kind: "task", ref: task.id, title: task.title }} />
                </div>
              </div>
            ) : (
              <SheetTitle>Task not found</SheetTitle>
            )}
          </SheetHeader>

          <SheetBody>
            {(addComment.error || createLink.error || deleteLink.error) && (
              <p role="alert" className="mb-4 text-sm text-error">
                {(addComment.error ?? createLink.error ?? deleteLink.error)?.message}
              </p>
            )}
            {error ? (
              <ErrorState message={error.message} onRetry={() => refetch()} />
            ) : isLoading ? (
              <div className="space-y-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
                  <Skeleton key={i} className="h-8 w-full bg-surface-highest" />
                ))}
              </div>
            ) : task ? (
              <div className="space-y-6">
                <TaskGitLinks key={task.id} task={task} />
                {task.github_issue && (
                  <GithubIssueSessions
                    key={task.id}
                    url={task.github_issue}
                    title={task.title}
                    projectId={task.project_id ?? undefined}
                    taskId={task.id}
                  />
                )}
                {task.body && (
                  <div className="space-y-1">
                    <div className="font-label text-xs font-medium text-outline">Body</div>
                    <div
                      data-testid="task-detail-body"
                      className="font-body text-sm text-on-surface wrap-break-word"
                    >
                      <Markdown readable>{task.body}</Markdown>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <DetailField label="ID">
                    <span className="font-mono text-xs break-all">{task.id}</span>
                  </DetailField>
                  <DetailField label="Author">{task.author}</DetailField>
                  <DetailField label="Claimed By">{task.claimed_by ?? "-"}</DetailField>
                  <DetailField label="Project">{projectName ?? "-"}</DetailField>
                  <DetailField label="Skill">{task.skill_name ?? "-"}</DetailField>
                  <DetailField label="Agent Backend">
                    <span data-testid="task-backend-name">{effectiveBackend.label}</span>
                    {effectiveBackend.available === false && (
                      <span className="text-error" title="This backend is not usable right now">
                        {" "}
                        ○
                      </span>
                    )}
                  </DetailField>
                  <DetailField label="Flow">
                    <span data-testid="task-flow-name">
                      {activeFlows?.length ? activeFlows.join(", ") : effectiveFlow.label}
                    </span>
                  </DetailField>
                  <DetailField label="Required Review">
                    {task.required_review ? "Yes" : "No"}
                  </DetailField>
                  <DetailField label="Max Review Rounds">{task.max_review_rounds}</DetailField>
                  <DetailField label="Due">
                    <span
                      className={
                        isOverdue(task.due_at) && task.status !== "done" ? "text-error" : ""
                      }
                    >
                      {formatDate(task.due_at)}
                    </span>
                  </DetailField>
                  <DetailField label="Created">{formatDate(task.created_at)}</DetailField>
                  <DetailField label="Updated">{formatDate(task.updated_at)}</DetailField>
                </div>

                {task.progress > 0 && (
                  <div className="space-y-1">
                    <div className="font-label text-xs font-medium text-outline">Progress</div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 h-2 bg-surface-highest rounded-lg overflow-hidden">
                        <div
                          className="h-full w-full origin-left bg-primary transition-transform"
                          style={{ transform: `scaleX(${Math.min(100, task.progress) / 100})` }}
                        />
                      </div>
                      <span className="font-label text-xs text-outline">{task.progress}%</span>
                    </div>
                  </div>
                )}

                {task.tags && task.tags.length > 0 && (
                  <div className="space-y-1">
                    <div className="font-label text-xs font-medium text-outline">Tags</div>
                    <div className="flex flex-wrap gap-1">
                      {task.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 text-xs font-label  bg-primary/10 text-primary border border-primary/20 rounded-lg"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <TaskSessions taskId={task.id} />

                <div className="border-t border-surface-highest pt-4 space-y-3">
                  <GoalPanel taskId={task.id} taskStatus={task.status} />
                  <FlowSectionHeading />
                  <TaskFactoryRuns
                    key={task.id}
                    taskId={task.id}
                    projectId={task.project_id}
                    query={factory}
                  />
                </div>

                <div className="border-t border-surface-highest pt-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 font-label text-xs font-medium text-outline">
                      <Link2 size={12} />
                      Links
                    </div>
                    <button
                      type="button"
                      aria-label="Link another task"
                      onClick={() => setShowAddLink(true)}
                      className="inline-flex min-h-8 min-w-8 items-center justify-center text-primary hover:text-primary/80 transition-colors max-md:min-h-11 max-md:min-w-11"
                    >
                      <Plus size={14} />
                    </button>
                  </div>

                  {references?.watched_task && <ResourceLink link={references.watched_task} />}
                  {links && links.length > 0 ? (
                    <div className="space-y-2">
                      {Object.entries(linksByType).map(([type, typeLinks]) => (
                        <div key={type} className="space-y-1">
                          <div className="font-label text-xs font-medium text-outline">
                            {type.replace(/_/g, " ")}
                          </div>
                          {typeLinks.map((link) => {
                            const otherId =
                              link.from_task_id === taskId ? link.to_task_id : link.from_task_id;
                            return (
                              <div
                                key={link.id}
                                className="flex items-center justify-between px-2 py-1 bg-surface-highest/50 rounded-lg"
                              >
                                <ResourceLink
                                  plain
                                  link={{
                                    kind: "task",
                                    id: otherId,
                                    label: otherId.slice(-6),
                                  }}
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    deleteLink.mutate({
                                      taskId: taskId as string,
                                      linkId: link.id,
                                    })
                                  }
                                  aria-label={`Remove task link to ${otherId}`}
                                  disabled={deleteLink.isPending}
                                  className="inline-flex min-h-8 min-w-8 items-center justify-center text-outline hover:text-error transition-colors max-md:min-h-11 max-md:min-w-11 disabled:opacity-50"
                                >
                                  <Trash2 size={10} />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  ) : (
                    !task.project_id &&
                    !references?.watched_task && (
                      <div className="font-body text-sm text-outline">No links</div>
                    )
                  )}

                  {task.project_id && references?.attachments && (
                    <TaskAttachments
                      key={task.id}
                      kind="task"
                      projectId={task.project_id}
                      id={task.id}
                      links={references.attachments}
                    />
                  )}
                  {showAddLink && (
                    <div className="space-y-2 p-2 bg-surface-highest/30 rounded-lg border border-surface-highest">
                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <Label className="font-label text-xs font-medium text-outline">
                            Link Type
                          </Label>
                          <Select
                            value={linkType}
                            onValueChange={(v) => setLinkType(v as TaskLinkType)}
                          >
                            <SelectTrigger className="bg-background border-control-border text-on-surface font-label text-xs h-7">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent className="bg-surface-highest border-surface-highest">
                              {LINK_TYPES.map((lt) => (
                                <SelectItem key={lt} value={lt} className="font-label text-xs">
                                  {lt.replace(/_/g, " ")}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1">
                          <Label className="font-label text-xs font-medium text-outline">
                            Target Task ID
                          </Label>
                          <Input
                            value={linkToTaskId}
                            onChange={(e) => setLinkToTaskId(e.target.value)}
                            placeholder="Task ID..."
                            className="bg-background border-control-border text-on-surface font-body text-sm h-7"
                          />
                        </div>
                      </div>
                      <div className="flex gap-2 justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setShowAddLink(false);
                            setLinkToTaskId("");
                          }}
                          className="font-label text-xs text-outline h-6 px-2"
                        >
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          onClick={handleAddLink}
                          disabled={createLink.isPending || !linkToTaskId.trim()}
                          className="font-label text-xs bg-primary text-primary-foreground hover:bg-primary/90 h-6 px-2"
                        >
                          Add
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="border-t border-surface-highest pt-4 space-y-3">
                  <div className="flex items-center gap-1.5 font-label text-xs font-medium text-outline">
                    <MessageSquare size={12} />
                    Comments ({comments?.length ?? 0})
                  </div>

                  {comments && comments.length > 0 && (
                    <div className="space-y-2">
                      {comments.map((c) => (
                        <div key={c.id} className="py-2 border-b border-border space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-label text-xs  text-primary">{c.author}</span>
                            <span className="font-label text-xs text-outline">
                              {new Date(c.created_at).toLocaleString()}
                            </span>
                          </div>
                          <div className="font-body text-sm text-on-surface whitespace-pre-wrap wrap-break-word">
                            {c.content}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <Input
                        aria-label="Comment author"
                        value={commentAuthor}
                        onChange={(e) => setCommentAuthor(e.target.value)}
                        placeholder="Author"
                        className="bg-background border-control-border text-on-surface font-body text-sm h-7 w-24"
                      />
                      <Textarea
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        placeholder="Add a comment..."
                        className="bg-background border-control-border text-on-surface font-body text-sm resize-none flex-1"
                        rows={2}
                      />
                    </div>
                    <div className="flex justify-end">
                      <Button
                        data-testid="task-comment-submit"
                        size="sm"
                        onClick={handleAddComment}
                        disabled={addComment.isPending || !commentText.trim()}
                        className="font-label text-xs bg-primary text-primary-foreground hover:bg-primary/90 h-6 px-2"
                      >
                        {addComment.isPending ? "..." : "Comment"}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-outline font-label text-xs font-medium text-center py-8">
                Task not found
              </div>
            )}
          </SheetBody>

          {task && (
            <SheetFooter>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setEditing(true)}
                className="font-label text-xs font-medium bg-transparent text-on-surface border border-control-border hover:bg-surface"
              >
                Edit task
              </Button>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>

      {task && editing && (
        <EditTaskDialog task={task} open={editing} onClose={() => setEditing(false)} />
      )}
    </>
  );
}

function EditTaskDialog({
  task,
  open,
  onClose,
}: {
  task: Task;
  open: boolean;
  onClose: () => void;
}) {
  const { data: projects } = useProjects();
  const updateTask = useUpdateTask();

  const [title, setTitle] = useState(task.title);
  const [body, setBody] = useState(task.body ?? "");
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [priority, setPriority] = useState<TaskPriority>(task.priority);
  const [dueAt, setDueAt] = useState(task.due_at ?? "");
  const [tags, setTags] = useState((task.tags ?? []).join(", "));
  const [projectId, setProjectId] = useState(task.project_id ?? "");
  const [skillName, setSkillName] = useState(task.skill_name ?? "");
  const [agentBackend, setAgentBackend] = useState(task.agent_backend ?? USE_DEFAULT_BACKEND);
  const [requiredReview, setRequiredReview] = useState(task.required_review);
  const [maxReviewRounds, setMaxReviewRounds] = useState(String(task.max_review_rounds));
  const [flowName, setFlowName] = useState(task.flow_name ?? USE_DEFAULT_FLOW);

  const handleSubmit = (e: React.FormEvent, afterSave = onClose) => {
    e.preventDefault();
    if (!title.trim()) return;
    const parsedTags = tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    updateTask.mutate(
      {
        id: task.id,
        ...(task.github_sync ? {} : { title: title.trim(), body: body.trim() || null }),
        status,
        priority,
        due_at: dueAt || null,
        tags: parsedTags.length > 0 ? parsedTags : null,
        project_id: projectId || null,
        skill_name: skillName || null,
        agent_backend: agentBackend === USE_DEFAULT_BACKEND ? null : agentBackend,
        required_review: requiredReview,
        max_review_rounds: Number(maxReviewRounds) || 3,
        // null clears the name so the task falls back to the configured default.
        // A task carrying an inline flow_override shows no picker, so leave its
        // name alone rather than clearing a field the override already beats.
        ...(task.flow_override
          ? {}
          : { flow_name: flowName === USE_DEFAULT_FLOW ? null : flowName }),
      },
      { onSuccess: afterSave },
    );
  };

  return (
    <FormDialog
      testId="edit-task-dialog"
      open={open}
      onClose={onClose}
      busy={updateTask.isPending}
      dirty={
        JSON.stringify([
          title,
          body,
          status,
          priority,
          dueAt,
          tags,
          projectId,
          skillName,
          agentBackend,
          requiredReview,
          maxReviewRounds,
          flowName,
        ]) !==
        JSON.stringify([
          task.title,
          task.body ?? "",
          task.status,
          task.priority,
          task.due_at ?? "",
          (task.tags ?? []).join(", "),
          task.project_id ?? "",
          task.skill_name ?? "",
          task.agent_backend ?? USE_DEFAULT_BACKEND,
          task.required_review,
          String(task.max_review_rounds),
          task.flow_name ?? USE_DEFAULT_FLOW,
        ])
      }
    >
      {(requestClose, closeAfterSave) => (
        <>
          <DialogHeader>
            <DialogTitle className="font-headline text-sm font-medium text-on-surface">
              Edit task
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={(event) => handleSubmit(event, closeAfterSave)} className="min-h-0">
            <div className="work-form-body grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label className="font-label text-xs font-medium text-outline">Title *</Label>
                <Input
                  aria-label="Title"
                  data-testid="edit-task-title"
                  value={title}
                  readOnly={Boolean(task.github_sync)}
                  onChange={(e) => setTitle(e.target.value)}
                  className="bg-background border-control-border text-on-surface font-body text-sm"
                />
              </div>
              <MarkdownFormField
                label="Body"
                aria-label="Body"
                data-testid="edit-task-body"
                value={body}
                readOnly={Boolean(task.github_sync)}
                onChange={setBody}
                rows={4}
              />
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-2">
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">Status</Label>
                  <Select value={status} onValueChange={(v) => setStatus(v as TaskStatus)}>
                    <SelectTrigger
                      aria-label="Status"
                      className="bg-background border-control-border text-on-surface font-label text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-surface-highest border-surface-highest">
                      {ALL_STATUSES.map((s) => (
                        <SelectItem key={s} value={s} className="font-label text-xs">
                          {s.replace(/_/g, " ")}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">Priority</Label>
                  <Select value={priority} onValueChange={(v) => setPriority(v as TaskPriority)}>
                    <SelectTrigger
                      aria-label="Priority"
                      className="bg-background border-control-border text-on-surface font-label text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-surface-highest border-surface-highest">
                      {PRIORITIES.map((p) => (
                        <SelectItem key={p} value={p} className="font-label text-xs">
                          {p}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-2">
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">Due date</Label>
                  <Input
                    type="datetime-local"
                    value={dueAt ? dueAt.slice(0, 16) : ""}
                    onChange={(e) =>
                      setDueAt(e.target.value ? new Date(e.target.value).toISOString() : "")
                    }
                    className="bg-background border-control-border text-on-surface font-body text-sm"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">Project</Label>
                  <Select
                    value={projectId || "__none__"}
                    disabled={Boolean(task.github_sync)}
                    onValueChange={(v) => setProjectId(v === "__none__" ? "" : v)}
                  >
                    <SelectTrigger
                      aria-label="Project"
                      className="bg-background border-control-border text-on-surface font-label text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-surface-highest border-surface-highest">
                      <SelectItem value="__none__" className="font-label text-xs">
                        None
                      </SelectItem>
                      {projects?.map((p) => (
                        <SelectItem key={p.id} value={p.id} className="font-label text-xs">
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="font-label text-xs font-medium text-outline">
                  Tags (comma-separated)
                </Label>
                <Input
                  aria-label="Tags"
                  value={tags}
                  onChange={(e) => setTags(e.target.value)}
                  placeholder="tag1, tag2"
                  className="bg-background border-control-border text-on-surface font-body text-sm"
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-2">
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">Skill Name</Label>
                  <Input
                    aria-label="Skill override"
                    value={skillName}
                    onChange={(e) => setSkillName(e.target.value)}
                    placeholder="e.g. code-review"
                    className="bg-background border-control-border text-on-surface font-body text-sm"
                  />
                </div>
                <BackendPicker
                  value={agentBackend}
                  onChange={setAgentBackend}
                  testId="edit-task-backend"
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:col-span-2">
                <div className="space-y-1.5 flex items-center gap-2 pt-4">
                  <input
                    type="checkbox"
                    id="edit-required-review"
                    checked={requiredReview}
                    onChange={(e) => setRequiredReview(e.target.checked)}
                    className="accent-primary"
                  />
                  <Label
                    htmlFor="edit-required-review"
                    className="font-label text-xs font-medium text-outline cursor-pointer"
                  >
                    Required Review
                  </Label>
                </div>
                <div className="space-y-1.5">
                  <Label className="font-label text-xs font-medium text-outline">
                    Max Review Rounds
                  </Label>
                  <Input
                    type="number"
                    value={maxReviewRounds}
                    onChange={(e) => setMaxReviewRounds(e.target.value)}
                    min={1}
                    className="bg-background border-control-border text-on-surface font-body text-sm"
                  />
                </div>
              </div>
              {task.flow_override ? (
                <p className="font-body text-sm text-outline" data-testid="task-flow-override-note">
                  This task carries an inline flow definition (flow_override), which beats any named
                  flow. Detach it with <code>orc flow attach</code> to use a named flow instead.
                </p>
              ) : (
                <FlowPicker
                  value={flowName}
                  onChange={setFlowName}
                  testId="edit-task-flow"
                  projectId={projectId || undefined}
                />
              )}
              {updateTask.error && (
                <p role="alert" className="text-sm text-error md:col-span-2">
                  {updateTask.error.message}
                </p>
              )}
            </div>
            <DialogFooter className="work-form-footer">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="form-cancel"
                onClick={requestClose}
                className="font-label text-xs text-outline"
              >
                Cancel
              </Button>
              <Button
                data-testid="edit-task-submit"
                type="submit"
                size="sm"
                disabled={updateTask.isPending || !title.trim()}
                className="font-label text-xs bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {updateTask.isPending ? "Saving..." : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </>
      )}
    </FormDialog>
  );
}
