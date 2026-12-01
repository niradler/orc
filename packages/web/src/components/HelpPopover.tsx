import { Portal } from "@radix-ui/react-tooltip";
import { Info } from "lucide-react";
import { type ReactNode, useState } from "react";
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
  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen} delayDuration={150}>
        <TooltipTrigger asChild>
          <Button
            actionHelp={false}
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 text-outline lg:size-8"
            aria-label={`About ${label}`}
            data-testid={testId}
            onClick={(event) => {
              event.preventDefault();
              setOpen(event.detail === 0 ? !open : true);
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
