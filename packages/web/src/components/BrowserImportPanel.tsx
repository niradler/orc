import type {
  PreviewBrowserImportKinds,
  PreviewImportSource,
  PreviewProfileChoice,
  PreviewStoreProfile,
} from "@orcai/core/desktop-preview";
import { useEffect, useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { desktopBridge } from "@/lib/desktop-bridge";

const kindLabels: Record<keyof PreviewBrowserImportKinds, string> = {
  bookmarks: "Bookmarks",
  history: "History",
  passwords: "Saved passwords",
};

export function BrowserImportPanel({
  targetProfileId,
  targetLabel,
  sessionId,
  heading = true,
  onImported,
}: {
  targetProfileId: PreviewProfileChoice;
  targetLabel: string;
  sessionId?: string;
  heading?: boolean;
  onImported?: () => void;
}) {
  const bridge = desktopBridge()?.preview;
  const [port, setPort] = useState("9222");
  const [stores, setStores] = useState<PreviewStoreProfile[]>([]);
  const [store, setStore] = useState("");
  const [source, setSource] = useState<PreviewImportSource | null>(null);
  const [sites, setSites] = useState<string[]>([]);
  const [kinds, setKinds] = useState<PreviewBrowserImportKinds>({
    bookmarks: false,
    history: false,
    passwords: false,
  });
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(
    () => () => {
      void bridge?.cancelImport();
    },
    [bridge],
  );
  // A different target profile owns a different cookie jar; do not carry a selection across it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetProfileId and sessionId are reset triggers, not reads
  useEffect(() => {
    setSource(null);
    setSites([]);
    setKinds({ bookmarks: false, history: false, passwords: false });
    setStatus(null);
    setError(null);
  }, [targetProfileId, sessionId]);
  const selectedStore = stores.find((value) => value.id === store);
  const blocked = selectedStore?.blockedReason;
  const cookiesAvailable = !!selectedStore?.capabilities.cookies && !blocked;
  const dataAvailable =
    !!selectedStore &&
    (selectedStore.capabilities.bookmarks ||
      selectedStore.capabilities.history ||
      selectedStore.capabilities.passwords);
  const kindsChosen = kinds.bookmarks || kinds.history || kinds.passwords;
  const temporaryUnavailable = targetProfileId === "temporary" && !sessionId;
  async function run(work: () => Promise<void>, importWork = false): Promise<void> {
    if (busy || temporaryUnavailable) return;
    setBusy(true);
    setImporting(importWork);
    setError(null);
    setStatus(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Browser import failed");
    } finally {
      setBusy(false);
      setImporting(false);
    }
  }
  function chooseStore(id: string): void {
    setStore(id);
    setSource(null);
    setSites([]);
    const chosen = stores.find((value) => value.id === id);
    setKinds({
      bookmarks: !!chosen?.capabilities.bookmarks,
      history: !!chosen?.capabilities.history,
      passwords: !!chosen?.capabilities.passwords,
    });
  }
  return (
    <div data-testid="browser-import-panel">
      {heading && (
        <div className="flex items-center gap-1">
          <span className="inline-flex items-center gap-1 text-xs font-medium">
            Import browser data into {targetLabel}
            <HelpPopover label="Importing browser data" testId="browser-import-help">
              Copies selected sites' logins into {targetLabel}, and merges bookmarks, history and
              saved passwords from Chromium browser profiles. Close the source browser before
              importing files; OS keychain approval may be needed. On Windows, Chrome and Edge use
              app-bound cookie encryption, so their cookies need the live-browser connection below,
              while bookmarks, history and saved passwords still import directly.
            </HelpPopover>
          </span>
        </div>
      )}
      {temporaryUnavailable ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Save a browser profile or open a chat tab before importing browser data.
        </p>
      ) : (
        <>
          <div className="my-2 flex flex-wrap gap-2">
            <Button
              disabled={busy || !targetProfileId}
              data-testid="browser-import-stores"
              onClick={() =>
                void run(async () => {
                  if (!bridge) return;
                  setSource(null);
                  setSites([]);
                  setStore("");
                  setStores([]);
                  setKinds({ bookmarks: false, history: false, passwords: false });
                  const found = await bridge.importStores();
                  setStores(found);
                  if (!found.length)
                    setStatus(
                      "No supported browser profiles found. Use the live-browser connection below.",
                    );
                }, true)
              }
            >
              Scan browser profiles
            </Button>
            {stores.length > 0 && (
              <select
                aria-label="Source browser profile"
                disabled={busy}
                className="form-control form-control-single min-w-0"
                value={store}
                onChange={(event) => chooseStore(event.target.value)}
              >
                <option value="">Choose source profile</option>
                {stores.map((value) => (
                  <option key={value.id} value={value.id}>
                    {value.name}
                  </option>
                ))}
              </select>
            )}
            {store && (
              <Button
                disabled={busy || !targetProfileId || !cookiesAvailable}
                data-testid="browser-import-store-discover"
                onClick={() =>
                  void run(async () => {
                    if (!bridge) return;
                    setSource(null);
                    setSites([]);
                    setSource(await bridge.discoverStore(store));
                  }, true)
                }
              >
                Choose source sites
              </Button>
            )}
          </div>
          {blocked && (
            <p
              role="status"
              data-testid="browser-import-store-blocked"
              className="mb-2 text-xs text-muted-foreground"
            >
              {blocked}
            </p>
          )}
          {selectedStore && !blocked && !selectedStore.capabilities.cookies && (
            <p
              role="status"
              data-testid="browser-import-store-no-cookies"
              className="mb-2 text-xs text-muted-foreground"
            >
              This source profile has no readable cookie store.
            </p>
          )}
          {selectedStore && dataAvailable && (
            <div
              className="my-3 rounded-md border border-border p-2"
              data-testid="browser-import-data"
            >
              <p className="inline-flex items-center gap-1 text-xs font-medium">
                Bookmarks, history and saved passwords
                <HelpPopover label="More browser data" testId="browser-import-data-help">
                  Merges selected data into {targetLabel}. Existing bookmarks and history are
                  matched by URL, and saved logins by site and username. Saved passwords stay
                  encrypted on this computer and are only used to fill the current site's login
                  form; agents cannot read them.
                </HelpPopover>
              </p>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                {(Object.keys(kindLabels) as (keyof PreviewBrowserImportKinds)[]).map((kind) => (
                  <label key={kind} className="flex min-h-9 items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      data-testid={`browser-import-data-${kind}`}
                      checked={kinds[kind]}
                      disabled={busy || !selectedStore.capabilities[kind]}
                      onChange={(event) =>
                        setKinds((old) => ({ ...old, [kind]: event.target.checked }))
                      }
                    />
                    {kindLabels[kind]}
                  </label>
                ))}
              </div>
              <Button
                className="mt-2"
                disabled={busy || !targetProfileId || !kindsChosen}
                data-testid="browser-import-data-transfer"
                onClick={() =>
                  void run(async () => {
                    if (!bridge) return;
                    const result = await bridge.importBrowserData(
                      store,
                      targetProfileId,
                      kinds,
                      targetProfileId === "temporary" ? sessionId : undefined,
                    );
                    const imported = [
                      ...(result.bookmarks ? [`${result.bookmarks} bookmarks`] : []),
                      ...(result.history ? [`${result.history} history entries`] : []),
                      ...(result.passwords ? [`${result.passwords} saved passwords`] : []),
                    ];
                    const summary = imported.length
                      ? `Imported ${imported.join(", ")}; skipped ${result.skipped}.`
                      : `No data imported; skipped ${result.skipped}.`;
                    setStatus(
                      `${summary}${result.warnings?.length ? ` ${result.warnings.join(" ")}` : ""}`,
                    );
                    onImported?.();
                  }, true)
                }
              >
                Import selected data
              </Button>
            </div>
          )}
          <a
            className="text-xs underline"
            href="https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session"
            target="_blank"
            rel="noreferrer"
          >
            Chrome connection instructions
          </a>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="number"
              min={1024}
              max={65535}
              aria-label="Source browser debugging port"
              data-testid="browser-import-port"
              className="form-control form-control-single w-28"
              value={port}
              onChange={(event) => setPort(event.target.value)}
            />
            <Button
              disabled={busy || !targetProfileId}
              data-testid="browser-import-discover"
              onClick={() =>
                void run(async () => {
                  if (!bridge) return;
                  setSource(null);
                  setSites([]);
                  setSource(await bridge.discoverImport(Number(port)));
                }, true)
              }
            >
              Find source sites
            </Button>
            <HelpPopover label="Live browser connection" testId="browser-import-live-help">
              Connect a Chrome/Edge profile with local debugging enabled, then pick sites. Only
              those sites' cookies are copied; passwords and device-bound sessions are not. Some
              sites need a fresh sign-in.
            </HelpPopover>
          </div>
          {source && (
            <div className="mt-3">
              <p className="text-xs text-muted-foreground">
                {source.name} · Select sites to copy into {targetLabel}
              </p>
              <label className="mt-2 flex min-h-9 items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  data-testid="browser-import-all"
                  checked={sites.length === source.sites.length}
                  onChange={(event) => setSites(event.target.checked ? source.sites : [])}
                />
                All {source.sites.length} sites
              </label>
              <div className="max-h-48 overflow-y-auto">
                {source.sites.map((site) => (
                  <label key={site} className="flex min-h-9 items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={sites.includes(site)}
                      onChange={(event) =>
                        setSites((old) =>
                          event.target.checked
                            ? [...old, site]
                            : old.filter((value) => value !== site),
                        )
                      }
                    />
                    {site}
                  </label>
                ))}
              </div>
              <Button
                className="mt-2"
                disabled={busy || !targetProfileId || !sites.length}
                data-testid="browser-import-transfer"
                onClick={() =>
                  void run(async () => {
                    if (!bridge) return;
                    const result = await bridge.transferImport(
                      source.id,
                      targetProfileId,
                      sites,
                      targetProfileId === "temporary" ? sessionId : undefined,
                    );
                    setSource(null);
                    setSites([]);
                    setStatus(
                      `Imported ${result.imported} cookies; skipped ${result.skipped}. Check the selected sites in ORC; import does not guarantee a login.`,
                    );
                  }, true)
                }
              >
                Import selected sites
              </Button>
            </div>
          )}
          {importing && (
            <Button variant="ghost" onClick={() => void bridge?.cancelImport()}>
              Cancel import
            </Button>
          )}
          {busy && (
            <p role="status" className="mt-2 text-xs">
              Working…
            </p>
          )}
          {status && (
            <p role="status" className="mt-2 text-xs">
              {status}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-2 text-xs text-error">
              {error}
            </p>
          )}
        </>
      )}
    </div>
  );
}
