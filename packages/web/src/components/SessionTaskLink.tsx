import { Link2, Unlink2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { LiveSession, TaskStatus } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskPicker } from "@/components/TaskPicker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useSessionArtifacts, useSessionAssociation } from "@/hooks/useSessions";
import { scopedSessionPath } from "@/lib/live-sessions";

export function SessionTaskLink({
  session,
  linkTestId = "open-task",
  showTasks = true,
  actionClass,
}: {
  session: LiveSession;
  linkTestId?: string;
  showTasks?: boolean;
  actionClass?: string;
}) {
  const [params] = useSearchParams();
  const [open, setOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const link = useSessionAssociation();
  const scope = params.get("project") ?? session.project_id;
  const { data } = useSessionArtifacts(session.id);
  const tasks = data?.tasks ?? (session.task ? [{ ...session.task, attached: false }] : []);
  const attached = tasks.filter((task) => task.attached);
  async function select(taskId: string, action: "attach" | "detach" = "attach"): Promise<void> {
    try {
      await link.mutateAsync({
        id: session.id,
        association: { target: { kind: "task", id: taskId }, action },
      });
      setOpen(false);
    } catch {
      // Mutation error is rendered in the dialog; keep the selection available for retry.
    }
  }

  return (
    <div className="min-w-0 space-y-1">
      {showTasks &&
        tasks.map((task) => (
          <div key={task.id} className="min-w-0">
            <Link
              data-testid={linkTestId}
              to={scopedSessionPath(`/tasks/${task.id}`, scope)}
              className="block max-w-64 truncate text-sm text-primary hover:underline"
              title={task.title}
            >
              {task.title}
            </Link>
            {task.status && <StatusBadge status={task.status as TaskStatus} className="px-0" />}
          </div>
        ))}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          setOpen(value);
          if (value) {
            link.reset();
          }
        }}
      >
        <DialogTrigger asChild>
          <button
            type="button"
            data-testid="link-task"
            className={
              actionClass ??
              "inline-flex min-h-9 items-center gap-1.5 text-xs text-outline hover:text-on-surface max-sm:min-h-11 pointer-coarse:min-h-11"
            }
          >
            <Link2 size={13} />
            Attach task
          </button>
        </DialogTrigger>
        <DialogContent
          aria-describedby={undefined}
          data-testid="session-task-dialog"
          className="max-h-[85dvh] w-[calc(100%-2rem)] overflow-y-auto"
          onOpenAutoFocus={(event) => {
            if (!heading.current) return;
            event.preventDefault();
            heading.current.focus();
          }}
        >
          <DialogHeader>
            <div className="flex items-center gap-1">
              <DialogTitle ref={heading} tabIndex={-1}>
                Attach session to a task
              </DialogTitle>
              <HelpPopover label="Attach session to a task" testId="session-task-dialog-help">
                Choose a task or paste its exact ID. You can attach the same session to several
                tasks.
              </HelpPopover>
            </div>
          </DialogHeader>
          {link.error && (
            <p role="alert" className="text-sm text-error">
              {link.error.message}
            </p>
          )}
          <TaskPicker
            projectId={session.project_id}
            pending={link.isPending}
            attachedIds={attached.map((task) => task.id)}
            onSelect={(id) => select(id)}
          />
          {attached.length > 0 && (
            <section className="space-y-1 border-t border-border pt-3">
              <h3 className="text-xs font-medium text-muted-foreground">Attached tasks</h3>
              <ul className="divide-y divide-border">
                {attached.map((task) => (
                  <li key={task.id} className="flex min-w-0 items-center gap-2">
                    <span className="flex-1 truncate text-sm" title={task.title}>
                      {task.title}
                    </span>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8 shrink-0 max-sm:size-11 pointer-coarse:size-11"
                      data-testid="session-task-unlink"
                      aria-label={`Detach ${task.title}`}
                      disabled={link.isPending}
                      onClick={() => void select(task.id, "detach")}
                    >
                      <Unlink2 size={14} aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
