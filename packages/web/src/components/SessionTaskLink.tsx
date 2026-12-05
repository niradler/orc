import { Link2 } from "lucide-react";
import { useState } from "react";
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
import { useLinkSessionTask, useSessionArtifacts } from "@/hooks/useSessions";
import { scopedSessionPath } from "@/lib/live-sessions";

export function SessionTaskLink({
  session,
  linkTestId = "open-task",
}: {
  session: LiveSession;
  linkTestId?: string;
}) {
  const [params] = useSearchParams();
  const [open, setOpen] = useState(false);
  const link = useLinkSessionTask();
  const scope = params.get("project") ?? session.project_id;
  const { data } = useSessionArtifacts(session.id);
  const tasks = data?.tasks ?? (session.task ? [{ ...session.task, attached: false }] : []);
  async function select(taskId: string, action: "attach" | "detach" = "attach"): Promise<void> {
    try {
      await link.mutateAsync({ id: session.id, taskId, action });
      setOpen(false);
    } catch {
      // Mutation error is rendered in the dialog; keep the selection available for retry.
    }
  }

  return (
    <div className="min-w-0 space-y-1">
      {tasks.map((task) => (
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
            className="inline-flex min-h-9 items-center gap-1.5 text-xs text-outline hover:text-on-surface"
          >
            <Link2 size={13} />
            Attach task
          </button>
        </DialogTrigger>
        <DialogContent
          aria-describedby={undefined}
          data-testid="session-task-dialog"
          className="max-h-[85dvh] w-[calc(100%-2rem)] overflow-y-auto"
        >
          <DialogHeader>
            <div className="flex items-center gap-1">
              <DialogTitle>Attach session to a task</DialogTitle>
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
            onSelect={(id) => select(id)}
          />
          <div className="flex flex-wrap gap-2">
            {tasks
              .filter((task) => task.attached)
              .map((task) => (
                <Button
                  key={task.id}
                  variant="outline"
                  data-testid="session-task-unlink"
                  disabled={link.isPending}
                  onClick={() => void select(task.id, "detach")}
                >
                  Detach from {task.title}
                </Button>
              ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
