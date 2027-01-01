import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configuredApiSecret, globalConfigPath } from "@orcai/core/config";
import { daemonHome } from "@orcai/core/daemon-runtime";
import { userHome } from "@orcai/core/home";
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  net,
  screen,
  session,
  shell,
  Tray,
  type WebContents,
} from "electron";
import {
  appMenuTemplate,
  DOCUMENTATION_URL,
  ISSUES_URL,
  nextZoomLevel,
  type ZoomDirection,
} from "./app-menu.js";
import { loadDesktopConfig, saveDesktopConnection } from "./connection.js";
import {
  activeServer,
  applyServerDraft,
  appMicrophoneAllowed,
  type ConnectionMode,
  type ConnectionSettings,
  draftHeaders,
  draftToken,
  headerRecord,
  localConnection,
  mergeHeaders,
  normalizeServerUrl,
  parseServerDraft,
  publicConnection,
  readConnectionSettings,
  removeServer,
  requestOrigin,
  type ServerDraft,
  selectServer,
  webOrigin,
  writeConnectionSettings,
} from "./connection-settings.js";
import { attachContextMenu } from "./context-menu-window.js";
import { type Daemon, ensureDaemon } from "./daemon.js";
import { reportMacInstall } from "./mac-install.js";
import {
  NOTIFY_CHANNEL,
  OPEN_CHANNEL,
  parseNotifyRequest,
  shouldNotifyNatively,
} from "./notify.js";
import { ensureOnPath, ensureOnWindowsUserPath, installCli, setLinuxAutostart } from "./setup.js";
import { withAppVersion } from "./update-policy.js";
import { startDesktopUpdates } from "./updater.js";
import {
  attachDesktopPreview,
  hasUnsavedPreview,
  openDesktopViewer,
  setDesktopPreviewOrigin,
} from "./viewer.js";

const orcDir = daemonHome();
const HIDDEN_FLAG = "--hidden";
const QUIT_FLAG = "--quit";
const CONNECTION_CHANNEL = "orc:connection";
const CONNECTION_SECTION = "/settings?settingsSection=servers";

type WindowTarget = { url: string; origin: string };

let localAuthorization: Record<string, string> = {};

function localOrigin(): string | null {
  return daemon ? webOrigin(daemon.url) : null;
}

function remoteOrigin(): string | null {
  const server = activeServer(connection);
  return server ? webOrigin(server.url) : null;
}

function remoteHeaders(settings: ConnectionSettings): Record<string, string> {
  const server = activeServer(settings);
  const headers = headerRecord(server?.headers);
  if (server?.token) headers.authorization = `Bearer ${server.token}`;
  return headers;
}

/**
 * Credentials belong to the document that initiated the request, not merely to the
 * destination URL. A page can therefore never make the shell attach another server's
 * token to its own requests, even while a navigation is pending or cancelled.
 */
function installRequestHeaders(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (details, callback) => {
      const skip = () => callback({ requestHeaders: details.requestHeaders });
      if (!win || win.isDestroyed() || details.webContentsId !== win.webContents.id) return skip();
      const target = requestOrigin(details.initiatorOrigin, details.url);
      if (!target) return skip();
      const headers =
        target === localOrigin()
          ? localAuthorization
          : target === remoteOrigin()
            ? remoteHeaders(connection)
            : null;
      if (!headers || !Object.keys(headers).length) return skip();
      callback({ requestHeaders: mergeHeaders(details.requestHeaders, headers) });
    },
  );
}

function currentMode(): ConnectionMode {
  const url =
    win && !win.isDestroyed() ? win.webContents.getURL() || windowTarget?.url : windowTarget?.url;
  return url && localOrigin() && webOrigin(url) === localOrigin() ? "local" : "remote";
}

function orcBin(): string {
  if (process.env.ORC_BIN) return process.env.ORC_BIN;
  const exe = process.platform === "win32" ? "orc.exe" : "orc";
  if (app.isPackaged) return join(process.resourcesPath, exe);
  const host =
    process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux";
  const ext = process.platform === "win32" ? ".exe" : "";
  return resolve(import.meta.dirname, "../../cli/dist", `orc-${host}-${process.arch}${ext}`);
}

