import { AsyncLocalStorage } from "node:async_hooks";
import { loadConfig } from "@orcai/core/config";

/** The process a bridged connection speaks for, in place of this server's own environment. */
export interface McpCaller {
  env: Record<string, string | undefined>;
  activeProject: string | undefined;
  pid: number;
}

const callers = new AsyncLocalStorage<McpCaller>();

export function runAsCaller<T>(caller: McpCaller, run: () => T): T {
  return callers.run(caller, run);
}

export function callerEnv(): Record<string, string | undefined> {
  return callers.getStore()?.env ?? process.env;
}

export function callerActiveProject(): string | undefined {
  const caller = callers.getStore();
  return caller ? caller.activeProject : loadConfig().activeProject;
}

export function callerPid(): number {
  return callers.getStore()?.pid ?? process.pid;
}
