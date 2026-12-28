import { Portal } from "@radix-ui/react-tooltip";
import { Info } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

export function HelpPopover({
  label,
  children,
  icon = <Info aria-hidden />,
  testId = "view-help",
  side = "bottom",
  className = "size-11 shrink-0 text-outline lg:size-8",
}: {
  label: string;
  children: ReactNode;
  icon?: ReactNode;
  testId?: string;
  side?: "top" | "bottom";
  className?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  function dismiss(): void {
    setPinned(false);
    setPreviewOpen(false);
  }
  return (
    <TooltipProvider>
      <Tooltip open={pinned || previewOpen} onOpenChange={setPreviewOpen} delayDuration={150}>
        <TooltipTrigger asChild>
          <Button
            actionHelp={false}
            type="button"
            variant="ghost"
            size="icon"
            className={className}
            aria-label={`About ${label}`}
            data-testid={testId}
            ref={trigger}
            onBlur={(event) => {
              // Clicking non-focusable text in pinned help blurs the trigger too.
              if (event.relatedTarget) dismiss();
            }}
            onClick={(event) => {
              event.preventDefault();
              setPreviewOpen(false);
              setPinned((previous) => !previous);
            }}
          >
            {icon}
          </Button>
        </TooltipTrigger>
        <Portal>
          <TooltipContent
            side={side}
            align="start"
            collisionPadding={16}
            onEscapeKeyDown={dismiss}
            onPointerDownOutside={(event) => {
              const target = event.detail.originalEvent.target;
              if (target instanceof Node && trigger.current?.contains(target)) return;
              dismiss();
            }}
            className="w-80 max-w-[calc(100vw-2rem)] border-control-border bg-surface-high px-3 py-2.5 text-sm leading-relaxed"
            data-testid={`${testId}-content`}
          >
            {children}
          </TooltipContent>
        </Portal>
      </Tooltip>
    </TooltipProvider>
  );
}
