import type { KbTrashItem } from "@orcai/core/kb";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { KB_KEY, useInvalidateKb } from "@/hooks/useKnowledge";

export function KbTrash({ kbId }: { kbId: string }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [confirm, setConfirm] = useState("");
  const invalidate = useInvalidateKb();
  const trash = useQuery({
    queryKey: [KB_KEY, "trash", kbId],
    queryFn: () => api.kb.trash(kbId),
    enabled: open,
  });
  const action = useMutation({
    mutationFn: async ({ item, purge }: { item: KbTrashItem; purge: boolean }) => {
      if (purge) await api.kb.purge(item, confirm);
      else await api.kb.undelete(item.id);
    },
    onSuccess: async () => {
      setSelected(null);
      setConfirm("");
      await invalidate();
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setSelected(null);
        setConfirm("");
        action.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="max-sm:size-11"
          data-testid="kb-trash"
          aria-label="Trash"
          title="Trash"
        >
          <Trash2 size={16} />
        </Button>
      </DialogTrigger>
      <DialogContent
        className="text-sm max-sm:w-[calc(100%-2rem)] max-sm:rounded-lg"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>Trash</DialogTitle>
        </DialogHeader>
        <div className="min-w-0 divide-y divide-outline-variant" data-testid="kb-trash-list">
          {trash.isPending ? (
            <p role="status">Loading Trash…</p>
          ) : trash.error ? (
            <p role="alert">{trash.error.message}</p>
          ) : !trash.data.length ? (
            <p className="text-outline">Trash is empty.</p>
          ) : (
            trash.data.map((item) => {
              const key = `${item.id}-${item.deleted_at}`;
              const eligible = Date.now() >= item.purge_after;
              return (
                <div key={key} className="py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-0 flex-1 basis-44">
                      <div className="wrap-anywhere font-medium">{item.title}</div>
                      <div className="wrap-anywhere text-xs text-outline">
                        {item.path} · Rev {item.revision}
                      </div>
                      <div className="wrap-anywhere text-xs text-outline">
                        Deleted {new Date(item.deleted_at).toLocaleDateString()} by{" "}
                        {item.deleted_by}
                        {!eligible &&
                          ` · Purge available ${new Date(item.purge_after).toLocaleString()}`}
                      </div>
                    </div>
                    {item.purge_started_at !== null ? (
                      <span>Purge unfinished</span>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        disabled={action.isPending}
                        data-testid="kb-trash-restore"
                        onClick={() => action.mutate({ item, purge: false })}
                      >
                        Restore
                      </Button>
                    )}
                    {eligible && selected !== key && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        data-testid="kb-trash-purge"
                        disabled={action.isPending}
                        onClick={() => {
                          setSelected(key);
                          setConfirm("");
                        }}
                      >
                        {item.purge_started_at !== null ? "Retry purge" : "Purge"}
                      </Button>
                    )}
                  </div>
                  {selected === key && (
                    <div className="mt-2 space-y-2">
                      <label htmlFor="kb-trash-path" className="block wrap-anywhere">
                        Permanently erase this document, revisions, files and comments. Type{" "}
                        <strong>{item.path}</strong> to confirm.
                        <Input
                          id="kb-trash-path"
                          data-testid="kb-trash-path"
                          autoComplete="off"
                          value={confirm}
                          onChange={(e) => setConfirm(e.target.value)}
                        />
                      </label>
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          disabled={action.isPending}
                          onClick={() => setSelected(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="destructive"
                          data-testid="kb-trash-confirm"
                          disabled={action.isPending || confirm !== item.path}
                          onClick={() => action.mutate({ item, purge: true })}
                        >
                          Purge permanently
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {action.error && <p role="alert">{action.error.message}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
