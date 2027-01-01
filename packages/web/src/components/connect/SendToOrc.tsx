import type { SendItem } from "@orcai/core/peers";
import { useQuery } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, getApiUrl } from "@/api/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorText, usePeers, useRefreshPeers } from "@/hooks/usePeers";
import { viewingPeer } from "@/lib/orc-servers";

export type Sendable = Pick<SendItem, "kind" | "ref" | "scope"> & {
  title: string;
  /** Why this can only be copied, when it can. */
  copyOnly?: string | undefined;
};

const MOVED: Partial<Record<SendItem["kind"], string>> = {
  project:
    "Once they accept it, the project is archived here and its jobs stop. Its knowledge and chats stay here.",
};

export function SendToOrc({ item, onClose }: { item: Sendable; onClose: () => void }) {
  const refresh = useRefreshPeers();
  const { data, error: listError } = usePeers();
  const [picked, setPicked] = useState("");
  const peer = data?.peers.find((one) => one.id === picked) ?? data?.peers[0];
  const [mode, setMode] = useState<"copy" | "move">("copy");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<"sent" | "trying" | null>(null);
  const [error, setError] = useState("");
  const status = useQuery({
    queryKey: ["peer-status", getApiUrl(), peer?.id],
    queryFn: () => api.peers.status(peer?.id ?? ""),
    enabled: !!peer,
  });
  const hint = !status.data
    ? ""
    : !status.data.reachable
      ? `This ORC has no address for ${peer?.name}. Add one in Settings → Connect, under View activity.`
      : !status.data.online
        ? `${peer?.name} does not answer now. It is sent when it is back.`
        : status.data.access === "off"
          ? `${peer?.name} is set to Off for you. It is sent when they allow it.`
          : "";

  async function send(): Promise<void> {
    if (!peer) return;
    setBusy(true);
    setError("");
    try {
      const move = await api.peers.send(peer.id, {
        kind: item.kind,
        ref: item.ref,
        ...(item.scope ? { scope: item.scope } : {}),
        mode,
      });
      void refresh();
      if (move.state === "failed") setError(move.note ?? `${peer.name} did not take it.`);
      else setSent(move.state === "queued" ? "trying" : "sent");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md" data-testid="send-orc-dialog">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">Send “{item.title}”</DialogTitle>
          <DialogDescription>
            It waits on the other ORC until someone there accepts it.
          </DialogDescription>
        </DialogHeader>
        {sent ? (
          <p role="status" data-testid="send-orc-sent" className="text-sm">
            {sent === "sent"
              ? `Sent to ${peer?.name}.`
              : `${peer?.name} did not take it yet. ORC keeps trying.`}{" "}
            See its answer in{" "}
            <Link className="underline" to="/settings?settingsSection=connect" onClick={onClose}>
              Settings → Connect
            </Link>
            .
          </p>
        ) : data && !data.peers.length ? (
          <p className="text-sm" data-testid="send-orc-none">
            No connected ORCs yet.{" "}
            <Link className="underline" to="/settings?settingsSection=connect" onClick={onClose}>
              Connect one
            </Link>
            .
          </p>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="send-orc-to" className="text-sm">
                To
              </label>
              <select
                id="send-orc-to"
                data-testid="send-orc-to"
                className="form-control form-control-single"
                disabled={busy}
                value={peer?.id ?? ""}
                onChange={(event) => setPicked(event.target.value)}
              >
                {data?.peers.map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.name}
                  </option>
                ))}
              </select>
              {hint && <p className="text-sm text-tertiary">{hint}</p>}
            </div>
            <fieldset disabled={busy} className="space-y-1">
              <legend className="sr-only">Keep or move</legend>
              <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                <input
                  type="radio"
                  name="send-orc-mode"
                  data-testid="send-orc-copy"
                  checked={mode === "copy"}
                  onChange={() => setMode("copy")}
                />
                Keep a copy here
              </label>
              <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                <input
                  type="radio"
                  name="send-orc-mode"
                  data-testid="send-orc-move"
                  disabled={!!item.copyOnly}
                  checked={mode === "move"}
                  onChange={() => setMode("move")}
                />
                Move it
              </label>
              <p className="text-xs text-muted-foreground">
                {item.copyOnly ??
                  (mode === "move"
                    ? (MOVED[item.kind] ?? "Removed here once they accept it.")
                    : "")}
              </p>
            </fieldset>
          </div>
        )}
        {(error || listError) && (
          <p role="alert" data-testid="send-orc-error" className="text-sm text-error">
            {error || listError?.message}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {sent ? "Close" : "Cancel"}
          </Button>
          {!sent && (
            <Button
              data-testid="send-orc-submit"
              disabled={busy || !peer}
              onClick={() => void send()}
            >
              {busy ? "Sending…" : "Send"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SendToOrcButton({ item }: { item: Sendable }) {
  const [open, setOpen] = useState(false);
  if (viewingPeer()) return null;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid={`send-orc-${item.kind}`}
        aria-label={`Send to another ORC: ${item.title}`}
        onClick={() => setOpen(true)}
      >
        <Send size={12} className="mr-1" /> Send to…
      </Button>
      {open && <SendToOrc item={item} onClose={() => setOpen(false)} />}
    </>
  );
}
