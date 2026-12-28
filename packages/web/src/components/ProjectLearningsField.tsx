import { HelpPopover } from "@/components/HelpPopover";

export function ProjectLearningsField({
  enabled,
  onChange,
  active,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  active: boolean;
}) {
  return (
    <div className="flex items-center gap-1 md:col-span-2">
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="project-learnings-enabled"
          checked={enabled}
          disabled={!active && !enabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        Enable Learnings
      </label>
      <HelpPopover label="Project Learnings" testId="project-learnings-help">
        Enable on an active project to create its Learnings knowledge base and run a daily digest at
        03:00 server time. Turning it off pauses the digest and keeps your documents. Existing
        schedules are preserved.
      </HelpPopover>
    </div>
  );
}
