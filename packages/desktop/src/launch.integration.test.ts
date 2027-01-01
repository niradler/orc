import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DAEMON_READY_TIMEOUT_MS } from "./daemon.js";

type Snapshot = {
  pid: number;
  launchId: string;
  ready: boolean;
  secondInstances: number;
  action: string;
  windows: { visible: boolean; minimized: boolean; focused: boolean }[];
  loginChecked: boolean;
};

function missingElectronLibraries(): boolean {
  if (process.platform !== "linux") return false;
  const electron = createRequire(import.meta.path)("electron") as string;
  return Bun.spawnSync(["ldd", electron]).stdout.toString().includes("not found");
}

// Native Electron acceptance stays local; CI runners do not provide its GTK libraries.
test.skipIf(Boolean(process.env.CI) || missingElectronLibraries())(
  "should honor foreground and background launch intent through desktop startup",
  async () => {
    const require = createRequire(import.meta.path);
    const electron = require("electron") as string;
    const updater = require.resolve("electron-updater");
    const home = mkdtempSync(join(tmpdir(), "orc-launch-"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<!doctype html><title>Launch fixture</title><p>ORC</p>", {
          headers: { "content-type": "text/html" },
        }),
    });
    const report = join(home, "snapshot.json");
    const pending = join(home, "pending");
    const release = join(home, "release");
    const control = join(home, "control.json");
    const main = resolve(import.meta.dir, "main.ts");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("ORC_") && key !== "ELECTRON_RUN_AS_NODE",
      ),
    );
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      ORC_HOME: join(home, ".orc"),
      ORC_API_PORT: String(server.port),
      ORC_DESKTOP_SKIP_SYSTEM_SETUP: "1",
    });
    const launch = (args: string[]) => {
      const launchId = crypto.randomUUID();
      const command =
        process.platform === "linux" && !process.env.DISPLAY
          ? ["xvfb-run", "-a", electron]
          : [electron];
      const flags =
        process.platform === "linux" && process.getuid?.() === 0 ? ["--no-sandbox"] : [];
      return Object.assign(
        Bun.spawn([...command, home, ...flags, ...args], {
          env: { ...env, ORC_LAUNCH_TEST_ID: launchId },
          cwd: home,
          // Bun hides GUI children by default; this test must observe native visibility.
          windowsHide: false,
          timeout: 30000,
          stdout: "pipe",
          stderr: "pipe",
        }),
        { launchId },
      );
    };
    let child: ReturnType<typeof launch> | undefined;
    try {
      mkdirSync(join(home, "dist"));
      mkdirSync(join(home, "build"));
      copyFileSync(resolve(import.meta.dir, "../build/icon.png"), join(home, "build/icon.png"));
      writeFileSync(
        join(home, "package.json"),
        JSON.stringify({ name: "orc-launch-fixture", type: "module", main: "dist/main.js" }),
      );
      const entry = join(home, "entry.ts");
      writeFileSync(
        entry,
        `
import {app,BrowserWindow,Menu,dialog} from "electron";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
app.setPath("userData", ${JSON.stringify(join(home, "userdata"))});
let secondInstances = 0, action = "";
app.on("second-instance", () => secondInstances++);
app.getLoginItemSettings = (settings) => ({openAtLogin: settings?.args?.includes("--hidden") ?? false, wasOpenedAtLogin: false});
dialog.showErrorBox = (title,message) => { console.error(title,message); app.exit(1); };
setInterval(() => {
 if (existsSync(${JSON.stringify(control)})) {
  const command = JSON.parse(readFileSync(${JSON.stringify(control)}, "utf8"));
  if (command.pid === process.pid && command.name !== action) {
   const win = BrowserWindow.getAllWindows()[0];
   if (command.name === "close") win?.close();
   if (command.name === "minimize") win?.minimize();
   action = command.name;
  }
 }
 writeFileSync(${JSON.stringify(report)}, JSON.stringify({
 pid: process.pid, launchId: process.env.ORC_LAUNCH_TEST_ID, ready: globalThis.launchReady === true, secondInstances, action,
 windows: BrowserWindow.getAllWindows().map(w => ({visible:w.isVisible(),minimized:w.isMinimized(),focused:w.isFocused()})),
 loginChecked: Menu.getApplicationMenu()?.getMenuItemById("start-at-login")?.checked ?? false
}));
}, 50).unref();
await import(${JSON.stringify(main)});
`,
      );
      const build = await Bun.build({
        entrypoints: [entry],
        outdir: join(home, "dist"),
        naming: "main.js",
        target: "node",
        format: "esm",
        external: ["electron"],
        plugins: [
          {
            name: "launch-fixture",
            setup(builder) {
              builder.onResolve({ filter: /^electron-updater$/ }, () => ({
                path: pathToFileURL(updater).href,
                external: true,
              }));
              builder.onLoad({ filter: /[/\\]desktop[/\\]src[/\\]daemon\.ts$/ }, () => ({
                loader: "ts",
                contents: `
import {existsSync,writeFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {app} from "electron";
export const DAEMON_READY_TIMEOUT_MS = ${DAEMON_READY_TIMEOUT_MS};
export async function ensureDaemon() {
 app.emit("activate", {}, false);
 writeFileSync(${JSON.stringify(pending)}, "pending");
 while (!existsSync(${JSON.stringify(release)})) await sleep(25);
 globalThis.launchReady = true;
 return {url:${JSON.stringify(`http://127.0.0.1:${server.port}`)},owned:false,stop(){},onExit(){}};
}`,
              }));
            },
          },
        ],
      });
      expect(build.success).toBe(true);
      async function until(label: string, check: () => boolean): Promise<void> {
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          if (child && child.exitCode !== null) {
            const output = await new Response(child.stdout).text();
            const errors = await new Response(child.stderr).text();
            throw new Error(
              `Desktop exited with ${child.exitCode} (${child.signalCode ?? "no signal"}) while waiting for ${label}:\n${output}\n${errors}`,
            );
          }
          if (check()) return;
          await sleep(50);
        }
        throw new Error(`Timed out: ${label} ${JSON.stringify(snapshot())}`);
      }
      function snapshot(): Snapshot {
        const empty: Snapshot = {
          pid: 0,
          launchId: "",
          ready: false,
          secondInstances: 0,
          action: "",
          windows: [],
          loginChecked: false,
        };
        try {
          const saved = JSON.parse(readFileSync(report, "utf8")) as Snapshot;
          return saved.launchId === child?.launchId ? saved : empty;
        } catch {
          return empty;
        }
      }
      async function stop(): Promise<void> {
        if (!child || child.exitCode !== null) return;
        const quit = launch(["--quit"]);
        expect(await quit.exited).toBe(0);
        const code = await child.exited;
        const errors = await new Response(child.stderr).text();
        child = undefined;
        if (code !== 0) throw new Error(`Desktop quit with ${code}: ${errors}`);
      }
      async function relaunch(args: string[]): Promise<void> {
        const count = snapshot().secondInstances;
        const launcher = launch(args);
        expect(await launcher.exited).toBe(0);
        await until("second launch received", () => snapshot().secondInstances > count);
      }
      async function act(name: string): Promise<void> {
        writeFileSync(control, JSON.stringify({ pid: snapshot().pid, name }));
        await until(name, () => snapshot().action === name);
      }
      child = launch(["--hidden"]);
      await until("daemon startup", () => existsSync(pending));
      await until("hidden launch pending", () => snapshot().launchId === child?.launchId);
      expect(snapshot().windows).toHaveLength(0);
      await relaunch([]);
      writeFileSync(release, "ready");
      await until("manual launch during startup shows the window", () =>
        snapshot().windows.some((w) => w.visible && !w.minimized),
      );
      expect(snapshot().windows).toHaveLength(1);
      if (process.platform === "win32") expect(snapshot().loginChecked).toBe(true);
      await act("close");
      await until("close hides to tray", () => snapshot().windows.every((w) => !w.visible));
      await relaunch(["--hidden"]);
      expect(snapshot().windows.every((w) => !w.visible)).toBe(true);
      await relaunch([]);
      // On Windows show precedes activation. A pending focus can undo a minimize.
      await until("reopen hidden window", () =>
        snapshot().windows.some((w) => w.visible && (process.platform !== "win32" || w.focused)),
      );
      expect(snapshot().windows).toHaveLength(1);
      await act("minimize");
      await until("minimized", () => snapshot().windows.some((w) => w.minimized));
      await relaunch(["--hidden"]);
      expect(snapshot().windows.some((w) => w.minimized)).toBe(true);
      await relaunch([]);
      await until("manual launch restores minimized window", () =>
        snapshot().windows.some((w) => w.visible && !w.minimized),
      );
      await stop();

      child = launch(["--hidden"]);
      await until("tray-only startup", () => snapshot().ready);
      expect(snapshot().windows).toHaveLength(0);
      await relaunch(["--hidden"]);
      expect(snapshot().windows).toHaveLength(0);
      await relaunch([]);
      await until("manual reopen from tray", () =>
        snapshot().windows.some((w) => w.visible && !w.minimized),
      );
      await stop();

      child = launch([]);
      await until("normal launch shows window", () =>
        snapshot().windows.some((w) => w.visible && !w.minimized),
      );
      await stop();
    } finally {
      if (child && child.exitCode === null) {
        const quit = launch(["--quit"]);
        await quit.exited;
        await child.exited;
      }
      server.stop(true);
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
  90000,
);