function isWeb(url: string): boolean {
  return /^https?:/.test(url);
}

const iconPath = resolve(import.meta.dirname, "../build/icon.png");
const statePath = () => join(app.getPath("userData"), "window-state.json");

type WindowState = {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
};

function loadWindowState(): WindowState {
  const fallback: WindowState = { width: 1440, height: 900, maximized: false };
  try {
    const saved = JSON.parse(readFileSync(statePath(), "utf-8")) as WindowState;
    if (typeof saved.width !== "number" || typeof saved.height !== "number") return fallback;
    const { x, y, width, height } = saved;
    const onScreen =
      typeof x === "number" &&
      typeof y === "number" &&
      screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return x < b.x + b.width && x + width > b.x && y < b.y + b.height && y + height > b.y;
      });
    return onScreen ? saved : { ...fallback, width, height, maximized: saved.maximized };
  } catch {
    return fallback;
  }
}

function saveWindowState(w: BrowserWindow): void {
  const state: WindowState = {
    ...w.getNormalBounds(),
    maximized: w.isMaximized(),
  };
  try {
    writeFileSync(statePath(), JSON.stringify(state));
  } catch {}
}

let daemon: Daemon | null = null;
let win: BrowserWindow | null = null;
let openRequested = false;
let quitting = false;
let recovering = false;
let tray: Tray | null = null;
let trayMenu: Menu | null = null;
let daemonStopped = false;
let connection: ConnectionSettings = localConnection();
let windowTarget: WindowTarget | null = null;

const connectionPath = () => join(app.getPath("userData"), "connection.json");

function targetFor(settings: ConnectionSettings): WindowTarget {
  if (!daemon) throw new Error("The local ORC server is not available.");
  const url = activeServer(settings)?.url ?? daemon.url;
  return { url, origin: new URL(url).origin };
}

function applyTarget(settings: ConnectionSettings): WindowTarget {
  const target = targetFor(settings);
  windowTarget = target;
  return target;
}

/** The integrated browser and file picker exist only in the local dashboard. */
function localWindowActive(): boolean {
  const url =
    win && !win.isDestroyed() ? win.webContents.getURL() || windowTarget?.url : windowTarget?.url;
  return Boolean(url && localOrigin() && webOrigin(url) === localOrigin());
}

function updateLocalActions(): void {
  const enabled = localWindowActive();
  const login = autostartEnabled();
  for (const menu of [Menu.getApplicationMenu(), trayMenu]) {
    const browser = menu?.getMenuItemById("browser-and-files");
    if (browser) browser.enabled = enabled;
    const startAtLogin = menu?.getMenuItemById("start-at-login");
    if (startAtLogin) startAtLogin.checked = login;
  }
  if (trayMenu) tray?.setContextMenu(trayMenu);
}

/**
 * Reload, developer tools and zoom belong to the window's own page; the native
 * menu roles would act on whichever embedded browser tab had focus.
 */
function reloadMainWindow(force: boolean): void {
  if (!win || win.isDestroyed()) return;
  if (force) win.webContents.reloadIgnoringCache();
  else win.webContents.reload();
}

function toggleMainWindowDevTools(): void {
  if (win && !win.isDestroyed()) win.webContents.toggleDevTools();
}

function zoomMainWindow(direction: ZoomDirection): void {
  if (!win || win.isDestroyed()) return;
  win.webContents.setZoomLevel(nextZoomLevel(win.webContents.getZoomLevel(), direction));
}

function installApplicationMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      appMenuTemplate(
        { platform: process.platform },
        {
          showConnectionSettings: () => void showConnectionSettings(),
          openViewer: () => {
            showWindow();
            openDesktopViewer();
          },
          autostart: autostartEnabled,
          setAutostart: (enabled) => {
            setAutostart(enabled);
            updateLocalActions();
          },
          reload: reloadMainWindow,
          toggleDevTools: toggleMainWindowDevTools,
          zoom: zoomMainWindow,
          openDocumentation: () => void shell.openExternal(DOCUMENTATION_URL),
          reportIssue: () => void shell.openExternal(ISSUES_URL),
          showAbout: () => app.showAboutPanel(),
        },
      ),
    ),
  );
}

function openWindow(url: string): void {
  const origin = new URL(url).origin;
  const state = loadWindowState();
  win = new BrowserWindow({
    ...state,
    minWidth: 900,
    minHeight: 600,
    title: "orc",
    backgroundColor: "#000000",
    show: false,
    ...(app.isPackaged ? {} : { icon: iconPath }),
    webPreferences: {
      preload: resolve(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      // A hidden window throttles its renderer, which delays the first paint this
      // window waits for; throttling returns once the dashboard is showing.
      backgroundThrottling: false,
      // A remote page gets only the connection bridge; preview, updates and native
      // notifications stay exclusive to the local dashboard.
      additionalArguments:
        origin === localOrigin() ? ["--orc-desktop-local", `--orc-desktop-origin=${origin}`] : [],
    },
  });
  const created = win;
  if (state.maximized) win.maximize();
  // Menu zoom owns the window scale; pinch zoom would fight it.
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  attachContextMenu(win.webContents);
  attachDesktopPreview(win, origin, localOrigin);
  win.webContents.on("did-navigate", (_event, url) => {
    const next = webOrigin(url);
    if (next) setDesktopPreviewOrigin(next);
    updateLocalActions();
  });
  win.webContents.on("will-prevent-unload", (event) => {
    if (!win) return;
    const response = dialog.showMessageBoxSync(win, {
      type: "question",
      buttons: ["Keep editing", "Discard changes"],
      defaultId: 0,
      cancelId: 0,
      message: "Discard unsaved changes?",
      detail: "Your preview drafts will be lost if you reload or quit ORC.",
      noLink: true,
    });
    if (response === 1) event.preventDefault();
    else quitting = false;
  });
  win.on("page-title-updated", (_event, title) => showNeedsYou(title));
  win.on("focus", closeNotifications);
  win.webContents.setUserAgent(withAppVersion(win.webContents.getUserAgent(), displayVersion));
  win.once("ready-to-show", () => {
    win?.show();
    win?.webContents.setBackgroundThrottling(true);
  });
  win.on("session-end", () => {
    quitting = true;
  });
  win.on("close", (event) => {
    if (!win) return;
    saveWindowState(win);
    if (!quitting && tray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (win === created) win = null;
  });
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isWeb(target)) openDesktopViewer(target);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin === (windowTarget?.origin ?? origin)) return;
    event.preventDefault();
    if (isWeb(target)) openDesktopViewer(target);
  });
  win.webContents.on("will-redirect", (event, target, _isInPlace, isMainFrame) => {
    if (!isMainFrame || !windowTarget) return;
    if (webOrigin(target) === windowTarget.origin) return;
    event.preventDefault();
    void recover(`orc redirected to an unexpected address (${webOrigin(target) ?? target}).`);
  });
  win.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) void recover(`orc is not reachable (${description}).`);
  });
  void win.loadURL(url);
}

async function bringUp(): Promise<Daemon> {
  const config = loadDesktopConfig();
  const configured = configuredApiSecret(config.api.secret);
  const generated = configured ? undefined : randomBytes(24).toString("hex");
  const up = await ensureDaemon({
    port: config.api.port,
    dbPath: config.db.path,
    configPath: globalConfigPath(),
    version: app.getVersion(),
    bin: orcBin(),
    logFile: join(orcDir, "desktop-daemon.log"),
    secret: configured ?? generated ?? "",
  });
  try {
    saveDesktopConnection(config, up, generated);
  } catch (error) {
    await up.stop();
    throw error;
  }
  const secret = configured ?? (up.owned ? generated : undefined);
  localAuthorization = secret ? { authorization: `Bearer ${secret}` } : {};
  up.onExit(() => {
    if (!quitting) void recover("The orc daemon stopped unexpectedly.");
  });
  daemon = up;
  return up;
}

