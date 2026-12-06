import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, type GithubItem } from "@/api/client";
import { GithubIssueSessions, IssueStartPreference } from "@/components/GithubIssueSessions";
import { CiStatus, prStateLabel, prStateTone } from "@/components/GithubPullStatus";
import { Button } from "@/components/ui/button";
import { useTasks } from "@/hooks/useTasks";

export function GithubBoard({ projectId, active }: { projectId?: string; active: boolean }) {
  const [filter, setFilter] = useState("relevant");
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const scope = `${projectId ?? "all"}:`;
  const reportAction = (url: string, error: string | null) => {
    const key = `${scope}${url}`;
    setActionErrors((current) =>
      error
        ? { ...current, [key]: error }
        : Object.fromEntries(Object.entries(current).filter(([entry]) => entry !== key)),
    );
  };
  const feed = useQuery({
    queryKey: ["github", projectId, filter],
    queryFn: () => api.git.githubItems(filter, projectId),
    enabled: active,
    staleTime: 30_000,
    retry: false,
  });
  return (
    <section
      data-testid="github-board"
      aria-label="GitHub issues and pull requests"
      className="w-full space-y-3 text-sm"
    >
      {feed.isFetching && (
        <p role="status" className="text-xs text-outline">
          Loading GitHub…
        </p>
      )}
      {feed.error && (
        <p role="alert" className="order-last w-full text-sm text-error">
          {feed.error.message}
        </p>
      )}
      {feed.data?.truncated && (
        <p role="alert" className="order-last w-full text-sm text-warning">
          Results limited by repository, pagination or request time budget. Narrow the project
          scope.
        </p>
      )}
      {feed.data?.errors.map((error) => (
        <p key={error.repo} role="alert" className="order-last w-full text-sm text-error">
          {error.repo}: {error.error}
        </p>
      ))}
      {Object.entries(actionErrors)
        .filter(([key]) => key.startsWith(scope))
        .map(([key, error]) => (
          <p key={key} role="alert" className="order-last w-full text-sm text-error">
            {error}
          </p>
        ))}
      {feed.data?.auth === "none" && (
        <p data-testid="github-no-auth" className="text-sm text-outline">
          Sign in with gh auth login, or configure github.token / ORC_GITHUB_TOKEN on the API
          machine.
        </p>
      )}
      <div className="flex flex-wrap gap-2 items-end">
        <label className="min-w-0 flex-1 text-xs text-outline sm:max-w-sm">
          Show
          <select
            data-testid="github-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="form-control form-control-single mt-1 max-md:min-h-11 max-md:text-base"
          >
            <option value="relevant">My work</option>
            <option value="branches">Current branches</option>
            <option value="assigned">Assigned to me</option>
            <option value="all">All open</option>
          </select>
        </label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-md:min-h-11"
          data-testid="github-refresh"
          disabled={feed.isFetching}
          onClick={() => void feed.refetch()}
        >
          Refresh
        </Button>
        {feed.data?.login && (
          <span data-testid="github-auth" className="text-xs text-outline">
            {feed.data.login} · {feed.data.auth}
          </span>
        )}
      </div>
      <div className="flex justify-end">
        <IssueStartPreference />
      </div>
      {feed.data?.auth !== "none" && feed.data?.items.length === 0 && (
        <p data-testid="github-empty">
          No matching open issues or PRs. Add a project repository folder, launch a terminal there,
          or choose a broader filter.
        </p>
      )}
      <div className="divide-y divide-border border-y border-border">
        {feed.data?.items.map((item) => (
          <GithubCard
            key={item.url}
            item={item}
            projectId={projectId}
            onActionResult={reportAction}
          />
        ))}
      </div>
    </section>
  );
}

function GithubCard({
  item,
  projectId,
  onActionResult,
}: {
  item: GithubItem;
  projectId: string | undefined;
  onActionResult: (url: string, error: string | null) => void;
}) {
  const [taskId, setTaskId] = useState("");
  const client = useQueryClient();
  const tasks = useTasks(projectId ? { project_id: projectId } : undefined);
  const action = useMutation({
    mutationFn: async (create: boolean) => {
      const links = {
        [item.kind === "issue" ? "github_issue" : "github_pr"]: item.url,
        ...(item.branch ? { git_branch: item.branch } : {}),
      };
      if (create)
        return api.tasks.create({
          title: item.title,
          project_id: projectId,
          body: `${item.kind === "pr" ? "PR" : "Issue"} #${item.number}: ${item.url}`,
          ...links,
        });
      return api.tasks.update(taskId, links);
    },
    onSuccess: () => {
      onActionResult(item.url, null);
      void client.invalidateQueries({ queryKey: ["tasks"] });
      void client.invalidateQueries({ queryKey: ["task"] });
      void client.invalidateQueries({ queryKey: ["github"] });
    },
    onError: (error) => onActionResult(item.url, `${item.repo} #${item.number}: ${error.message}`),
  });
  return (
    <article
      data-testid="github-item"
      data-url={item.url}
      className="grid min-w-0 gap-2 px-1 py-2 sm:px-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-start"
    >
      <div className="min-w-0">
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex max-w-full flex-col justify-center gap-0.5 break-words py-1 font-medium leading-snug hover:underline max-md:min-h-11"
        >
          <span className="min-w-0">{item.title}</span>
          <span className="min-w-0 break-all text-xs font-normal text-outline">
            {item.repo} · {item.kind === "pr" ? "PR" : "Issue"} #{item.number}
          </span>
        </a>
        <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs text-outline">
          {item.kind === "pr" && (
            <span className={prStateTone(item.state)}>{prStateLabel(item.state)}</span>
          )}
          {item.ci && <CiStatus ci={item.ci} />}
          {item.task_ids.map((id) => (
            <Link
              key={id}
              data-testid="github-linked-task"
              to={`/tasks/${id}`}
              className="inline-flex items-center text-primary hover:underline max-md:min-h-11"
            >
              Open task
            </Link>
          ))}
        </div>
      </div>
      {item.kind === "issue" && (
        <GithubIssueSessions
          url={item.url}
          title={item.title}
          projectId={projectId}
          taskId={item.task_ids.length === 1 ? item.task_ids[0] : undefined}
        />
      )}
      <details data-testid="github-task-actions" className="text-xs text-outline md:col-span-2">
        <summary className="inline-flex min-h-8 cursor-pointer items-center max-md:min-h-11">
          Task actions
        </summary>
        <div className="flex flex-wrap gap-2">
          <select
            data-testid="github-link-task"
            aria-label={`Link ${item.kind} ${item.number} to task`}
            value={taskId}
            onChange={(event) => setTaskId(event.target.value)}
            className="form-control form-control-single min-w-0 flex-1 max-md:min-h-11 max-md:text-base"
          >
            <option value="">Choose task</option>
            {tasks.data?.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
          <Button
            type="button"
            data-testid="github-link-save"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            disabled={!taskId || action.isPending}
            onClick={() => action.mutate(false)}
          >
            {action.isPending && action.variables === false ? "Linking…" : "Link task"}
          </Button>
          {!item.task_ids.length && (
            <Button
              type="button"
              data-testid="github-create-task"
              variant="ghost"
              size="sm"
              disabled={action.isPending}
              onClick={() => action.mutate(true)}
              className="text-primary max-md:min-h-11"
            >
              {action.isPending && action.variables ? "Creating…" : "Create task"}
            </Button>
          )}
        </div>
      </details>
    </article>
  );
}
