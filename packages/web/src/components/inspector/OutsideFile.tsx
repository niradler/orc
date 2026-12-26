import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api, type Terminal } from "@/api/client";
import { SourceCodeEditor } from "@/components/SourceCodeEditor";
import { FilePanel } from "@/components/terminals/FilePanel";
import { Button } from "@/components/ui/button";
import { INSPECTOR_PANE_ID } from "@/lib/session-home";

export function InspectorFiles({
  terminal,
  sessionId,
}: {
  terminal: Terminal;
  sessionId: string | null;
}) {
  const [params, setParams] = useSearchParams();
  const file =
    params.get("paneTerminal") === terminal.id && params.get("pane") === INSPECTOR_PANE_ID
      ? params.get("file")
      : null;
  if (!file || !sessionId || !/^(?:file:\/|\/|[a-z]:[\\/]|\\\\)/i.test(file))
    return <FilePanel terminal={terminal} paneId={INSPECTOR_PANE_ID} active />;
  return (
    <OutsideFile
      sessionId={sessionId}
      target={file}
      line={Number(params.get("line"))}
      onClose={() =>
        setParams((current) => {
          const next = new URLSearchParams(current);
          next.delete("file");
          next.delete("line");
          return next;
        })
      }
    />
  );
}

function OutsideFile({
  sessionId,
  target,
  line,
  onClose,
}: {
  sessionId: string;
  target: string;
  line: number;
  onClose: () => void;
}) {
  const { data, error } = useQuery({
    queryKey: ["outside-file", sessionId, target],
    queryFn: () => api.preview.file(sessionId, target),
    retry: false,
    gcTime: 0,
  });
  const close = (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Close preview"
      onClick={onClose}
      className="size-11 sm:size-8"
    >
      <X size={15} />
    </Button>
  );
  return (
    <section data-testid="outside-file" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {(!data || error || data.kind === "image") && (
        <div className="flex items-center gap-2 border-b border-border pl-3 text-xs text-on-surface-variant">
          <span className="min-w-0 flex-1 truncate" title={target}>
            {target}
          </span>
          <span>Read-only</span>
          {close}
        </div>
      )}
      {error ? (
        <p role="alert" className="wrap-anywhere p-3 text-xs text-error">
          {error.message}
        </p>
      ) : !data ? (
        <p className="p-3 text-xs text-on-surface-variant">Loading file…</p>
      ) : data.kind === "image" ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
          <img className="max-h-full max-w-full object-contain" src={data.content} alt={target} />
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <SourceCodeEditor
            key={target}
            path={target}
            value={data.content}
            actions={close}
            hidePreview
            readOnly
            height="100%"
            {...(Number.isSafeInteger(line) && line > 0 ? { line } : {})}
          />
        </div>
      )}
    </section>
  );
}
