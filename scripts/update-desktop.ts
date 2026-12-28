import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "./release-lib.js";

export function desktopLaunchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const developmentVariables = new Set([
    "ORC_API_PORT",
    "ORC_WEB_PORT",
    "ORC_API_BASE",
    "ORC_DB_PATH",
    "ORC_WEB_DIST",
  ]);
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => {
      const name = key.toUpperCase();
      // Bun loads the repository's empty dev secret into this process. Forwarding
      // it would override the installed stored secret and silently disable auth.
      // Keep nonempty env secrets for installations intentionally configured that way.
      return !developmentVariables.has(name) && !(name === "ORC_API_SECRET" && value === "");
    }),
  );
}

export function windowsDesktopPath(local: string): string {
  const current = join(local, "Programs/@orcaidesktop/orc.exe");
  return (
    [
      current,
      join(local, "Programs/@orcdesktop/orc.exe"),
      join(local, "Programs/orc/orc.exe"),
    ].find(existsSync) ?? current
  );
}

export async function installDesktop(options: {
  version: string;
  installer: string;
}): Promise<void> {
  const { version, installer } = options;
  let executable: string;
  let binary: string;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (!local) throw new Error("LOCALAPPDATA is missing");
    executable = process.env.ORC_DESKTOP_PATH ?? windowsDesktopPath(local);
    if (existsSync(executable)) run(executable, ["--quit"], { timeout: 30_000 });
    run(installer, ["/S", `/D=${dirname(executable)}`], { timeout: 5 * 60_000 });
    binary = join(dirname(executable), "resources/orc.exe");
    const productVersion = run(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "(Get-Item -LiteralPath $env:ORC_RELEASE_APP).VersionInfo.ProductVersion",
      ],
      {
        capture: true,
        timeout: 30_000,
        env: { ORC_RELEASE_APP: executable },
      },
    );
    if (productVersion !== version && productVersion !== `${version}.0`)
      throw new Error(`Installed desktop version differs: ${productVersion}`);
  } else if (process.platform === "darwin") {
    executable = process.env.ORC_DESKTOP_PATH ?? "/Applications/orc.app/Contents/MacOS/orc";
    const app = dirname(dirname(dirname(executable)));
    if (existsSync(executable)) run(executable, ["--quit"], { timeout: 30_000 });
    const mount = join(homedir(), ".orc", `release-mount-${version}`);
    mkdirSync(mount, { recursive: true });
    run("hdiutil", ["attach", installer, "-nobrowse", "-mountpoint", mount], { timeout: 60_000 });
    try {
      if (existsSync(app)) run("ditto", [app, `${app}.before-${version}`], { timeout: 120_000 });
      run("ditto", [join(mount, "orc.app"), app], { timeout: 120_000 });
    } finally {
      run("hdiutil", ["detach", mount], { timeout: 30_000 });
    }
    const installedVersion = run(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleShortVersionString", join(app, "Contents/Info.plist")],
      { capture: true, timeout: 30_000 },
    );
    if (installedVersion !== version)
      throw new Error(`Installed desktop version differs: ${installedVersion}`);
    binary = join(app, "Contents/Resources/orc");
  } else {
    executable = process.env.ORC_DESKTOP_PATH ?? join(homedir(), ".local/bin/orc-desktop.AppImage");
    mkdirSync(dirname(executable), { recursive: true });
    if (existsSync(executable)) {
      run(executable, ["--quit"], { timeout: 30_000 });
      copyFileSync(executable, `${executable}.before-${version}`);
    }
    copyFileSync(installer, executable);
    run("chmod", ["+x", executable], { timeout: 30_000 });
    // The exact AppImage was smoke-tested before publication. Its bundled CLI
    // is verified through desktop setup after relaunch below.
    binary = join(homedir(), ".orc/bin/orc");
  }
  if (!existsSync(executable)) throw new Error(`Installed app not found: ${executable}`);
  const env = desktopLaunchEnv(process.env);
  // Start-Process detaches the Windows desktop from this bounded release process.
  const launch = Bun.spawn(
    process.platform === "win32"
      ? [
          "powershell.exe",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:ORC_RELEASE_APP -ArgumentList '--hidden' -WorkingDirectory $env:ORC_RELEASE_WORKDIR -WindowStyle Hidden",
        ]
      : [executable, "--hidden"],
    {
      cwd: dirname(executable),
      env: { ...env, ORC_RELEASE_APP: executable, ORC_RELEASE_WORKDIR: dirname(executable) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
      ...(process.platform === "win32" ? { timeout: 30_000 } : {}),
    },
  );
  if (process.platform === "win32") {
    if ((await launch.exited) !== 0) throw new Error("Desktop relaunch failed");
  } else launch.unref();
  const deadline = Date.now() + 60_000;
  let verified = false;
  while (Date.now() < deadline) {
    if (existsSync(binary)) {
      const installed = run(binary, ["--version"], { capture: true, timeout: 10_000 });
      const installedCli = join(
        homedir(),
        ".orc/bin",
        process.platform === "win32" ? "orc.exe" : "orc",
      );
      if (
        installed === version &&
        existsSync(installedCli) &&
        run(installedCli, ["--version"], { capture: true, timeout: 10_000 }) === version
      ) {
        verified = true;
        break;
      }
    }
    await Bun.sleep(1000);
  }
  if (!verified) throw new Error("Timed out verifying the installed bundled and user CLI versions");
  await verifyInstalledDesktop(version);
}

