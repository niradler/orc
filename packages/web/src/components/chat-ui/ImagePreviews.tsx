import type { SessionFile } from "@orcai/core/session-file-types";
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
  ZoomIn,
  ZoomOut,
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

function ImageCanvas({ src, name, zoom }: { src: string; name?: string; zoom: number | null }) {
  const [failed, setFailed] = useState(false);
  const [width, setWidth] = useState(0);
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
      draggable={false}
      onLoad={(event) => setWidth(event.currentTarget.naturalWidth)}
      onError={() => setFailed(true)}
      style={zoom !== null && width ? { width: width * zoom, maxWidth: "none" } : undefined}
      className={cn(
        "block h-auto",
        zoom !== null
          ? "max-w-none"
          : "mx-auto max-h-[calc(100dvh-16rem)] max-w-full object-contain",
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
  const [zoom, setZoom] = useState<number | null>(null);
  const [copyFeedback, setCopyFeedback] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const canvas = useRef<HTMLDivElement | null>(null);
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
    setZoom(null);
    setCopyFeedback("");
  }

  function changeZoom(direction: number) {
    const image = canvas.current?.querySelector("img");
    const fittedZoom = image?.naturalWidth ? image.clientWidth / image.naturalWidth : 1;
    setZoom((current) => Math.min(4, Math.max(0.25, (current ?? fittedZoom) + direction * 0.25)));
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
            className="max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-6xl gap-2 overflow-auto p-2 sm:p-3"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              if (opener.current?.isConnected) {
                event.preventDefault();
                opener.current.focus();
              }
            }}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              if (event.key === "+" || event.key === "=") {
                event.preventDefault();
                changeZoom(1);
              }
              if (event.key === "-") {
                event.preventDefault();
                changeZoom(-1);
              }
              if (event.key === "0") {
                event.preventDefault();
                setZoom(null);
              }
              if (zoom !== null) return;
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
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-outline-variant pt-1">
              <div className="min-w-0 flex-1 basis-full px-1 text-xs sm:basis-auto">
                <p className="truncate font-medium">
                  {active.name ?? active.path?.split(/[\\/]/).pop() ?? "Image preview"}
                </p>
                <p
                  className="max-h-16 overflow-auto select-text break-all text-muted-foreground"
                  data-testid="session-image-path"
                >
                  {active.path ?? "No file path supplied"}
                </p>
              </div>
              <div className="flex w-full items-center justify-end gap-1 sm:w-auto">
                <ActionHelp label="Zoom out (-)">
                  <button
                    type="button"
                    className={viewerAction}
                    aria-label="Zoom out"
                    disabled={zoom === 0.25}
                    onClick={() => changeZoom(-1)}
                  >
                    <ZoomOut size={16} aria-hidden="true" />
                  </button>
                </ActionHelp>
                <output className="w-12 text-center text-xs tabular-nums" aria-label="Image zoom">
                  {zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}
                </output>
                <ActionHelp label="Zoom in (+)">
                  <button
                    type="button"
                    className={viewerAction}
                    aria-label="Zoom in"
                    disabled={zoom === 4}
                    onClick={() => changeZoom(1)}
                  >
                    <ZoomIn size={16} aria-hidden="true" />
                  </button>
                </ActionHelp>
                <ActionHelp label="Actual size">
                  <button
                    type="button"
                    className={viewerAction}
                    aria-label="Actual size"
                    aria-pressed={zoom === 1}
                    onClick={() => setZoom(1)}
                  >
                    <Maximize2 size={16} aria-hidden="true" />
                  </button>
                </ActionHelp>
                <ActionHelp label="Fit to window (0)">
                  <button
                    type="button"
                    className={viewerAction}
                    aria-label="Fit to window"
                    aria-pressed={zoom === null}
                    onClick={() => setZoom(null)}
                  >
                    <Minimize2 size={16} aria-hidden="true" />
                  </button>
                </ActionHelp>
              </div>
            </div>
            {copyFeedback && (
              <p role="status" className="px-1 text-xs">
                {copyFeedback}
              </p>
            )}
            <div
              className="min-w-0 max-h-[calc(100dvh-16rem)] overflow-auto overscroll-contain rounded-md bg-background"
              key={active.id}
              ref={canvas}
              data-testid="session-image-canvas"
            >
              {src && <ImageCanvas key={active.id} src={src} name={active.name} zoom={zoom} />}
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
