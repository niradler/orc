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
      <svg
        viewBox="210 210 604 604"
        aria-hidden
        data-testid="orc-loader-mark"
        className="size-7 shrink-0 text-foreground"
      >
        <path
          d="M512 232 L792 512 L512 792 L232 512 Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="44"
          strokeLinejoin="round"
          className="origin-center [transform-box:fill-box] motion-safe:animate-orc-spin"
        />
        <path
          d="M512 394 L630 512 L512 630 L394 512 Z"
          fill="currentColor"
          className="origin-center [transform-box:fill-box] motion-safe:animate-orc-spin-reverse"
        />
      </svg>
      <span>{label}</span>
    </div>
  );
}
