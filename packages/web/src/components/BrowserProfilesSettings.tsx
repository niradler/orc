import type { PreviewProfile, PreviewProfileChoice } from "@orcai/core/desktop-preview";
import { useEffect, useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { desktopBridge } from "@/lib/desktop-bridge";
import { BrowserImportPanel } from "./BrowserImportPanel";

export function BrowserProfilesSettings() {
  const bridge = desktopBridge()?.preview;
  const [profiles, setProfiles] = useState<PreviewProfile[]>([]);
  const [name, setName] = useState("");
  const [rename, setRename] = useState("");
  const [selected, setSelected] = useState<PreviewProfileChoice>("default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    void bridge
      ?.profiles()
      .then(setProfiles)
      .catch(() => setError("Browser profiles could not be loaded"));
  }, [bridge]);
  const targetLabel =
    selected === "default"
      ? "the ORC browser"
      : (profiles.find((profile) => profile.id === selected)?.name ?? "saved browser profile");
  async function run(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Browser profile operation failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="border-b border-border py-4" data-testid="browser-profiles-settings">
      <div className="flex items-center gap-1">
        <h3 className="text-sm font-medium">Browser profiles</h3>
        <HelpPopover label="Browser profiles" testId="browser-profiles-help">
          Every chat uses the ORC profile unless you pick another, so one login serves all chats and
          survives restarts. A saved profile keeps logins apart; temporary lasts one chat.
        </HelpPopover>
      </div>
      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            if (!bridge) return;
            const profile = await bridge.createProfile(name.trim());
            setProfiles(await bridge.profiles());
            setSelected(profile.id);
            setName("");
            setStatus("Profile created. Select it from the browser panel in a chat.");
          });
        }}
      >
        <input
          aria-label="New browser profile name"
          data-testid="browser-profile-name"
          className="form-control form-control-single min-w-0 flex-1"
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Work account"
        />
        <Button type="submit" disabled={busy || !name.trim()} data-testid="browser-profile-create">
          Create profile
        </Button>
      </form>
      <select
        aria-label="Browser profile"
        data-testid="browser-profile-select"
        className="form-control form-control-single mt-3"
        value={selected}
        onChange={(event) => setSelected(event.target.value)}
      >
        <option value="default">ORC browser · default for every chat</option>
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name}
          </option>
        ))}
      </select>
      <div className="mt-2 flex flex-wrap gap-2">
        {selected !== "default" && (
          <input
            aria-label="Rename browser profile"
            data-testid="browser-profile-rename-name"
            className="form-control form-control-single min-w-0 flex-1"
            maxLength={80}
            value={rename}
            onChange={(event) => setRename(event.target.value)}
            placeholder="New profile name"
          />
        )}
        {selected !== "default" && (
          <Button
            disabled={busy || !rename.trim()}
            data-testid="browser-profile-rename"
            onClick={() =>
              void run(async () => {
                if (!bridge) return;
                await bridge.renameProfile(selected, rename.trim());
                setProfiles(await bridge.profiles());
                setRename("");
                setStatus("Profile renamed.");
              })
            }
          >
            Rename
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={busy}
          data-testid="browser-profile-remove"
          onClick={() =>
            void run(async () => {
              if (!bridge) return;
              if (await bridge.removeProfile(selected)) {
                setProfiles(await bridge.profiles());
                setStatus(
                  selected === "default"
                    ? "ORC browser logins and site data cleared."
                    : "Profile removed and site data cleared.",
                );
                setSelected("default");
              }
            })
          }
        >
          {selected === "default" ? "Clear browser data" : "Remove profile"}
        </Button>
      </div>
      <details open className="mt-4" data-testid="browser-import-settings">
        <summary className="cursor-pointer text-sm">Import from another browser</summary>
        <div className="mt-2">
          <BrowserImportPanel targetProfileId={selected} targetLabel={targetLabel} />
        </div>
      </details>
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
    </div>
  );
}