export async function verifyInstalledDesktop(version: string): Promise<void> {
  const cli = join(homedir(), ".orc/bin", process.platform === "win32" ? "orc.exe" : "orc");
  if (
    !existsSync(cli) ||
    run(cli, ["--version"], { capture: true, timeout: 10_000, quiet: true }) !== version
  )
    throw new Error("Installed user CLI version differs from the release");
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (!local) throw new Error("LOCALAPPDATA is missing");
    const app = process.env.ORC_DESKTOP_PATH ?? windowsDesktopPath(local);
    if (!app || !existsSync(app)) throw new Error("Installed desktop is missing");
    const product = run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-Item -LiteralPath $env:ORC_RELEASE_APP).VersionInfo.ProductVersion",
      ],
      { capture: true, timeout: 15_000, quiet: true, env: { ORC_RELEASE_APP: app } },
    );
    if (product !== version && product !== `${version}.0`)
      throw new Error("Installed desktop version differs from the release");
    const bundled = join(dirname(app), "resources/orc.exe");
    if (run(bundled, ["--version"], { capture: true, timeout: 10_000, quiet: true }) !== version)
      throw new Error("Installed bundled CLI version differs from the release");
  } else if (process.platform === "darwin") {
    const app = process.env.ORC_DESKTOP_PATH ?? "/Applications/orc.app/Contents/MacOS/orc";
    const contents = dirname(dirname(app));
    const product = run(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleShortVersionString", join(contents, "Info.plist")],
      { capture: true, timeout: 15_000, quiet: true },
    );
    if (
      product !== version ||
      run(join(contents, "Resources/orc"), ["--version"], {
        capture: true,
        timeout: 10_000,
        quiet: true,
      }) !== version
    )
      throw new Error("Installed desktop or bundled CLI version differs from the release");
  } else if (
    !existsSync(process.env.ORC_DESKTOP_PATH ?? join(homedir(), ".local/bin/orc-desktop.AppImage"))
  ) {
    throw new Error("Installed desktop AppImage is missing");
  }
  let port = 7700;
  const config = join(homedir(), ".orc/config.json");
  if (existsSync(config))
    port =
      (JSON.parse(readFileSync(config, "utf8")) as { api?: { port?: number } }).api?.port ?? port;
  const deadline = Date.now() + 60_000;
  let health: { version?: string } = {};
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(10_000),
      });
      health = response.ok ? ((await response.json()) as { version?: string }) : {};
      if (health.version === version) break;
    } catch {}
    await Bun.sleep(1000);
  }
  if (health.version !== version)
    throw new Error(
      `Desktop installed but daemon health version is ${health.version ?? "unknown"}; expected ${version}. A separately managed daemon may need restarting.`,
    );
  console.log(`Desktop and running daemon verified at ${version}`);
}
