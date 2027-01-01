import { probeBackends } from "@orcai/agent-runtime";
import { loadConfig } from "@orcai/core/config";
import { restoreInlineActivityFile } from "@orcai/db/chat-activity";
import { readDbStorageStats } from "@orcai/db/client";
import { Command } from "commander";
import { commandError, isJson, jsonErr, jsonOut } from "../output.js";

const DIM = "\x1b[90m";
const RESET = "\x1b[0m";

function bytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function restoreChatFormatCommand() {
  return new Command("restore-chat-format")
    .description("Store chats the way older ORC versions read them, before installing one")
    .action(() => {
      const { path } = loadConfig().db;
      try {
        const result = restoreInlineActivityFile(path);
        if (isJson()) jsonOut({ path, ...(result ?? { restored: 0, items: 0, failed: [] }) });
        else if (!result?.restored) console.log("No chats need changing.");
        else
          console.log(
            `Changed ${result.restored} chats (${result.items} activity items) back to the older format.`,
          );
        if (result?.failed.length) {
          if (isJson()) process.exitCode = 1;
          else
            commandError(
              `${result.failed.length} chats could not be read and were left as they are: ${result.failed.join(", ")}`,
            );
        } else if (!isJson())
          console.log("Install the older ORC version before starting ORC again.");
      } catch (error) {
        if (isJson()) jsonErr(error);
        commandError(error);
      }
    });
}

/**
 * Answers "which coding agents can this install actually run, and what do I
 * install to fix the rest?" - which previously required starting a task and
 * reading the failure. Runs locally against the registry, so it works with no
 * API server up.
 */
export function doctorCommand() {
  return new Command("doctor")
    .description("Check which agent backends are usable on this machine")
    .addCommand(restoreChatFormatCommand())
    .action(async () => {
      const config = loadConfig();
      const probes = await probeBackends();
      const defaultBackend = config.agent_loop.default_backend;
      const storage = readDbStorageStats(config.db.path);

      if (isJson()) {
        return jsonOut({ backends: probes, default_backend: defaultBackend, storage });
      }

      const usable = probes.filter((p) => p.available);
      console.log(`Agent backends  ${usable.length}/${probes.length} usable`);
      console.log("");

      for (const probe of [...probes].sort((a, b) => a.name.localeCompare(b.name))) {
        const mark = probe.available ? "\x1b[32m●\x1b[0m" : "\x1b[31m○\x1b[0m";
        const isDefault = probe.name === defaultBackend ? " (default)" : "";
        console.log(`${mark} ${probe.name}${isDefault}  ${DIM}${probe.kind}${RESET}`);
        if (probe.target) {
          const source = probe.source ? ` ${DIM}[${probe.source}]${RESET}` : "";
          const version = probe.version ? ` ${DIM}${probe.version}${RESET}` : "";
          console.log(`    ${probe.target}${source}${version}`);
        }
        if (!probe.available) {
          console.log(`    ${DIM}needs:${RESET} ${probe.requires || "—"}`);
          if (probe.error) console.log(`    \x1b[31m${probe.error}\x1b[0m`);
        }
      }

      if (!usable.some((p) => p.name === defaultBackend)) {
        console.log("");
        console.log(
          `\x1b[33mThe default backend "${defaultBackend}" is not usable.\x1b[0m ` +
            "Tasks will fail to start until it is, or until agent_loop.default_backend " +
            "names one of the usable backends above.",
        );
      }

      if (storage) {
        const mode =
          storage.auto_vacuum === 2 ? "incremental" : storage.auto_vacuum === 1 ? "full" : "off";
        console.log("");
        console.log(
          `Database  ${bytes(storage.database_bytes)} · ${storage.freelist_count} free pages · ` +
            `WAL ${bytes(storage.wal_bytes)} · auto-vacuum ${mode}`,
        );
        if (storage.auto_vacuum !== 2 && storage.freelist_count > 0)
          console.log(
            `    ${DIM}Run VACUUM once to return free pages to disk; new installs use incremental auto-vacuum.${RESET}`,
          );
      }

      // A task can name any agent: unknown names are passed to acpx as its agent
      // identifier, so acpx being usable is what makes gemini/codex/etc reachable.
      const acpx = probes.find((p) => p.name === "acpx");
      if (acpx && !acpx.available) {
        console.log("");
        console.log(
          `${DIM}Without acpx, agents reached through it (gemini, codex, …) are unavailable; ` +
            `the built-in claude backend does not need it.${RESET}`,
        );
      }
    });
}
