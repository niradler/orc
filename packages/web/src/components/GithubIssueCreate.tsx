import type { GithubIssueCreated, GithubIssueEdit, GithubIssueOptions } from "@orcai/sdk/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bold, ChevronDown, Code2, Italic, Link2, List, ListTodo } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";
import { api } from "@/api/client";
import { GithubIssueFields, type GithubIssueFieldValues } from "@/components/GithubIssueFields";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useBreakpoint } from "@/hooks/useMediaQuery";

const formats = [
  { label: "Bold", icon: Bold, before: "**", after: "**", example: "text" },
  { label: "Italic", icon: Italic, before: "*", after: "*", example: "text" },
  { label: "Inline code", icon: Code2, before: "`", after: "`", example: "code" },
  { label: "Bulleted list", icon: List, before: "- ", after: "", example: "item", block: true },
  { label: "Task list", icon: ListTodo, before: "- [ ] ", after: "", example: "task", block: true },
  { label: "Link", icon: Link2, before: "[", after: "](https://)", example: "link text" },
];

const emptyFields = { assignees: [], labels: [], type: null, milestone: null };
const bodyLimit = 65_536;
const formId = "github-new-issue-form";

export function GithubIssueCreate({
  projectId,
  onClose,
  onCreated,
}: {
  projectId?: string | undefined;
  onClose: () => void;
  onCreated: (created: GithubIssueCreated) => void;
}) {
  const [repository, setRepository] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState(false);
  const [showFields, setShowFields] = useState(false);
  const [fields, setFields] =
    useState<Omit<GithubIssueFieldValues, "repo" | "updated_at">>(emptyFields);
  const editor = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const committed = useRef(false);
  const wide = useBreakpoint("lg");
  useEffect(() => heading.current?.focus(), []);
  const client = useQueryClient();
  const repos = useQuery({
    queryKey: ["github", "issue-repositories", projectId],
    queryFn: ({ signal }) => api.git.issueRepositories(projectId, signal),
    staleTime: 30_000,
    retry: false,
  });
  const options = repos.data?.repositories ?? [];
  const repo = repository || (options.length === 1 ? options[0] : "");
  const validRepo = !!repo && options.includes(repo);
  const creation = useMutation({
    mutationFn: () =>
      api.git.createIssue({
        project_id: projectId,
        repo,
        title: title.trim(),
        body,
        ...(fields.assignees.length && { assignees: fields.assignees.map(({ login }) => login) }),
        ...(fields.labels.length && { labels: fields.labels.map(({ name }) => name) }),
        ...(fields.type && { type: fields.type.name }),
        ...(fields.milestone && { milestone: fields.milestone.number }),
      }),
    onSuccess: (created) => {
      committed.current = true;
      void client.invalidateQueries({ queryKey: ["github"] });
      onCreated(created);
    },
  });
  const dirty = !!(
    title ||
    body ||
    fields.assignees.length ||
    fields.labels.length ||
    fields.type ||
    fields.milestone
  );
  const selectedCount =
    fields.assignees.length +
    fields.labels.length +
    Number(!!fields.type) +
    Number(!!fields.milestone);
  const blocker = useBlocker(() => (dirty || creation.isPending) && !committed.current);
  useBeforeUnload((event) => {
    if ((!dirty && !creation.isPending) || committed.current) return;
    event.preventDefault();
    event.returnValue = "";
  });
  const canCreate = validRepo && !!title.trim() && !creation.isPending;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canCreate) creation.mutate();
  }

  function format({ before, after, example, block }: (typeof formats)[number]) {
    const input = editor.current;
    if (!input) return;
    const { selectionStart: start, selectionEnd: end, value } = input;
    const text = value.slice(start, end) || example;
    const prefix = block && start > 0 && value[start - 1] !== "\n" ? `\n${before}` : before;
    const insert = prefix + text + after;
    if (value.length - (end - start) + insert.length > bodyLimit) return;
    input.setRangeText(insert, start, end, "end");
    setBody(input.value);
    input.focus();
    input.setSelectionRange(start + prefix.length, start + prefix.length + text.length);
  }

  async function applyFields(
    patch: GithubIssueEdit,
    _updatedAt: string,
    repoOptions: GithubIssueOptions,
  ) {
    setFields((current) => ({
      assignees: patch.assignees?.map((login) => ({ login })) ?? current.assignees,
      labels:
        patch.labels?.map(
          (name) =>
            repoOptions.labels.find((label) => label.name === name) ??
            current.labels.find((label) => label.name === name) ?? { name, color: "808080" },
        ) ?? current.labels,
      type: patch.type === undefined ? current.type : patch.type ? { name: patch.type } : null,
      milestone:
        patch.milestone === undefined
          ? current.milestone
          : (repoOptions.milestones.find((item) => item.number === patch.milestone) ?? null),
    }));
  }

  return (
    <section
      aria-labelledby="github-new-issue-heading"
      data-testid="github-new-issue-page"
      className="max-w-6xl"
    >
      <Button
        ref={back}
        variant="ghost"
        size="sm"
        type="button"
        aria-label="Back to GitHub"
        data-testid="github-new-issue-back"
        onClick={onClose}
        disabled={creation.isPending}
        className="-ml-2 mb-2 px-2 text-outline max-md:min-h-11"
      >
        <ArrowLeft size={16} aria-hidden /> GitHub
      </Button>
      <h1
        ref={heading}
        id="github-new-issue-heading"
        tabIndex={-1}
        className="mb-5 text-[22px] font-medium focus:outline-none"
      >
        New issue
      </h1>
      <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_16rem] lg:gap-8">
        <form
          id={formId}
          onSubmit={submit}
          aria-busy={creation.isPending}
          className="min-w-0 space-y-4"
        >
          <fieldset disabled={creation.isPending} className="min-w-0 space-y-4">
            <label className="block text-sm font-medium" htmlFor="github-new-issue-title">
              Title
              <Input
                id="github-new-issue-title"
                data-testid="github-new-issue-title"
                placeholder="What needs to change?"
                value={title}
                maxLength={256}
                onChange={(event) => setTitle(event.target.value)}
                required
                className="mt-1.5 h-9 w-full text-base font-normal max-md:min-h-11"
              />
            </label>
            <div className="space-y-1.5">
              <label htmlFor="github-new-issue-body" className="block text-sm font-medium">
                Description
              </label>
              <div className="min-w-0 overflow-hidden rounded-lg border border-control-border bg-surface">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 border-b border-border px-2">
                  <div className="flex gap-1">
                    {["Write", "Preview"].map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        data-testid={`github-new-issue-${mode.toLowerCase()}`}
                        aria-pressed={preview === (mode === "Preview")}
                        onClick={() => setPreview(mode === "Preview")}
                        className="min-h-9 border-b-2 border-transparent px-2 text-sm text-outline hover:text-on-surface aria-pressed:border-primary aria-pressed:font-medium aria-pressed:text-on-surface max-md:min-h-11"
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                  {!preview && (
                    <fieldset className="flex min-w-0 max-w-full flex-wrap items-center">
                      <legend className="sr-only">Markdown formatting</legend>
                      {formats.map(({ icon: Icon, label, ...syntax }) => (
                        <Button
                          key={label}
                          type="button"
                          size="icon"
                          variant="ghost"
                          aria-label={label}
                          title={label}
                          data-testid={`github-new-issue-format-${label.toLowerCase().replace(/ /g, "-")}`}
                          onClick={() => format({ icon: Icon, label, ...syntax })}
                          className="size-8 text-outline max-md:size-11"
                        >
                          <Icon size={15} aria-hidden />
                        </Button>
                      ))}
                    </fieldset>
                  )}
                </div>
                <textarea
                  ref={editor}
                  id="github-new-issue-body"
                  data-testid="github-new-issue-body"
                  hidden={preview}
                  value={body}
                  maxLength={bodyLimit}
                  placeholder="Describe the issue and what you expect to happen."
                  onChange={(event) => setBody(event.target.value)}
                  className="block min-h-64 w-full resize-y bg-transparent p-4 text-base leading-relaxed outline-none placeholder:text-outline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus md:min-h-80"
                />
                {preview && (
                  <div
                    data-testid="github-new-issue-rendered"
                    className="min-h-64 min-w-0 break-words p-4 md:min-h-80"
                  >
                    {body.trim() ? (
                      <Markdown readable>{body}</Markdown>
                    ) : (
                      <p className="text-sm text-outline">No description yet</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </fieldset>
        </form>
        <aside
          aria-label="Issue details"
          className="min-w-0 space-y-4 lg:border-l lg:border-border lg:pl-6"
        >
          <label className="block text-sm font-medium" htmlFor="github-new-issue-repository">
            Repository
            <select
              id="github-new-issue-repository"
              data-testid="github-new-issue-repository"
              value={repo}
              disabled={creation.isPending}
              onChange={(event) => {
                setRepository(event.target.value);
                setFields(emptyFields);
              }}
              className="form-control form-control-single mt-1.5 w-full font-normal max-md:min-h-11 max-md:text-base"
            >
              <option value="">
                {repos.isPending ? "Loading repositories…" : "Choose repository"}
              </option>
              {options.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {repos.error && (
            <p role="alert" className="text-sm text-error">
              {repos.error.message}
            </p>
          )}
          {repos.data && !options.length && (
            <p className="text-sm text-outline">Add a GitHub repository to this project first.</p>
          )}
          {validRepo && !wide && (
            <button
              type="button"
              aria-expanded={showFields}
              data-testid="github-new-issue-fields"
              onClick={() => setShowFields(!showFields)}
              className="flex min-h-11 w-full items-center justify-between gap-2 border-y border-border text-left text-sm font-medium"
            >
              <span className="flex flex-wrap items-baseline gap-x-2">
                Issue fields
                {selectedCount > 0 && (
                  <span className="text-xs font-normal text-outline">{selectedCount} selected</span>
                )}
              </span>
              <ChevronDown size={16} aria-hidden className={showFields ? "rotate-180" : ""} />
            </button>
          )}
          {validRepo && (wide || showFields) && (
            <GithubIssueFields
              key={repo}
              issue={{ repo, updated_at: "", ...fields }}
              busy={creation.isPending}
              fetchOptions={(signal) => api.git.newIssueOptions(repo, projectId, signal)}
              save={applyFields}
              draft
            />
          )}
        </aside>
      </div>
      <div className="sticky bottom-0 z-10 mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background py-3">
        {creation.error && (
          <p role="alert" className="mr-auto min-w-0 basis-full text-sm text-error sm:basis-auto">
            {creation.error.message}
          </p>
        )}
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
          form={formId}
          disabled={!canCreate}
          data-testid="github-new-issue-submit"
          className="max-md:min-h-11"
        >
          {creation.isPending ? "Creating…" : "Create issue"}
        </Button>
      </div>
      <Dialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.state === "blocked") blocker.reset();
        }}
      >
        <DialogContent
          className="max-w-sm"
          onCloseAutoFocus={(event) => {
            if (!back.current?.isConnected) return;
            event.preventDefault();
            back.current.focus();
          }}
        >
          <DialogTitle>
            {creation.isPending ? "Creating issue" : "Discard this issue draft?"}
          </DialogTitle>
          <DialogDescription>
            {creation.isPending
              ? "Wait for GitHub to confirm creation."
              : "Your title, description and issue fields will be lost."}
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              type="button"
              disabled={creation.isPending}
              data-testid="github-new-issue-discard"
              onClick={() => blocker.proceed?.()}
            >
              Discard draft
            </Button>
            <Button
              type="button"
              data-testid="github-new-issue-keep"
              onClick={() => blocker.reset?.()}
            >
              Keep editing
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