function loadTarget(target: WindowTarget, open: boolean): void {
  if (win && !win.isDestroyed()) {
    // Recreate the window when the server class changes so a remote document never
    // inherits the local-only preload bridge and the local dashboard keeps it.
    const current = webOrigin(win.webContents.getURL());
    const currentLocal = current !== null && current === localOrigin();
    const nextLocal = target.origin === localOrigin();
    if (currentLocal !== nextLocal) {
      const previous = win;
      saveWindowState(previous);
      win = null;
      previous.destroy();
      openWindow(target.url);
      return;
    }
    void win.loadURL(target.url);
    return;
  }
  if (open) openWindow(target.url);
}

async function recover(reason: string, open = true): Promise<void> {
  if (recovering) return;
  recovering = true;
  let message = reason;
  for (;;) {
    console.error(`[orc-desktop] ${message}`);
    const remote = windowTarget
      ? windowTarget.origin !== localOrigin()
      : Boolean(activeServer(connection));
    const buttons = remote ? ["Retry", "Use local server", "Quit"] : ["Retry", "Quit"];
    const { response } = await dialog.showMessageBox({
      type: "error",
      message,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    });
    if (response === buttons.length - 1) {
      quitting = true;
      recovering = false;
      app.quit();
      return;
    }
    try {
      const up = await bringUp();
      // A remote outage is recovered for this window only; the saved target stays remote.
      const localTarget = { url: up.url, origin: new URL(up.url).origin };
      const target = remote && response !== 1 ? applyTarget(connection) : localTarget;
      if (!remote || response === 1) windowTarget = target;
      recovering = false;
      loadTarget(target, open);
      return;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
  }
}

function showWindow(): void {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else if (windowTarget) {
    openWindow(windowTarget.url);
  } else if (daemon) {
    openWindow(daemon.url);
  }
}

async function leaveCurrentPreview(): Promise<boolean> {
  if (!hasUnsavedPreview()) return true;
  const options = {
    type: "question" as const,
    buttons: ["Keep editing", "Discard and switch"],
    defaultId: 0,
    cancelId: 0,
    message: "Discard unsaved preview changes?",
    detail: "Switching servers closes drafts and unsaved edits in this window.",
  };
  const { response } = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options);
  return response === 1;
}

/** Opens the local dashboard on Connection, where the desktop target is edited. */
async function showConnectionSettings(): Promise<void> {
  if (!daemon) {
    await recover("The local ORC server is not available.");
    return;
  }
  if (!(await leaveCurrentPreview())) return;
  const target = { url: daemon.url, origin: new URL(daemon.url).origin };
  windowTarget = target;
  const url = `${daemon.url}${CONNECTION_SECTION}`;
  loadTarget({ url, origin: target.origin }, true);
  if (win) {
    win.show();
    win.focus();
  }
}

function localSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || !daemon || !win || win.isDestroyed()) return false;
  if (event.sender.id !== win.webContents.id) return false;
  if (frame !== event.sender.mainFrame) return false;
  const origin = webOrigin(frame.url);
  return origin !== null && origin === localOrigin();
}

