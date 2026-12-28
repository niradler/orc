import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Command } from "commander";
import { z } from "zod";
import { commandError, isJson, jsonOut } from "../output.js";
import { daemonApiTarget } from "./daemon.js";

const healthSchema = z.object({ status: z.literal("ok"), instance_id: z.uuid() });

async function launchBrowser(url: string) {
  const [program, ...args] =
    process.platform === "win32"
      ? (["rundll32.exe", "url.dll,FileProtocolHandler", url] as const)
      : process.platform === "darwin"
        ? (["open", url] as const)
        : (["xdg-open", url] as const);
  await promisify(execFile)(program, args, { windowsHide: true, timeout: 10000 });
}

export function openCommand(name: "open" | "."): Command {
  return new Command(name)
    .description(
      name === "."
        ? "Open a new chat in the current directory"
        : "Open the running local ORC dashboard in your browser",
    )
    .option("--print", "Print the URL without launching a browser")
    .action(async (options: { print?: boolean }, command: Command) => {
      const target = daemonApiTarget();
      const port = Number(command.optsWithGlobals().port ?? target.port);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(target.host) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
      ) {
        return commandError("Use a loopback host and a valid local ORC port.");
      }
      const base = `http://${target.host}:${port}/`;
      try {
        const response = await fetch(`${base}api/health`, {
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok || !healthSchema.safeParse(await response.json()).success) {
          return commandError(`No ORC service detected at ${base}`);
        }
      } catch {
        return commandError(
          `Cannot reach ORC at ${base} — start ORC Desktop or run orc daemon start.`,
        );
      }
      const url = name === "." ? `${base}chat#cwd=${encodeURIComponent(process.cwd())}` : base;
      if (!options.print) {
        try {
          await launchBrowser(url);
        } catch {
          return commandError(`Could not launch the browser. Open ${url} manually.`);
        }
      }
      if (isJson()) jsonOut({ url });
      else console.log(url);
    });
}
