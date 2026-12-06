import type { SessionFile } from "@orc/core/session-file-types";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ImageIcon,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { api } from "@/api/client";
import { ActionHelp } from "@/components/ActionHelp";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { ToolImage } from "@/lib/chat-tools";
import { CLIPBOARD_ERROR, copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

const galleryPageSize = 12;
const viewerAction =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-foreground focus-visible:outline focus-visible:outline-primary disabled:opacity-35 max-sm:size-11 pointer-coarse:size-11";

function ImageCanvas({
  src,
  name,
  actualSize,
}: {
  src: string;
  name?: string;
  actualSize: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <p role="alert" className="p-6 text-sm">
        Could not display this image.
      </p>
    );
  return (
    <img
      src={src}
      alt={name ?? "Tool output"}
      onError={() => setFailed(true)}
      className={cn(
        "block h-auto",
        actualSize ? "max-w-none" : "mx-auto max-h-[calc(100dvh-10rem)] max-w-full object-contain",
      )}
      data-testid="session-image-full"
    />
  );
}

export function ImagePreviews({
  images,
  compact = false,
  attachments = [],
  sessionId,
}: {
  images: ToolImage[];
  compact?: boolean;
  attachments?: SessionFile[];
  sessionId?: string;
}) {
  const [visibleCount, setVisibleCount] = useState(galleryPageSize);
  const [current, setCurrent] = useState<string | null>(null);
  const [actualSize, setActualSize] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const entries = [
    ...images.map((image) => ({ ...image, id: image.src, attachmentId: undefined })),
    ...attachments.map((file) => ({ ...file, src: undefined, attachmentId: file.id })),
  ];
  const index = entries.findIndex((image) => image.id === current);
  const active = entries[index];
  const attachment = useQuery({
    queryKey: ["session-attachment-image", sessionId, active?.attachmentId],
    queryFn: () => api.preview.attachmentImage(sessionId ?? "", active?.attachmentId ?? ""),
    enabled: !!sessionId && !!active?.attachmentId,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const src =
    active?.src ??
    (attachment.data
      ? `data:${attachment.data.mimeType};base64,${attachment.data.data}`
      : undefined);
  if (!entries.length) return null;
  const last = entries.length - 1;

  function select(position: number) {
    const image = entries[position];
    if (!image) return;
    setCurrent(image.id);
    setActualSize(false);
    setCopyFeedback("");
  }

  return (
    <>
      <div className={cn("flex flex-wrap gap-2", compact && "py-2")}>
        {entries.slice(0, visibleCount).map((image, position) => (
          <button
            type="button"
            key={image.id}
            aria-label={image.name ? `Open ${image.name}` : `Open image ${position + 1}`}
            aria-haspopup="dialog"
            data-testid="session-image-thumbnail"
            className={cn(
              "max-w-full cursor-zoom-in overflow-hidden rounded-md border border-outline-variant focus-visible:outline focus-visible:outline-primary",
              compact ? "size-16 bg-surface" : "my-1",
            )}
            onClick={(event) => {
              opener.current = event.currentTarget;
              select(position);
            }}
          >
            {image.src ? (
              <img
                src={image.src}
                alt={`Tool output ${position + 1}`}
                loading="lazy"
                decoding="async"
                className={cn(
                  "block object-contain",
                  compact ? "size-full" : "max-h-40 max-w-full",
                )}
              />
            ) : (
              <span
                className="flex size-full flex-col items-center justify-center gap-1 p-1 text-xs"
                title={image.name}
              >
                <ImageIcon size={16} aria-hidden="true" />
                <span className="w-full truncate">{image.name}</span>
              </span>
            )}
          </button>
        ))}
      </div>
      {visibleCount < entries.length && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setVisibleCount((count) => count + galleryPageSize)}
        >
          Show more images
        </Button>
      )}
      <Dialog
        open={!!active}
        onOpenChange={(open) => {
          if (!open) setCurrent(null);
        }}
      >
        {active && (
          <DialogContent
            data-testid="session-image-viewer"
            showCloseButton={false}
            className="w-max min-w-[min(22rem,calc(100%-1rem))] max-w-[min(72rem,calc(100%-1rem))] gap-2 p-2 sm:p-3"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              if (opener.current?.isConnected) {
                event.preventDefault();
                opener.current.focus();
              }
            }}
            onKeyDown={(event) => {
              if (actualSize) return;
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                select(index + (event.key === "ArrowLeft" ? -1 : 1));
              }
            }}
          >
            <header className="flex min-h-9 items-center justify-between gap-1">
              <DialogTitle className="pl-1 text-sm" aria-live="polite">
                {entries.length === 1 ? "Image" : `Image ${index + 1} of ${entries.length}`}
              </DialogTitle>
              <div className="flex shrink-0 items-center">
                {entries.length > 1 && (
                  <>
                    <ActionHelp label="Previous image">
                      <button
                        type="button"
                        className={viewerAction}
                        aria-label="Previous image"
                        disabled={index === 0}
                        onClick={() => select(index - 1)}
                      >
                        <ChevronLeft size={16} aria-hidden="true" />
                      </button>
                    </ActionHelp>
                    <ActionHelp label="Next image">
                      <button
                        type="button"
                        className={viewerAction}
                        aria-label="Next image"
                        disabled={index === last}
                        onClick={() => select(index + 1)}
                      >
                        <ChevronRight size={16} aria-hidden="true" />
                      </button>
                    </ActionHelp>
                  </>
                )}
                <ActionHelp label={actualSize ? "Fit to window" : "Actual size"}>
                  <button
                    type="button"
                    className={viewerAction}
                    aria-label={actualSize ? "Fit to window" : "Actual size"}
                    aria-pressed={actualSize}
                    onClick={() => setActualSize((size) => !size)}
                  >
                    {actualSize ? (
                      <Minimize2 size={16} aria-hidden="true" />
                    ) : (
                      <Maximize2 size={16} aria-hidden="true" />
                    )}
                  </button>
                </ActionHelp>
                {active.path && (
                  <ActionHelp label="Copy image path">
                    <button
                      type="button"
                      className={viewerAction}
                      aria-label="Copy image path"
                      onClick={async () => {
                        if (active.path)
                          setCopyFeedback(
                            (await copyText(active.path)) ? "Image path copied" : CLIPBOARD_ERROR,
                          );
                      }}
                    >
                      <Copy size={16} aria-hidden="true" />
                    </button>
                  </ActionHelp>
                )}
                {src && (
                  <ActionHelp label="Download image">
                    <a
                      className={viewerAction}
                      aria-label="Download image"
                      href={src}
                      download={
                        active.name ??
                        `session-image-${index + 1}.${src.slice("data:image/".length, src.indexOf(";"))}`
                      }
                    >
                      <Download size={16} aria-hidden="true" />
                    </a>
                  </ActionHelp>
                )}
                <ActionHelp label="Close viewer">
                  <DialogClose type="button" className={viewerAction} aria-label="Close viewer">
                    <X size={16} aria-hidden="true" />
                  </DialogClose>
                </ActionHelp>
              </div>
            </header>
            {copyFeedback && (
              <p role="status" className="px-1 text-xs">
                {copyFeedback}
              </p>
            )}
            <div className="min-w-0 max-h-[calc(100dvh-10rem)] overflow-auto rounded-md bg-background">
              {src && (
                <ImageCanvas key={active.id} src={src} name={active.name} actualSize={actualSize} />
              )}
              {attachment.isLoading && (
                <p role="status" className="p-6 text-sm">
                  Loading image…
                </p>
              )}
              {attachment.isError && (
                <div className="space-y-2 p-6 text-sm">
                  <p role="alert">Could not load this image.</p>
                  <Button size="sm" variant="outline" onClick={() => void attachment.refetch()}>
                    Retry
                  </Button>
                </div>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
