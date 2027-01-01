import { dlopen, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

const SESSION = "CLAUDE_CODE_SESSION_ID";
const CHILD = "CLAUDE_CODE_CHILD_SESSION";
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_ENVIRONMENT_BYTES = 1024 * 1024;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_VM_READ = 0x10;

/** Filters on the remote host, so no other environment value crosses the connection. */
export const REMOTE_CLAUDE_STARTER = `
env=$(tr '\\0' '\\n' < "/proc/$1/environ" | grep -E '^(${SESSION}|${CHILD})=') || exit 0
start=$(sed 's/.*) //' "/proc/$1/stat" | cut -d' ' -f20)
[ "$start" = "$2" ] && printf '%s\\n' "$env"
exit 0
`;

export type ProcessEnvironment = { block: Buffer; encoding: "utf8" | "utf16le" };

function environmentValue(
  { block, encoding }: ProcessEnvironment,
  name: string,
  length: number,
): string | undefined {
  const separator = Buffer.from("\0", encoding);
  const prefix = Buffer.from(`${name}=`, encoding);
  let start = 0;
  if (!block.subarray(0, prefix.length).equals(prefix)) {
    const at = block.indexOf(Buffer.concat([separator, prefix]));
    if (at < 0) return undefined;
    start = at + separator.length;
  }
  const from = start + prefix.length;
  const end = from + Buffer.byteLength("0".repeat(length), encoding);
  // Decode only a value of the expected length, never bytes of the next variable.
  if (end < block.length && !block.subarray(end, end + separator.length).equals(separator))
    return undefined;
  return block.toString(encoding, from, end);
}

export function starterFromEnvironment(environment: ProcessEnvironment): string | undefined {
  const starter = environmentValue(environment, SESSION, 36);
  const isChild = environmentValue(environment, CHILD, 1) === "1";
  return isChild && starter && SESSION_ID.test(starter) ? starter.toLowerCase() : undefined;
}

export function starterFromRemote(stdout: string): string | undefined {
  return starterFromEnvironment({
    block: Buffer.from(stdout.replaceAll("\n", "\0")),
    encoding: "utf8",
  });
}

function linuxEnvironment(pid: number, startedAt: string): ProcessEnvironment | null {
  const block = readFileSync(`/proc/${pid}/environ`);
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  return started === startedAt ? { block, encoding: "utf8" } : null;
}

function loadWindowsProcessApi() {
  const kernel = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    ReadProcessMemory: { args: ["u64", "u64", "ptr", "u64", "ptr"], returns: "i32" },
  });
  const nt = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  });
  return { ...kernel.symbols, ...nt.symbols };
}

let windowsApi: ReturnType<typeof loadWindowsProcessApi> | undefined;

function windowsEnvironment(pid: number, startedAt: string): ProcessEnvironment | null {
  windowsApi ??= loadWindowsProcessApi();
  const api = windowsApi;
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!handle) return null;
  try {
    const times = Buffer.alloc(32);
    const field = (index: number) => ptr(times, index * 8);
    if (!api.GetProcessTimes(handle, field(0), field(1), field(2), field(3))) return null;
    if (times.readBigUInt64LE(0).toString() !== startedAt) return null;
    const read = (address: bigint, size: number): Buffer | null => {
      const target = Buffer.alloc(size);
      const copied = Buffer.alloc(8);
      return api.ReadProcessMemory(handle, address, ptr(target), BigInt(size), ptr(copied))
        ? target
        : null;
    };
    const readPointer = (address: bigint) => read(address, 8)?.readBigUInt64LE(0);
    const basic = Buffer.alloc(48);
    const length = Buffer.alloc(8);
    if (api.NtQueryInformationProcess(handle, 0, ptr(basic), 48, ptr(length)) !== 0) return null;
    // 64-bit PEB.ProcessParameters, then its Environment and EnvironmentSize fields.
    const parameters = readPointer(basic.readBigUInt64LE(8) + 0x20n);
    if (!parameters) return null;
    const address = readPointer(parameters + 0x80n);
    const size = Number(readPointer(parameters + 0x3f0n) ?? 0n);
    if (!address || !size || size > MAX_ENVIRONMENT_BYTES) return null;
    const block = read(address, size);
    return block && { block, encoding: "utf16le" };
  } finally {
    api.CloseHandle(handle);
  }
}

/** `startedAt` must match, so a reused process id never supplies another process's starter. */
export function localClaudeStarter(pid: number, startedAt: string): string | undefined {
  let environment: ProcessEnvironment | null = null;
  try {
    if (process.platform === "linux") environment = linuxEnvironment(pid, startedAt);
    else if (process.platform === "win32") environment = windowsEnvironment(pid, startedAt);
    return environment ? starterFromEnvironment(environment) : undefined;
  } catch {
    return undefined;
  } finally {
    environment?.block.fill(0);
  }
}

/** Keeps sessions ORC starts from looking like children of the session that started ORC. */
export function dropInheritedClaudeSession(environment: NodeJS.ProcessEnv = process.env): void {
  delete environment[SESSION];
  delete environment[CHILD];
}
