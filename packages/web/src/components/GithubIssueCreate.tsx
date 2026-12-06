import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export function GithubIssueCreate({
  projectId,
  onClose,
  onCreated,
}: {
  projectId?: string | undefined;
  onClose: () => void;
  onCreated: (url: string) => void;
}) {
  const [repository, setRepository] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const client = useQueryClient();
  const repos = useQuery({
    queryKey: ["github", "issue-repositories", projectId],
    queryFn: ({ signal }) => api.git.issueRepositories(projectId, signal),
    staleTime: 30_000,
    retry: false,
  });
  const options = repos.data?.repositories ?? [];
  const repo = repository || (options.length === 1 ? options[0] : "");
  const creation = useMutation({
    mutationFn: () =>
      api.git.createIssue({
        project_id: projectId,
        repo,
        title: title.trim(),
        body,
      }),
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: ["github"] });
      onCreated(created.url);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (repo && options.includes(repo) && title.trim() && !creation.isPending) creation.mutate();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !creation.isPending) onClose();
      }}
    >
      <DialogContent
        className="w-[calc(100%-1.5rem)] max-w-lg"
        closeDisabled={creation.isPending}
        data-testid="github-new-issue-dialog"
      >
        <DialogTitle>New GitHub issue</DialogTitle>
        <DialogDescription className="sr-only">
          Choose a repository, then enter a title and description.
        </DialogDescription>
        <form onSubmit={submit} className="space-y-3">
          <label className="block text-xs" htmlFor="github-new-issue-repository">
            Repository
            <select
              id="github-new-issue-repository"
              data-testid="github-new-issue-repository"
              required
              value={repo}
              onChange={(event) => setRepository(event.target.value)}
              className="form-control form-control-single mt-1 w-full max-md:min-h-11 max-md:text-base"
            >
              <option value="">Choose repository</option>
              {options.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {repos.isPending && (
            <p role="status" className="text-xs text-outline">
              Loading repositories…
            </p>
          )}
          {repos.error && (
            <p role="alert" className="text-sm text-error">
              {repos.error.message}
            </p>
          )}
          {repos.data && !options.length && (
            <p className="text-xs text-outline">Add a GitHub repository to the project first.</p>
          )}
          <label className="block text-xs" htmlFor="github-new-issue-title">
            Title
            <Input
              id="github-new-issue-title"
              data-testid="github-new-issue-title"
              value={title}
              maxLength={256}
              onChange={(event) => setTitle(event.target.value)}
              required
              className="mt-1 max-md:min-h-11 max-md:text-base"
            />
          </label>
          <label className="block text-xs" htmlFor="github-new-issue-body">
            Description
            <textarea
              id="github-new-issue-body"
              data-testid="github-new-issue-body"
              value={body}
              maxLength={65_536}
              onChange={(event) => setBody(event.target.value)}
              className="form-control mt-1 min-h-28 w-full p-2 max-md:text-base"
            />
          </label>
          {creation.error && (
            <p role="alert" className="text-sm text-error">
              {creation.error.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              type="button"
              onClick={onClose}
              disabled={creation.isPending}
              className="max-md:min-h-11"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!repo || !title.trim() || creation.isPending}
              data-testid="github-new-issue-submit"
              className="max-md:min-h-11"
            >
              {creation.isPending ? "Creating…" : "Create issue"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
