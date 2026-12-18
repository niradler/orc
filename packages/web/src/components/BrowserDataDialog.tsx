import type {
  PreviewBrowserData,
  PreviewProfileChoice,
  PreviewSavedLogin,
} from "@orcai/core/desktop-preview";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { desktopBridge } from "@/lib/desktop-bridge";
import { BrowserImportPanel } from "./BrowserImportPanel";

type DataTab = "import" | "bookmarks" | "history" | "logins";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Browser data request failed";
}

export function BrowserDataDialog({
  open,
  onOpenChange,
  profileId,
  targetLabel,
  sessionId,
  onOpenUrl,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  profileId: PreviewProfileChoice;
  targetLabel: string;
  sessionId: string;
  onOpenUrl(url: string): void;
}) {
  const bridge = desktopBridge()?.preview;
  const [tab, setTab] = useState<DataTab>("import");
  const [data, setData] = useState<PreviewBrowserData | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fillBusy, setFillBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const dataSession = profileId === "temporary" ? sessionId : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision refreshes the list after imports or clears
  useEffect(() => {
    if (!open || !bridge) return;
    let active = true;
    setData(null);
    setLoading(true);
    setError(null);
    setStatus(null);
    void bridge
      .browserData(profileId, dataSession)
      .then((value) => {
        if (active) setData(value);
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, bridge, profileId, dataSession, revision]);
  async function clearData(): Promise<void> {
    if (!bridge || busy) return;
    if (
      !window.confirm(`Clear imported bookmarks, history and saved passwords for ${targetLabel}?`)
    )
      return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await bridge.clearBrowserData(profileId, dataSession);
      setRevision((value) => value + 1);
      setStatus("Imported browser data cleared.");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  async function fill(login: PreviewSavedLogin): Promise<void> {
    if (!bridge || fillBusy) return;
    setFillBusy(login.id);
    setError(null);
    setStatus(null);
    try {
      await bridge.fillLogin(sessionId, login.id);
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setFillBusy(null);
    }
  }
  const tabs: { id: DataTab; label: string }[] = [
    { id: "import", label: "Import" },
    { id: "bookmarks", label: `Bookmarks${data ? ` (${data.bookmarks.length})` : ""}` },
    { id: "history", label: `History${data ? ` (${data.history.length})` : ""}` },
    { id: "logins", label: `Saved logins${data ? ` (${data.logins.length})` : ""}` },
  ];
  const hasData =
    !!data && (data.bookmarks.length > 0 || data.history.length > 0 || data.logins.length > 0);
  const tabClass =
    "inline-flex min-h-8 items-center rounded-md px-2 text-xs text-on-surface-variant hover:bg-surface-highest hover:text-on-surface disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-focus";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="browser-data-dialog">
        <DialogTitle>Browser data</DialogTitle>
        <DialogDescription>
          Imported bookmarks, history and saved logins for {targetLabel}. Saved passwords stay
          encrypted on this computer and are never shown in this list.
        </DialogDescription>
        <div
          role="tablist"
          aria-label="Browser data sections"
          className="mt-3 flex flex-wrap gap-1 border-b border-border pb-2"
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tabClass + (tab === item.id ? " bg-surface-highest text-on-surface" : "")}
              data-testid={`browser-data-tab-${item.id}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {error && (
          <p role="alert" className="mt-2 text-xs text-error">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {status}
          </p>
        )}
        {tab === "import" ? (
          <div className="mt-3 max-h-[60vh] overflow-y-auto pr-1">
            <BrowserImportPanel
              targetProfileId={profileId}
              targetLabel={targetLabel}
              sessionId={sessionId}
              heading={false}
              onImported={() => setRevision((value) => value + 1)}
            />
            <div className="mt-4 border-t border-border pt-3">
              <Button
                variant="ghost"
                disabled={busy || loading || !bridge || !hasData}
                data-testid="browser-data-clear"
                onClick={() => void clearData()}
              >
                Clear imported data
              </Button>
            </div>
          </div>
        ) : loading ? (
          <p role="status" className="mt-3 text-xs text-muted-foreground">
            Loading browser data…
          </p>
        ) : tab === "bookmarks" ? (
          <div className="mt-3 max-h-[55vh] overflow-y-auto" data-testid="browser-data-bookmarks">
            {data?.bookmarks.length ? (
              <ul className="space-y-1">
                {data.bookmarks.map((bookmark) => (
                  <li key={bookmark.id}>
                    <button
                      type="button"
                      data-testid="browser-data-bookmark-open"
                      className="min-w-0 w-full rounded-md px-2 py-1 text-left hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus"
                      onClick={() => {
                        onOpenUrl(bookmark.url);
                        onOpenChange(false);
                      }}
                    >
                      <span className="block truncate text-sm">{bookmark.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {bookmark.folder ? `${bookmark.folder} · ` : ""}
                        {bookmark.url}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                No imported bookmarks for {targetLabel}.
              </p>
            )}
          </div>
        ) : tab === "history" ? (
          <div className="mt-3 max-h-[55vh] overflow-y-auto" data-testid="browser-data-history">
            {data?.history.length ? (
              <ul className="space-y-1">
                {data.history.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      data-testid="browser-data-history-open"
                      className="min-w-0 w-full rounded-md px-2 py-1 text-left hover:bg-surface-highest focus-visible:outline-2 focus-visible:outline-focus"
                      onClick={() => {
                        onOpenUrl(entry.url);
                        onOpenChange(false);
                      }}
                    >
                      <span className="block truncate text-sm">{entry.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {entry.visitedAt ? `${new Date(entry.visitedAt).toLocaleString()} · ` : ""}
                        {entry.url}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                No imported history for {targetLabel}.
              </p>
            )}
          </div>
        ) : (
          <div className="mt-3 max-h-[55vh] overflow-y-auto" data-testid="browser-data-logins">
            {data?.logins.length ? (
              <ul className="space-y-1">
                {data.logins.map((login) => (
                  <li
                    key={login.id}
                    className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{login.username || "No username"}</p>
                      <p className="truncate text-xs text-muted-foreground">{login.origin}</p>
                    </div>
                    <Button
                      variant="outline"
                      className="h-8 text-xs"
                      data-testid="browser-data-fill"
                      disabled={!!fillBusy}
                      onClick={() => void fill(login)}
                    >
                      {fillBusy === login.id ? "Filling…" : "Fill"}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                No imported saved logins for {targetLabel}.
              </p>
            )}
            <p className="mt-2 text-xs text-muted-foreground">
              Open the saved login's site in this chat's browser tab, then use Fill to fill the
              username and password fields for you to review and submit.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