async function probeConnection(
  draft: ServerDraft,
  current: ConnectionSettings,
): Promise<{ status: "ready" | "sign_in_required"; version: string }> {
  const url = normalizeServerUrl(draft.url ?? "");
  const saved = draft.id ? current.servers.find((server) => server.id === draft.id) : undefined;
  const headers = headerRecord(draftHeaders(draft, saved, url));
  const token = draftToken(draft, saved, url);
  if (token) headers.authorization = `Bearer ${token}`;
  const options = {
    headers,
    redirect: "error" as const,
    signal: AbortSignal.timeout(8000),
  };
  let healthResponse: Response;
  try {
    healthResponse = await net.fetch(`${url}/api/health`, options);
  } catch (error) {
    throw new Error(
      error instanceof Error && error.name === "TimeoutError"
        ? "The remote server did not answer in time."
        : `Could not reach ${url}. Check the address and network.`,
    );
  }
  if (!healthResponse.ok) throw new Error(`The server answered HTTP ${healthResponse.status}.`);
  const health = (await healthResponse.json().catch(() => null)) as {
    status?: unknown;
    version?: unknown;
  } | null;
  if (health?.status !== "ok" || typeof health.version !== "string")
    throw new Error("That address is not an ORC server.");
  const access = await net.fetch(`${url}/api/settings`, options).catch(() => null);
  if (access?.status === 401) return { status: "sign_in_required", version: health.version };
  if (!access?.ok)
    throw new Error(
      access ? `ORC answered HTTP ${access.status} while checking access.` : "Access check failed.",
    );
  return { status: "ready", version: health.version };
}

/** Session states of a saved server. Its credentials stay in this process. */
async function serverSessions(id: string) {
  const server = connection.servers.find((item) => item.id === id);
  if (!server) throw new Error("That server is no longer saved.");
  const headers = headerRecord(server.headers);
  if (server.token) headers.authorization = `Bearer ${server.token}`;
  const response = await net.fetch(
    `${server.url}/api/sessions/live?active=true&include_hidden=true&limit=5000`,
    { headers, credentials: "include", redirect: "error", signal: AbortSignal.timeout(8000) },
  );
  if (response.status === 401) return { sessions: null };
  if (!response.ok) throw new Error(`The server answered HTTP ${response.status}.`);
  const { sessions } = (await response.json()) as { sessions: Record<string, unknown>[] };
  return {
    sessions: sessions.map(({ status, waiting_for_human, working_children, waiting_children }) => ({
      status,
      waiting_for_human,
      working_children,
      waiting_children,
    })),
  };
}

function showConnectionMenu(): void {
  if (!win) return;
  const shown = currentMode() === "remote" ? connection.active : null;
  const item = (id: string | null, label: string) => ({
    label,
    type: "radio" as const,
    checked: id === shown,
    click: () => {
      if (id === shown) return;
      commit(selectServer(connection, id), true).catch((error) =>
        console.warn(`[orc-desktop] ${error instanceof Error ? error.message : String(error)}`),
      );
    },
  });
  Menu.buildFromTemplate([
    item(null, "This computer"),
    ...connection.servers.map((server) => item(server.id, server.label)),
    { type: "separator" },
    { label: "Connect an ORC…", click: () => void showConnectionSettings() },
  ]).popup({ window: win });
}

/** Saves the target list; a switch reloads the window onto the newly active server. */
async function commit(next: ConnectionSettings, open: boolean) {
  if (open && !(await leaveCurrentPreview())) throw new Error("Connection change cancelled.");
  writeConnectionSettings(connectionPath(), next);
  connection = next;
  if (open) loadTarget(applyTarget(connection), true);
  return publicConnection(connection, true, currentMode());
}

function registerConnectionIpc(): void {
  ipcMain.handle(CONNECTION_CHANNEL, async (event, payload: unknown) => {
    const request = payload as { action?: unknown } | null;
    if (!request || typeof request !== "object") throw new Error("Invalid connection request.");
    if (request.action === "state")
      return publicConnection(connection, localSender(event), currentMode());
    if (request.action === "open-local-settings") {
      await showConnectionSettings();
      return null;
    }
    if (request.action === "menu") {
      if (event.sender.id === win?.webContents.id) showConnectionMenu();
      return null;
    }
    if (!localSender(event)) throw new Error("Change the server from the local ORC dashboard.");
    if (request.action === "test") return probeConnection(parseServerDraft(payload), connection);
    const { id } = request as { id?: unknown };
    if (request.action === "live") {
      if (typeof id !== "string") throw new Error("Choose a saved server.");
      return serverSessions(id);
    }
    if (request.action === "save") {
      const { settings, server } = applyServerDraft(parseServerDraft(payload), connection);
      return commit(settings, settings.active === server.id && connection.active !== server.id);
    }
    if (request.action === "use") {
      if (id !== null && typeof id !== "string") throw new Error("Choose a saved server.");
      return commit(selectServer(connection, id), true);
    }
    if (request.action === "delete") {
      if (typeof id !== "string") throw new Error("Choose a saved server.");
      return commit(removeServer(connection, id), false);
    }
    throw new Error("Unknown connection request.");
  });
}

