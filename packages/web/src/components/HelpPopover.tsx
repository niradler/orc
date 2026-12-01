import { Portal } from "@radix-ui/react-tooltip";
import { Info } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

export function HelpPopover({
  label,
  children,
  testId = "view-help",
}: {
  label: string;
  children: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const pinnedAtPress = useRef(false);
  return (
    <TooltipProvider>
      <Tooltip
        open={open}
        onOpenChange={(next) => {
          if (!next) pinned.current = false;
          setOpen(next);
        }}
        delayDuration={150}
      >
        <TooltipTrigger asChild>
          <Button
            actionHelp={false}
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 text-outline lg:size-8"
            aria-label={`About ${label}`}
            data-testid={testId}
            onPointerDown={() => {
              pinnedAtPress.current = pinned.current;
            }}
            onClick={(event) => {
              event.preventDefault();
              if (event.detail === 0) {
                pinned.current = !open;
                return setOpen(!open);
              }
              pinned.current = !pinnedAtPress.current;
              setOpen(pinned.current);
            }}
          >
            <Info aria-hidden />
          </Button>
        </TooltipTrigger>
        <Portal>
          <TooltipContent
            side="bottom"
            align="start"
            collisionPadding={16}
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
