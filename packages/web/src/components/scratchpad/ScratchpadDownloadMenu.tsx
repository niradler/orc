import { SCRATCHPAD_FILES, type Scratchpad } from "@orcai/core/scratchpad";
import { ChevronDown, Download, FileText, ImageDown } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  downloadScratchpadOriginal,
  downloadScratchpadPdf,
  downloadScratchpadPng,
} from "@/lib/scratchpad-export";
import { useAppearance, useTheme } from "@/lib/theme";

type Format = "original" | "png" | "pdf";

/** Arrow keys, Home and End move between the items of an open menu, as in a native menu. */
function moveMenuFocus(event: KeyboardEvent<HTMLElement>) {
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
  ];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    event.key === "ArrowDown"
      ? (at + 1) % items.length
      : event.key === "ArrowUp"
        ? (at - 1 + items.length) % items.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : null;
  if (next === null || !items.length) return;
  event.preventDefault();
  items[next]?.focus();
}

/**
 * The pad's download menu: the file exactly as saved, or a rendered PNG or PDF. Rendering runs
 * off the main thread's layout in a hidden frame, so the button stays responsive and reports
 * failures instead of silently producing nothing.
 */
export function ScratchpadDownloadMenu({
  pad,
  onError,
}: {
  pad: Scratchpad;
  onError: (message: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { theme } = useTheme();
  const { darkBackground } = useAppearance();

  async function exportAs(format: Format) {
    setOpen(false);
    onError(null);
    if (format === "original") {
      downloadScratchpadOriginal(pad);
      return;
    }
    setBusy(true);
    try {
      if (format === "png") await downloadScratchpadPng(pad, theme, darkBackground);
      else await downloadScratchpadPdf(pad, theme, darkBackground);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Download failed");
    } finally {
      setBusy(false);
    }
  }

  const item = (format: Format, icon: ReactNode, label: string) => (
    <button
      type="button"
      role="menuitem"
      data-testid={`scratchpad-download-${format}`}
      disabled={busy}
      className="flex min-h-9 w-full items-center gap-2 rounded px-2 text-left text-sm outline-hidden hover:bg-surface-highest focus-visible:bg-surface-highest disabled:opacity-50"
      onClick={() => void exportAs(format)}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          data-testid="scratchpad-download"
          size="sm"
          variant="outline"
          aria-haspopup="menu"
          disabled={busy}
        >
          <Download size={12} className="mr-1" /> Download
          <ChevronDown size={12} className="ml-1" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-testid="scratchpad-download-menu"
        align="end"
        sideOffset={4}
        collisionPadding={8}
        role="menu"
        aria-label="Download format"
        className="z-50 w-52 rounded-md border border-outline-variant bg-surface-high p-1 shadow-lg"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement)
            .querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
            ?.focus();
        }}
        onKeyDown={moveMenuFocus}
      >
        {item(
          "original",
          <Download size={14} aria-hidden />,
          `Original (${SCRATCHPAD_FILES[pad.kind].extension})`,
        )}
        {item("png", <ImageDown size={14} aria-hidden />, "PNG image")}
        {item("pdf", <FileText size={14} aria-hidden />, "PDF")}
      </PopoverContent>
    </Popover>
  );
}