const linuxAutostartFile = join(userHome(), ".config", "autostart", "orc.desktop");

function autostartEnabled(): boolean {
  if (process.platform === "linux") return existsSync(linuxAutostartFile);
  return app.getLoginItemSettings({ args: [HIDDEN_FLAG] }).openAtLogin;
}

function setAutostart(enabled: boolean): void {
  if (process.platform === "linux") {
    setLinuxAutostart({
      enabled,
      exec: process.env.APPIMAGE ?? process.execPath,
    });
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, args: [HIDDEN_FLAG] });
}

function showNeedsYou(title: string): void {
  const count = Number(/^\((\d+)\) /.exec(title)?.[1] ?? 0);
  app.setBadgeCount(count);
  tray?.setToolTip(count ? `orc · ${count} unread notification${count === 1 ? "" : "s"}` : "orc");
}

const notifications = new Map<Notification, string | undefined>();

function closeNotifications(): void {
  for (const notification of notifications.keys()) notification.close();
  notifications.clear();
}

function listenForNotifications(): void {
  ipcMain.on(NOTIFY_CHANNEL, (event, payload: unknown) => {
    if (!localSender(event) || !win) return;
    const request = parseNotifyRequest(payload);
    if (!request || !Notification.isSupported() || !shouldNotifyNatively(win)) return;
    const notification = new Notification({
      title: request.title,
      body: request.body,
      silent: true, // The renderer owns the single user-configured chime.
      ...(app.isPackaged ? {} : { icon: iconPath }),
    });
    if (request.group)
      for (const [previous, group] of notifications) if (request.group === group) previous.close();
    notifications.set(notification, request.group);
    notification.on("close", () => notifications.delete(notification));
    notification.on("click", () => {
      notifications.delete(notification);
      showWindow();
      win?.webContents.send(OPEN_CHANNEL, { path: request.path, id: request.id ?? null });
    });
    notification.show();
  });
}

function createTray(): void {
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 }));
  tray.setToolTip("orc");
  trayMenu = Menu.buildFromTemplate([
    { label: "Open orc", click: showWindow },
    { label: "Servers…", click: () => void showConnectionSettings() },
    {
      id: "browser-and-files",
      label: "Browser and files",
      click: () => {
        showWindow();
        openDesktopViewer();
      },
    },
    {
      id: "start-at-login",
      label: "Start at login",
      type: "checkbox",
      checked: autostartEnabled(),
      click: (item) => {
        setAutostart(item.checked);
        updateLocalActions();
      },
    },
    { type: "separator" },
    { label: "Quit orc", click: () => app.quit() },
  ]);
  tray.setContextMenu(trayMenu);
  updateLocalActions();
  tray.on("click", showWindow);
}

