import type { BrainStatus } from "@orc/core/kb";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BrainCircuit, ChevronRight, Search } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

function taskLink(projectId: string, taskId: string) {
  return `/tasks/${encodeURIComponent(taskId)}?project=${encodeURIComponent(projectId)}`;
}

export function BrainCitation({ projectId, comment }: { projectId: string; comment: string }) {
  const citation = /^Brain evidence: (kb:[^\s]{1,195}) · Source task /.exec(comment)?.[1];
  const [open, setOpen] = useState(false);
  const result = useQuery({
    queryKey: ["brain-citation", projectId, citation],
    queryFn: () => api.brain.citation(projectId, citation ?? ""),
    enabled: open && !!citation,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  if (!citation) return null;
  const item = result.data;
  return (
    <div className="text-sm">
      <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide lesson" : "View cited lesson"}
      </Button>
      {open && (
        <div role="status" className="py-2 wrap-break-word">
          {result.isFetching ? (
            "Checking evidence…"
          ) : result.isError || !item ? (
            "This lesson is unavailable or out of date."
          ) : (
            <>
              <p className="whitespace-pre-wrap">{item.text}</p>
              <Link
                className="inline-flex min-h-11 items-center underline"
                to={taskLink(projectId, item.task_id)}
              >
                Source task · Revision {item.revision}
              </Link>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ProjectBrain({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const cache = useQueryClient();
  const queryKey = ["brain", projectId];
  const state = useQuery({
    queryKey,
    queryFn: () => api.brain.get(projectId),
    enabled: open,
    refetchInterval: open ? 15000 : false,
  });
  const action = useMutation({
    mutationFn: (mode: BrainStatus["mode"] | "run") =>
      mode === "run"
        ? api.brain.run(projectId)
        : api.brain.update(projectId, { mode, kb_id: state.data?.kb_id ?? null }),
    onSuccess: (result) => cache.setQueryData(queryKey, result),
  });
  const error = state.error ?? action.error;
  const enabled = state.data?.mode === "autonomous";
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" type="button" data-testid="project-brain">
          <BrainCircuit aria-hidden />
          Brain
        </Button>
      </DialogTrigger>
      <DialogContent
        data-testid="project-brain-dialog"
        className="max-h-[85dvh] overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Brain</DialogTitle>
          <DialogDescription>
            Lessons stay in this project on your ORC installation.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-error">
            {error.message}
          </p>
        )}
        {state.isLoading && <p role="status">Loading lessons…</p>}
        {state.data && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium" data-testid="brain-mode">
                {enabled ? "Automatic learning on" : "Automatic learning off"}
              </span>
              <HelpPopover label="Automatic learning" testId="brain-help">
                ORC checks reviewed tasks for a line starting with Lesson: and saves only the marked
                finding. Pausing preserves saved lessons and pending work. You can still save a
                lesson manually.
              </HelpPopover>
              <Button
                type="button"
                className="ml-auto max-md:h-11"
                size="sm"
                variant={enabled ? "outline" : "default"}
                disabled={action.isPending}
                data-testid="brain-toggle"
                onClick={() => action.mutate(enabled ? "none" : "autonomous")}
              >
                {enabled ? "Pause" : "Enable"}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              Include <code>Lesson: </code> followed by a reusable finding in the task description
              before review. Enabling checks existing reviewed tasks too. Keep secrets out.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant pt-3">
              <span className="text-xs text-muted-foreground" aria-live="polite">
                {state.data.pending} pending ·{" "}
                {state.data.last_run
                  ? new Date(state.data.last_run).toLocaleString()
                  : "No runs yet"}
              </span>
              {enabled && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:h-11"
                  disabled={action.isPending}
                  data-testid="brain-run"
                  onClick={() => action.mutate("run")}
                >
                  Check now
                </Button>
              )}
            </div>
            <div data-testid="brain-results">
              {!state.data.items.length && (
                <p className="text-sm text-muted-foreground">No automatic lessons yet.</p>
              )}
              {state.data.items.map((item) => (
                <div
                  key={`${item.kb_id}:${item.review_id}`}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 border-t border-outline-variant py-2 text-sm"
                >
                  <Link
                    className="break-words hover:underline"
                    to={taskLink(projectId, item.task_id)}
                  >
                    {item.title}
                  </Link>
                  <span className="capitalize">{item.status}</span>
                  <p className="col-span-2 break-words text-xs text-muted-foreground">
                    {item.reason}
                  </p>
                </div>
              ))}
            </div>
            <AskBrain projectId={projectId} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function AskBrain({ projectId, taskId }: { projectId: string; taskId?: string }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [linked, setLinked] = useState<string[]>([]);
  const cache = useQueryClient();
  const search = useMutation({ mutationFn: (text: string) => api.brain.ask(projectId, text) });
  const link = useMutation({
    mutationFn: (citation: string) => api.brain.link(projectId, taskId ?? "", citation),
    onSuccess: (_, citation) => {
      setLinked((list) => [...list, citation]);
      void cache.invalidateQueries({ queryKey: ["task-comments", taskId] });
    },
  });
  const error = search.error ?? link.error;
  function ask() {
    if (query.trim() && !search.isPending) {
      link.reset();
      search.mutate(query.trim());
    }
  }
  return (
    <div className="min-w-0 text-sm">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="max-md:h-11"
        aria-expanded={open}
        data-testid="brain-ask"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight aria-hidden className={open ? "rotate-90" : ""} />
        Ask Brain
      </Button>
      {open && (
        <div className="space-y-2 pt-2">
          <div className="flex gap-2">
            <Input
              aria-label="Find project lessons"
              placeholder="Search for a decision or lesson"
              data-testid="brain-query"
              className="min-w-0 flex-1 max-md:h-11"
              disabled={search.isPending}
              maxLength={500}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                search.reset();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  ask();
                }
              }}
            />
            <Button
              type="button"
              size="icon"
              className="max-md:size-11"
              data-testid="brain-search"
              aria-label="Search lessons"
              disabled={!query.trim() || search.isPending}
              onClick={ask}
            >
              <Search aria-hidden />
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-error">
              {error.message}
            </p>
          )}
          {search.isPending && <p role="status">Searching…</p>}
          {search.data?.insufficient && (
            <p role="status" data-testid="brain-insufficient">
              No matching verified evidence in this project.
            </p>
          )}
          {search.data?.items.map((item) => (
            <div
              className="space-y-1 border-t border-outline-variant py-2 [overflow-wrap:anywhere]"
              key={item.citation}
              data-testid="brain-answer"
            >
              <div className="font-medium">{item.title}</div>
              <p className="whitespace-pre-wrap">{item.text}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  className="inline-flex min-h-11 items-center underline"
                  to={taskLink(projectId, item.task_id)}
                >
                  Source task
                </Link>
                <span className="text-xs text-muted-foreground">Revision {item.revision}</span>
                {taskId && taskId !== item.task_id && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="brain-link"
                    className="ml-auto max-md:h-11"
                    disabled={link.isPending || linked.includes(item.citation)}
                    onClick={() => link.mutate(item.citation)}
                  >
                    {linked.includes(item.citation) ? "Added" : "Add to task"}
                  </Button>
                )}
              </div>
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer py-2">Citation</summary>
                <code>{item.citation}</code>
              </details>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
