import type { PreviewBrowserState } from "@orcai/core/desktop-preview";
import type { Page } from "@playwright/test";
import { API_SECRET } from "./_helpers";
import { HOME } from "./_session-home-demo";

export const PREVIEW_FOLDER = "/home/demo/acme-shop";

/** Minimal Electron preview bridge plus the demo session's preview routes. */
export async function mockPreviewBridge(page: Page, initialBrowser?: PreviewBrowserState) {
  await page.addInitScript(
    ({ secret, initialBrowser }) => {
      const commands: unknown[][] = [];
      Object.defineProperty(window, "__previewCommands", { value: commands });
      localStorage.setItem(`orc_api_secret:${new URL("/api", location.href).href}`, secret);
      const subscribe = () => () => {};
      Object.defineProperty(window, "orcDesktop", {
        value: {
          notify: () => {},
          onOpen: () => () => {},
          preview: {
            profiles: async () => [],
            selectProfile: async () => null,
            onProfiles: subscribe,
            restore: async () => initialBrowser ?? null,
            chatPermission: async () => false,
            onBrowser: subscribe,
            onOpen: (callback: (request: unknown) => void) => {
              const win = window as Window & { __previewOpen?: (request: unknown) => void };
              win.__previewOpen = callback;
              return () => {
                win.__previewOpen = undefined;
              };
            },
            allow: async () => {},
            dirty: async () => {},
            bounds: async (_session: string | null, bounds: unknown) => {
              const win = window as Window & { __previewBounds?: unknown[] };
              if (!win.__previewBounds) win.__previewBounds = [];
              win.__previewBounds.push(bounds);
              const surface = document.querySelector<HTMLElement>("[data-preview-native-surface]");
              if (surface) surface.style.visibility = bounds ? "visible" : "hidden";
            },
            preferences: async () => ({ agentBrowserControl: true, openLinksIn: "preview" }),
            onPreferences: subscribe,
            setPreferences: async (value: unknown) => value,
            pick: async () => {
              commands.push(["pick"]);
              return null;
            },
            read: async () => null,
            release: async () => {},
            save: async () => {},
            open: async (...args: unknown[]) => {
              commands.push(["open", ...args]);
              return initialBrowser ?? null;
            },
            tab: async (...args: unknown[]) => {
              commands.push(["tab", ...args]);
              return initialBrowser ?? null;
            },
            navigate: async (...args: unknown[]) => {
              commands.push(["navigate", ...args]);
            },
            display: async (...args: unknown[]) => {
              commands.push(["display", ...args]);
              return {};
            },
            control: async () => ({}),
            upload: async () => ({}),
            importStores: async () => [
              {
                id: "11111111-1111-4111-8111-111111111111",
                name: "Chrome · Default",
                blockedReason:
                  "Chrome on Windows uses app-bound cookie encryption, so ORC cannot copy this profile's cookies from its files. Use the live-browser connection below for logins. Bookmarks, history and saved passwords can still be imported directly.",
                capabilities: { cookies: true, bookmarks: true, history: true, passwords: true },
              },
            ],
            discoverStore: async () => ({
              id: "22222222-2222-4222-8222-222222222222",
              name: "Chrome · Default",
              sites: ["https://docs.example.com"],
            }),
            discoverImport: async () => ({
              id: "22222222-2222-4222-8222-222222222222",
              name: "Chrome",
              sites: ["https://docs.example.com"],
            }),
            transferImport: async () => ({ imported: 1, skipped: 0 }),
            importBrowserData: async (...args: unknown[]) => {
              commands.push(["importBrowserData", ...args]);
              return { bookmarks: 1, history: 1, passwords: 1, skipped: 0 };
            },
            browserData: async () => ({
              bookmarks: [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  title: "Docs",
                  url: "https://docs.example.com/",
                  folder: "Bookmarks bar",
                },
              ],
              history: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  title: "Docs",
                  url: "https://docs.example.com/",
                  visitedAt: 1700000000000,
                },
              ],
              logins: [
                {
                  id: "55555555-5555-4555-8555-555555555555",
                  origin: "https://docs.example.com",
                  username: "alice",
                },
              ],
            }),
            clearBrowserData: async () => {},
            fillLogin: async (...args: unknown[]) => {
              commands.push(["fillLogin", ...args]);
            },
            cancelImport: async () => {},
            pageDialog: async () => {},
            externalUrl: async (...args: unknown[]) => {
              commands.push(["externalUrl", ...args]);
            },
            externalFile: async (path: string, host: string | null) => {
              const win = window as Window & {
                __externalFile?: { path: string; host: string | null };
              };
              win.__externalFile = { path, host };
            },
          },
        },
      });
    },
    { secret: API_SECRET, initialBrowser },
  );
  await page.route("**/api/desktop-preview/session?**", (r) =>
    r.fulfill({ json: { id: HOME.chatA, cwd: PREVIEW_FOLDER, host: null, projectId: null } }),
  );
  await page.route("**/api/desktop-preview/clients", (r) =>
    r.fulfill({ json: { client_id: "e2e-preview", lease: "e2e-lease" } }),
  );
  await page.route("**/api/desktop-preview/clients/*/requests", (r) =>
    r.fulfill({ json: { requests: [] } }),
  );
  await page.route("**/api/desktop-preview/clients/*/close", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/desktop-preview/file?**", (r) =>
    r.fulfill({
      json: {
        kind: "text",
        path: "src/cart/total.ts",
        root: PREVIEW_FOLDER,
        host: null,
        content: [
          "export function total(items: Item[]) {",
          "  return Math.round(items.reduce((sum, item) => sum + item.price, 0) * 100) / 100;",
          "}",
        ].join("\n"),
        editable: true,
      },
    }),
  );
  await page.route(`**/api/terminals/${HOME.terminal}/files*`, (r) => {
    const path = new URL(r.request().url()).searchParams.get("path") ?? "";
    return r.fulfill({
      json: {
        root: PREVIEW_FOLDER,
        path,
        entries: path
          ? null
          : [
              { name: "src", path: "src", directory: true },
              { name: "README.md", path: "README.md", directory: false },
            ],
        content: path
          ? [
              "export function total(items: Item[]) {",
              "  return Math.round(items.reduce((sum, item) => sum + item.price, 0) * 100) / 100;",
              "}",
            ].join("\n")
          : null,
        binary: false,
        truncated: false,
      },
    });
  });
  await page.route(`**/api/terminals/${HOME.terminal}/git/worktrees`, (r) =>
    r.fulfill({
      json: {
        root: PREVIEW_FOLDER,
        worktrees: [
          {
            path: PREVIEW_FOLDER,
            branch: "fix/cart-rounding",
            head: null,
            main: true,
            dirty: true,
            detached: false,
            locked: false,
            prunable: false,
          },
        ],
      },
    }),
  );
}