function firstRunSetup(): void {
  if (!app.isPackaged) return;
  try {
    const systemSetup = !process.env.ORC_DESKTOP_SKIP_SYSTEM_SETUP;
    const marker = join(app.getPath("userData"), "setup.json");
    if (!existsSync(marker) && systemSetup) {
      setAutostart(true);
      writeFileSync(marker, JSON.stringify({ autostart: true }));
    }
    const { binDir } = installCli({ bin: orcBin(), version: displayVersion });
    if (process.platform === "win32") {
      if (systemSetup)
        void ensureOnWindowsUserPath(binDir).catch((error) => {
          console.error("[orc-desktop] PATH setup failed", error);
        });
    } else {
      ensureOnPath({});
    }
  } catch (err) {
    console.error(
      `[orc-desktop] setup failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function hardenSession(): void {
  const allowed = new Set(["clipboard-sanitized-write", "clipboard-read"]);
  const appMicrophone = (contents: WebContents | null, url: string, mediaTypes: string[]) =>
    !!contents &&
    contents === win?.webContents &&
    appMicrophoneAllowed(url, windowTarget?.origin, mediaTypes);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(
      allowed.has(permission) ||
        (permission === "media" &&
          appMicrophone(
            contents,
            details.requestingUrl,
            "mediaTypes" in details ? (details.mediaTypes ?? []) : [],
          )),
    ),
  );
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, origin, details) =>
      allowed.has(permission) ||
      (permission === "media" &&
        appMicrophone(contents, origin, details.mediaType ? [details.mediaType] : [])),
  );
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
}

async function start(): Promise<void> {
  const updateApp =
    process.platform === "darwin" && app.isPackaged ? resolve(process.execPath, "../../..") : null;
  const updateVersion = app.getVersion();
  const failUpdate = (error: unknown): boolean => {
    if (!updateApp || !reportMacInstall(updateApp, updateVersion, "failed")) return false;
    console.error("[orc-desktop] Updated app could not start:", error);
    app.quit();
    return true;
  };
  connection = readConnectionSettings(connectionPath());
  hardenSession();
  installRequestHeaders();
  registerConnectionIpc();
  installApplicationMenu();
  listenForNotifications();
  try {
    await bringUp();
  } catch (err) {
    if (failUpdate(err)) return;
    await recover(err instanceof Error ? err.message : String(err), false);
  }
  if (quitting || !daemon) return;
  try {
    firstRunSetup();
    createTray();
    applyTarget(connection);
    updateLocalActions();
    const startHidden =
      process.argv.includes(HIDDEN_FLAG) ||
      (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
    if (!startHidden || openRequested) showWindow();
    if (updateApp) reportMacInstall(updateApp, updateVersion, "ready");
  } catch (err) {
    if (failUpdate(err)) return;
    dialog.showErrorBox("orc failed to start", err instanceof Error ? err.message : String(err));
    app.quit();
  }
}

app.setName("orc");
app.enableSandbox();
if (process.platform === "win32") app.setAppUserModelId("dev.orc.desktop");
const displayVersion = [app.getVersion(), process.env.ORC_BUILD_TAG].filter(Boolean).join("-");
app.setAboutPanelOptions({ applicationName: "orc", applicationVersion: displayVersion });

if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT_FLAG)) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (argv.includes(QUIT_FLAG)) app.quit();
    else if (!argv.includes(HIDDEN_FLAG)) {
      openRequested = true;
      showWindow();
    }
  });
  app.on("activate", showWindow);
  app.on("window-all-closed", () => {
    if (!tray && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => {
    quitting = true;
  });
  // Stop the daemon only after all windows accepted closing their drafts.
  app.on("will-quit", (event) => {
    if (daemon?.owned && !daemonStopped) {
      event.preventDefault();
      daemonStopped = true;
      void Promise.resolve(daemon.stop()).finally(() => app.quit());
    }
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      quitting = true;
      void Promise.resolve(daemon?.stop()).finally(() => app.exit(0));
    });
  }
  void app.whenReady().then(() => {
    if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(iconPath);
    startDesktopUpdates({
      getWindow: () => win,
      isLocalUrl: (url) => {
        const origin = url ? webOrigin(url) : null;
        return origin !== null && origin === localOrigin();
      },
      showWindow,
      settingsPath: join(app.getPath("userData"), "update-settings.json"),
      stopOwnedDaemon: async () => {
        if (hasUnsavedPreview())
          throw new Error("Save or close modified preview files before restarting to update.");
        quitting = true;
        if (daemon?.owned && !daemonStopped) {
          await daemon.stop();
          daemonStopped = true;
        }
      },
      restoreOwnedDaemon: async () => {
        quitting = false;
        if (!daemonStopped) return;
        daemonStopped = false;
        await bringUp();
      },
    });
    return start();
  });
}
