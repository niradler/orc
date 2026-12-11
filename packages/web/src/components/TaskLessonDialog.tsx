import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import { FormDialog } from "@/components/FormDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { Textarea } from "@/components/ui/textarea";
import { useInvalidateKb } from "@/hooks/useKnowledge";

export function TaskLessonDialog({
  taskId,
  projectId,
  onClose,
}: {
  taskId: string;
  projectId: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const invalidate = useInvalidateKb();
  const [title, setTitle] = useState("");
  const [lesson, setLesson] = useState("");
  const canSave = Boolean(title.trim() && lesson.trim());
  const capture = useMutation({
    mutationFn: () =>
      api.learning.capture(projectId, {
        task_id: taskId,
        title,
        lesson,
      }),
  });

  return (
    <FormDialog
      open
      dirty={Boolean(title || lesson)}
      busy={capture.isPending}
      onClose={onClose}
      testId="task-lesson-dialog"
      className="sm:max-w-lg!"
    >
      {(requestClose, closeAfterSave) => (
        <>
          <DialogHeader>
            <DialogTitle>Save to Knowledge</DialogTitle>
            <DialogDescription>Searchable in this project. Keep secrets out.</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSave || capture.isPending) return;
              capture.mutate(undefined, {
                onSuccess: ({ kb_id: kbId, document_id }) => {
                  void invalidate();
                  closeAfterSave();
                  const params = new URLSearchParams({
                    project: projectId,
                    kb: kbId,
                    document: document_id,
                  });
                  void navigate(`/knowledge/base?${params}`);
                },
              });
            }}
          >
            <div className="work-form-body space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="task-lesson-title">Title</Label>
                <Input
                  id="task-lesson-title"
                  data-testid="task-lesson-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={120}
                  required
                  disabled={capture.isPending}
                  className="max-md:h-11"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Label htmlFor="task-lesson-text">Lesson</Label>
                  <HelpPopover label="Writing a lesson" testId="task-lesson-help">
                    Record a verified finding you can use later. The document links to this task and
                    records the review ID.
                  </HelpPopover>
                </div>
                <Textarea
                  id="task-lesson-text"
                  data-testid="task-lesson-text"
                  value={lesson}
                  onChange={(event) => setLesson(event.target.value)}
                  rows={4}
                  maxLength={2000}
                  required
                  disabled={capture.isPending}
                />
              </div>
              {capture.isError && (
                <p role="alert" className="text-sm text-error">
                  {capture.error.message}
                </p>
              )}
            </div>
            <DialogFooter className="work-form-footer">
              <Button
                type="button"
                variant="ghost"
                onClick={requestClose}
                disabled={capture.isPending}
                className="max-md:h-11"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                data-testid="task-lesson-save"
                disabled={!canSave || capture.isPending}
                className="max-md:h-11"
              >
                {capture.isPending ? "Saving…" : "Save lesson"}
              </Button>
            </DialogFooter>
          </form>
        </>
      )}
    </FormDialog>
  );
}
