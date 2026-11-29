import { cn } from "@/lib/utils";

export function OrcLoader({
  label,
  testId = "orc-loader",
  className,
}: {
  label: string;
  testId?: string;
  className?: string;
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className={cn("flex items-center gap-3 text-sm text-muted-foreground", className)}
    >
      <img
        src="/favicon.svg"
        alt=""
        aria-hidden
        data-testid="orc-loader-mark"
        className="size-8 shrink-0 motion-safe:animate-orc-pulse"
      />
      <span>{label}</span>
    </div>
  );
}
