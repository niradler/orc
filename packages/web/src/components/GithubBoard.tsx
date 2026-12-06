import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleDot, Ellipsis, GitPullRequest, GitPullRequestDraft, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type GithubItem } from "@/api/client";
import { GithubIssueSessions, IssueStartPreference } from "@/components/GithubIssueSessions";
import { CiStatus, prStateLabel, prStateTone } from "@/components/GithubPullStatus";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTasks } from "@/hooks/useTasks";
import { cn } from "@/lib/utils";

export function GithubBoard({ projectId, active }: { projectId?: string; active: boolean }) {
  const [filter, setFilter] = useState("relevant");
  const feed = useQuery({
    queryKey: ["github", projectId, filter],
    queryFn: () => api.git.githubItems(filter, projectId),
    enabled: active,
    staleTime: 30_000,
    retry: false,
  });
  const items = feed.data?.items ?? [];

  return (
    <section
      data-testid="github-board"
      aria-label="GitHub issues and pull requests"
      className="max-w-5xl"
    >
      <div className="flex min-h-11 items-center gap-1 border-b border-border pb-2">
        <select
          aria-label="GitHub items"
          data-testid="github-filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="form-control form-control-single w-40 max-w-[50%] max-md:min-h-11 max-md:text-base"
        >
          <option value="relevant">My work</option>
          <option value="branches">Current branches</option>
          <option value="assigned">Assigned to me</option>
          <option value="all">All open</option>
        </select>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {feed.data?.login && (
            <span
              data-testid="github-auth"
              className="max-w-24 truncate px-1 text-xs text-outline"
              title={feed.data.login}
            >
              {feed.data.login}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            data-testid="github-refresh"
            aria-label="Refresh GitHub items"
            title="Refresh GitHub items"
            className="max-md:size-11"
            disabled={feed.isFetching}
            onClick={() => void feed.refetch()}
          >
            <RefreshCw
              size={16}
              className={feed.isFetching ? "motion-safe:animate-spin" : ""}
              aria-hidden
            />
          </Button>
          <IssueStartPreference />
        </div>
      </div>
      {feed.isFetching && (
        <p role="status" className={items.length ? "sr-only" : "px-2 py-4 text-sm text-outline"}>
          Loading GitHub…
        </p>
      )}
      {feed.error && (
        <p role="alert" className="px-2 py-3 text-sm text-error">
          {feed.error.message}
        </p>
      )}
      {feed.data?.truncated && (
        <p role="alert" className="px-2 py-3 text-sm text-warning">
          Some results are missing. Narrow the project scope and refresh.
        </p>
      )}
      {feed.data?.errors.map((error) => (
        <p key={error.repo} role="alert" className="px-2 py-3 text-sm text-error">
          {error.repo}: {error.error}
        </p>
      ))}
      {feed.data?.auth === "none" && (
        <p data-testid="github-no-auth" className="px-2 py-5 text-sm text-outline">
          Sign in with <code>gh auth login</code> on the API host or configure a GitHub token.
        </p>
      )}
      {feed.data?.auth !== "none" && feed.data?.items.length === 0 && (
        <div data-testid="github-empty" className="space-y-1 px-2 py-5 text-sm">
          <p className="font-medium">No matching issues or pull requests</p>
          <p className="text-outline">
            Choose a broader filter or add a repository folder to the project.
          </p>
        </div>
      )}
      <div className="divide-y divide-border">
        {items.map((item) => (
          <GithubRow key={item.url} item={item} projectId={projectId} />
        ))}
      </div>
    </section>
  );
}

function GithubRow({ item, projectId }: { item: GithubItem; projectId: string | undefined }) {
  const [taskId, setTaskId] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [linking, setLinking] = useState(false);
  const taskPicker = useRef<HTMLSelectElement>(null);
  const client = useQueryClient();
  const tasks = useTasks(projectId ? { project_id: projectId } : undefined);
  const issue = item.kind === "issue";
  const action = useMutation({
    mutationFn: async (create: boolean) => {
      const links = {
        [issue ? "github_issue" : "github_pr"]: item.url,
        ...(item.branch ? { git_branch: item.branch } : {}),
      };
      if (create)
        return api.tasks.create({
          title: item.title,
          project_id: projectId,
          body: `${issue ? "Issue" : "PR"} #${item.number}: ${item.url}`,
          ...links,
        });
      return api.tasks.update(taskId, links);
    },
    onSuccess: () => {
      setLinking(false);
      void client.invalidateQueries({ queryKey: ["tasks"] });
      void client.invalidateQueries({ queryKey: ["task"] });
      void client.invalidateQueries({ queryKey: ["github"] });
    },
  });
  const Glyph = issue ? CircleDot : item.state === "draft" ? GitPullRequestDraft : GitPullRequest;
  const identity = (
    <div className="flex min-w-0 flex-1 items-start gap-2.5">
      <Glyph
        size={16}
        className={cn("mt-1 shrink-0", issue ? "text-secondary" : prStateTone(item.state))}
        aria-hidden
      />
      <div className="min-w-0 flex-1">
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          className="group block min-w-0 rounded-sm focus-visible:outline-2 focus-visible:outline-focus max-md:min-h-11"
        >
          <span className="block wrap-anywhere text-[13px] font-medium leading-snug text-on-surface group-hover:underline sm:text-sm">
            {item.title}
          </span>
          <span className="mt-1 flex min-w-0 flex-wrap gap-x-1.5 text-xs leading-snug text-outline">
            <span className="min-w-0 truncate">{item.repo}</span>
            <span className="shrink-0">#{item.number}</span>
            {!issue && (
              <span className={cn("shrink-0", prStateTone(item.state))}>
                {prStateLabel(item.state)}
              </span>
            )}
            {item.ci && <CiStatus ci={item.ci} interactive={false} />}
          </span>
        </a>
        {item.task_ids.length > 0 && (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 text-xs">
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
        )}
      </div>
    </div>
  );
  const menu = (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          data-testid="github-task-actions"
          aria-label={`Task actions for ${issue ? "issue" : "pull request"} #${item.number}`}
          title="Task actions"
          className="max-md:size-11"
        >
          <Ellipsis size={16} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="flex w-42 flex-col gap-1 p-1"
        onCloseAutoFocus={(event) => {
          if (!taskPicker.current) return;
          event.preventDefault();
          taskPicker.current.focus();
        }}
      >
        <Button
          variant="ghost"
          size="sm"
          data-testid="github-show-link-task"
          className="justify-start max-md:min-h-11"
          onClick={() => {
            setLinking(true);
            setMenuOpen(false);
          }}
        >
          Link to task
        </Button>
        {!item.task_ids.length && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="github-create-task"
            className="justify-start max-md:min-h-11"
            disabled={action.isPending}
            onClick={() => {
              setMenuOpen(false);
              action.mutate(true);
            }}
          >
            Create task
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
  return (
    <article
      data-testid="github-item"
      data-url={item.url}
      className="min-w-0 px-2 py-3 transition-colors hover:bg-surface/55 focus-within:bg-surface/55 sm:px-3"
    >
      {issue ? (
        <GithubIssueSessions
          url={item.url}
          title={item.title}
          projectId={projectId}
          taskId={item.task_ids.length === 1 ? item.task_ids[0] : undefined}
          identity={identity}
          menu={menu}
        />
      ) : (
        <div className="flex min-w-0 items-center gap-1">
          {identity}
          {menu}
        </div>
      )}
      {linking && (
        <div className="mt-2 ml-7 flex flex-wrap items-center gap-1.5 border-l border-border py-1 pl-2">
          <select
            ref={taskPicker}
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
            variant="ghost"
            size="sm"
            data-testid="github-link-save"
            className="max-md:min-h-11"
            disabled={!taskId || action.isPending}
            onClick={() => action.mutate(false)}
          >
            {action.isPending ? "Linking…" : "Link"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            onClick={() => setLinking(false)}
          >
            Cancel
          </Button>
        </div>
      )}
      {action.error && (
        <p role="alert" className="mt-2 ml-7 text-xs text-error">
          {action.error.message}
        </p>
      )}
    </article>
  );
}
