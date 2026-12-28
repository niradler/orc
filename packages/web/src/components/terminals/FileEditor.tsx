import { useQueryClient } from "@tanstack/react-query";
import { Eye, Pencil, Save } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { api } from "@/api/client";
import { CodeEditor } from "@/components/CodeEditor";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import { isMarkdownFile } from "@/lib/file-kind";

type Draft = { original: string; content: string };
const drafts = new Map<string, Draft>();
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (drafts.size === 0) return;
    event.preventDefault();
    event.returnValue = "";
  });
}

export function FileEditor({
  terminalId,
  path,
  line,
  content,
  readOnly,
  reader = false,
  viewControlsTarget,
  onDirty,
}: {
  terminalId: string;
  path: string;
  line?: number | undefined;
  content: string;
  readOnly: boolean;
  reader?: boolean;
  viewControlsTarget?: HTMLElement | null;
  onDirty: (dirty: boolean) => void;
}): ReactElement {
  const [params, setParams] = useSearchParams();
  const requestedMode = params.get("editorMode");
  const mode =
    requestedMode === "read" || requestedMode === "split" || requestedMode === "edit"
      ? requestedMode
      : reader
        ? "read"
        : "edit";
  const markdown = isMarkdownFile(path);
  const draftKey = `${terminalId}:${path}`;
  const initial = useRef(drafts.get(draftKey) ?? { original: content, content });
  const original = useRef(initial.current.original);
  const document = useRef(initial.current.content);
  const [dirty, setDirty] = useState(initial.current.content !== initial.current.original);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState(initial.current.content);
  const queryClient = useQueryClient();
  const saveAction = useRef<() => void>(() => {});
  const pending = useRef(false);
  const active = useRef(false);
  const dirtyCallback = useRef(onDirty);
  dirtyCallback.current = onDirty;

  async function save(): Promise<void> {
    if (pending.current || readOnly || document.current === original.current) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    const savedContent = document.current;
    try {
      await api.git.saveFile(terminalId, path, savedContent, original.current);
      original.current = savedContent;
      const changed = document.current !== savedContent;
      setDirty(changed);
      if (active.current) dirtyCallback.current(changed);
      if (changed)
        drafts.set(draftKey, {
          original: savedContent,
          content: document.current,
        });
      else drafts.delete(draftKey);
      void queryClient.invalidateQueries({
        queryKey: ["checkout-files", terminalId, path],
      });
      void queryClient.invalidateQueries({ queryKey: ["git", terminalId] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save file");
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  saveAction.current = () => void save();

  useEffect(() => {
    active.current = true;
    dirtyCallback.current(initial.current.content !== initial.current.original);
    return () => {
      active.current = false;
    };
  }, []);

  // A remount can start from a cached copy that predates the last save; follow the refetched file
  // until the user has unsaved edits of their own.
  useEffect(() => {
    if (pending.current || drafts.has(draftKey) || content === original.current) return;
    original.current = content;
    document.current = content;
    setText(content);
    setDirty(false);
    if (active.current) dirtyCallback.current(false);
  }, [content, draftKey]);

  function change(content: string): void {
    document.current = content;
    setText(content);
    const changed = content !== original.current;
    setDirty(changed);
    dirtyCallback.current(changed);
    if (changed) drafts.set(draftKey, { original: original.current, content });
    else drafts.delete(draftKey);
  }

  function reload(): void {
    if (!window.confirm("Discard your edits and reload the file from disk?")) return;
    void api.git
      .files(terminalId, path)
      .then((file) => {
        if (file.content === null || file.binary || file.truncated)
          throw new Error("File is no longer editable");
        original.current = file.content;
        document.current = file.content;
        drafts.delete(draftKey);
        setText(file.content);
        setDirty(false);
        dirtyCallback.current(false);
        setError(null);
      })
      .catch((cause: unknown) =>
        setError(cause instanceof Error ? cause.message : "Could not reload file"),
      );
  }

  function setMode(nextMode: "read" | "edit" | "split"): void {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("editorMode", nextMode);
      return next;
    });
  }

  const saveButton = (
    <button
      type="button"
      data-testid="file-save"
      disabled={!dirty || saving || readOnly}
      onClick={() => void save()}
      className="flex min-h-11 items-center gap-1 rounded px-2 text-sm text-primary hover:bg-surface-highest disabled:opacity-40 sm:min-h-8"
      title="Save (Ctrl/Cmd+S)"
    >
      <Save size={14} />
      {saving ? "Saving…" : "Save"}
    </button>
  );
  const status = (
    <span
      role="status"
      data-testid="file-save-status"
      className="min-w-0 flex-1 truncate text-sm text-on-surface-variant"
    >
      {readOnly ? "Read-only preview" : dirty ? "Unsaved changes" : "Saved"}
    </span>
  );

  const toolbar = (
    <div className="flex shrink-0 items-center gap-1 border-b border-surface-highest px-2 py-1">
      {saveButton}
      {status}
    </div>
  );
  const saveError = error && (
    <div role="alert" className="shrink-0 border-b border-error/30 p-2 text-xs text-error">
      {error}
      <button type="button" data-testid="file-reload" onClick={reload} className="ml-2 underline">
        Reload from disk
      </button>
    </div>
  );
  const toggleLabel = mode === "read" ? "Edit file" : "Read file";
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="file-editor">
      {!markdown &&
        viewControlsTarget &&
        !readOnly &&
        createPortal(
          <Button
            type="button"
            size="icon"
            variant="ghost"
            data-testid="file-edit-mode"
            aria-label={toggleLabel}
            className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"
            onClick={() => setMode(mode === "read" ? "edit" : "read")}
          >
            {mode === "read" ? <Pencil /> : <Eye />}
          </Button>,
          viewControlsTarget,
        )}
      {!markdown && reader && !readOnly && mode !== "read" && (
        <div className="flex shrink-0 border-b border-outline-variant px-2">
          {saveButton}
          <span className="self-center pl-2">{status}</span>
        </div>
      )}
      {!markdown && !reader && toolbar}
      {!markdown && saveError}
      <div data-testid="file-preview" className="min-h-0 flex-1 overflow-hidden">
        {markdown ? (
          <MarkdownEditor
            path={path}
            value={text}
            onChange={change}
            onSave={() => saveAction.current()}
            readOnly={readOnly}
            height="100%"
            testId="file-editor-input"
            compact={reader}
            viewControlsTarget={viewControlsTarget}
            header={reader ? undefined : toolbar}
            notice={saveError}
            actions={reader && mode !== "read" ? saveButton : undefined}
            mode={mode}
            onModeChange={setMode}
          />
        ) : (
          <CodeEditor
            path={path}
            value={text}
            onChange={change}
            onSave={() => saveAction.current()}
            readOnly={readOnly || (reader && mode === "read")}
            defaultWrap={reader}
            height="100%"
            testId="file-editor-input"
            {...(line ? { line } : {})}
          />
        )}
      </div>
    </div>
  );
}
