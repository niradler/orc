import { dlopen, ptr } from "bun:ffi";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isProcessAlive } from "./daemon-runtime.js";
import { orcHome } from "./home.js";
import { ulid } from "./ids.js";

export const BackgroundJobStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped",
  "interrupted_by_restart",
]);
export type BackgroundJobStatus = z.infer<typeof BackgroundJobStatusSchema>;

export const BackgroundJobRecordSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(200).nullable().default(null),
  command: z.string().min(1).max(16_000),
  cwd: z.string().min(1),
  session_id: z.string().max(200).nullable().default(null),
  project_id: z.string().max(200).nullable().default(null),
  status: BackgroundJobStatusSchema,
  pid: z.number().int().positive().nullable(),
  started_at: z.number().int().nonnegative(),
  finished_at: z.number().int().nonnegative().nullable().default(null),
  exit_code: z.number().int().nullable().default(null),
  signal: z.string().max(32).nullable().default(null),
  error: z.string().max(2000).nullable().default(null),
  log_path: z.string().min(1),
});
export type BackgroundJobRecord = z.infer<typeof BackgroundJobRecordSchema>;

export const BackgroundJobStartSchema = z
  .object({
    command: z.string().trim().min(1).max(16_000),
    cwd: z.string().trim().min(1),
    label: z.string().trim().min(1).max(200).optional(),
    session_id: z.string().trim().min(1).max(200).optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type BackgroundJobStartInput = z.infer<typeof BackgroundJobStartSchema>;

const ExitFileSchema = z.object({
  exit_code: z.number().int().nullable(),
  signal: z.string().max(32).nullable().optional(),
  finished_at: z.number().int().nonnegative().optional(),
});

const JOB_ID_RE = /^[0-9A-Za-z_-]{4,64}$/;
const DEFAULT_TAIL_BYTES = 16_384;
const MAX_TAIL_BYTES = 256_000;
const MAX_TAIL_LINES = 2000;
const BLOCKED_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
]);

const POSIX_WRAPPER = [
  "cmd=$1",
  "log=$2",
  "exit_file=$3",
  'exec >>"$log" 2>&1',
  '/bin/sh -c "$cmd" &',
  "child=$!",
  'sig=""',
  'trap \'sig="SIGTERM"; kill -TERM "$child" 2>/dev/null || true\' TERM',
  'trap \'sig="SIGINT"; kill -INT "$child" 2>/dev/null || true\' INT',
  'wait "$child"',
  "code=$?",
  'if [ -n "$sig" ]; then wait "$child" 2>/dev/null || true; fi',
  "ts=$(date +%s 2>/dev/null || true)",
  'case "$ts" in ""|0|*[!0-9]*) ms=0 ;; *) ms="$ts"000 ;; esac',
  'tmp="$exit_file.tmp.$$"',
  'if [ -n "$sig" ]; then',
  '  printf \'{"exit_code":%d,"signal":"%s","finished_at":%s}\\n\' "$code" "$sig" "$ms" >"$tmp"',
  "else",
  '  printf \'{"exit_code":%d,"signal":null,"finished_at":%s}\\n\' "$code" "$ms" >"$tmp"',
  "fi",
  'mv -f "$tmp" "$exit_file"',
  'exit "$code"',
].join("\n");

// Windows runs the command from a batch file so it survives `exit N` in the user
// command, and the nested cmd opens the log itself so it need not inherit a
// redirected stdout handle. Batch cannot format an epoch, so the exit file
// records 0 and the reader falls back to its mtime.
const WIN32_RUNNER = [
  "@echo off",
  '"%ComSpec%" /d /s /c ""%~dp0command.cmd" >> "%~dp0output.log" 2>&1"',
  '> "%~dp0exit.tmp" echo {"exit_code":%errorlevel%,"signal":null,"finished_at":0}',
  'move /y "%~dp0exit.tmp" "%~dp0exit.json" >nul 2>&1',
].join("\r\n");

export function backgroundJobsDir(rootDir?: string): string {
  return rootDir ? resolve(rootDir) : join(orcHome(), "background-jobs");
}

function jobDir(id: string, rootDir?: string): string {
  if (!JOB_ID_RE.test(id)) throw new Error("Invalid background job id.");
  return join(backgroundJobsDir(rootDir), id);
}

function metaPath(id: string, rootDir?: string): string {
  return join(jobDir(id, rootDir), "meta.json");
}

function exitPath(id: string, rootDir?: string): string {
  return join(jobDir(id, rootDir), "exit.json");
}

function logPath(id: string, rootDir?: string): string {
  return join(jobDir(id, rootDir), "output.log");
}

function writeMetaAtomic(record: BackgroundJobRecord, rootDir?: string): void {
  const target = metaPath(record.id, rootDir);
  const tmp = `${target}.tmp.${process.pid}.${ulid()}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
}

function readMetaRaw(id: string, rootDir?: string): BackgroundJobRecord | null {
  try {
    return BackgroundJobRecordSchema.parse(JSON.parse(readFileSync(metaPath(id, rootDir), "utf8")));
  } catch {
    return null;
  }
}

function readExitFile(id: string, rootDir?: string): z.infer<typeof ExitFileSchema> | null {
  try {
    const file = exitPath(id, rootDir);
    const exit = ExitFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return { ...exit, finished_at: exit.finished_at || Math.round(statSync(file).mtimeMs) };
  } catch {
    return null;
  }
}

function applyExitFile(
  record: BackgroundJobRecord,
  exit: z.infer<typeof ExitFileSchema>,
  rootDir?: string,
): BackgroundJobRecord {
  const nextStatus: BackgroundJobStatus =
    record.status === "stopped"
      ? "stopped"
      : exit.exit_code === 0 && !exit.signal
        ? "completed"
        : "failed";
  const updated: BackgroundJobRecord = {
    ...record,
    status: nextStatus,
    exit_code: exit.exit_code,
    signal: exit.signal ?? null,
    finished_at: record.finished_at ?? Math.max(record.started_at, exit.finished_at ?? Date.now()),
    error:
      nextStatus === "failed" && !record.error
        ? exit.signal
          ? `Command terminated by ${exit.signal} (exit code ${exit.exit_code ?? "unknown"}).`
          : `Command exited with code ${exit.exit_code ?? "unknown"}.`
        : record.error,
  };
  if (
    updated.status !== record.status ||
    updated.exit_code !== record.exit_code ||
    updated.signal !== record.signal ||
    updated.finished_at !== record.finished_at
  ) {
    try {
      writeMetaAtomic(updated, rootDir);
    } catch {
      // Best-effort persistence on read.
    }
  }
  return updated;
}

function reconcileRecord(record: BackgroundJobRecord, rootDir?: string): BackgroundJobRecord {
  const exit = readExitFile(record.id, rootDir);
  if (exit) return applyExitFile(record, exit, rootDir);

  if (record.status === "running" && record.pid !== null && !isProcessAlive(record.pid)) {
    const lateExit = readExitFile(record.id, rootDir);
    if (lateExit) return applyExitFile(record, lateExit, rootDir);
    const updated: BackgroundJobRecord = {
      ...record,
      status: "interrupted_by_restart",
      finished_at: record.finished_at ?? Date.now(),
      error:
        record.error ??
        "Background job process exited without recording a completion status (terminated externally or by a host/container restart).",
    };
    try {
      writeMetaAtomic(updated, rootDir);
    } catch {
      // Best-effort persistence on read.
    }
    return updated;
  }

  return record;
}

function windowsEnvironment(env: NodeJS.ProcessEnv): Buffer {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!key || key.includes("\0") || key.includes("=", 1) || value.includes("\0")) {
      throw new Error("Invalid Windows background job environment.");
    }
    entries.set(key.toUpperCase(), `${key}=${value}`);
  }
  const block = [...entries.keys()]
    .sort()
    .map((key) => entries.get(key))
    .join("\0");
  return Buffer.from(`${block}\0\0`, "utf16le");
}

function spawnWindowsRunner(
  dir: string,
  command: string,
  cwd: string,
  environment: Buffer | null,
  managedId?: string,
): number {
  writeFileSync(join(dir, "command.cmd"), `@echo off\r\n${command}\r\n`, { mode: 0o700 });
  const runner = join(dir, "runner.cmd");
  writeFileSync(runner, `${WIN32_RUNNER}\r\n`, { mode: 0o700 });

  // DETACHED_PROCESS defeats CREATE_NO_WINDOW, but Bun kills non-detached
  // children on exit. Launch directly so nested cmd inherits a windowless
  // console and the runner can outlive the daemon.
  const CREATE_NO_WINDOW = 0x08000000;
  const CREATE_UNICODE_ENVIRONMENT = 0x400;
  const exe =
    process.env.ComSpec ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  const application = Buffer.from(`${exe}\0`, "utf16le");
  const args = Buffer.from(`"${exe}" /d /s /c ""${runner}""\0`, "utf16le");
  const directory = Buffer.from(`${cwd}\0`, "utf16le");
  // STARTUPINFOW and PROCESS_INFORMATION on 64-bit Windows (x64 and ARM64).
  const startup = Buffer.alloc(104);
  startup.writeUInt32LE(startup.length);
  const info = Buffer.alloc(24);
  const library = dlopen("kernel32.dll", {
    CreateProcessW: {
      args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
    ResumeThread: { args: ["u64"], returns: "u32" },
    TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  });
  try {
    if (
      !library.symbols.CreateProcessW(
        ptr(application),
        ptr(args),
        null,
        null,
        0,
        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | (managedId ? 4 : 0),
        environment ? ptr(environment) : null,
        ptr(directory),
        ptr(startup),
        ptr(info),
      )
    ) {
      throw new Error(
        `Unable to start background job (Windows error ${library.symbols.GetLastError()})`,
      );
    }
    if (managedId) {
      // Start suspended. No user code runs until kill-on-close covers the entire tree.
      const api = library.symbols;
      const handle = BigInt(api.CreateJobObjectW(null, null));
      const limits = Buffer.alloc(144);
      limits.writeUInt32LE(0x2000, 16);
      if (
        !handle ||
        !api.SetInformationJobObject(handle, 9, ptr(limits), limits.length) ||
        !api.AssignProcessToJobObject(handle, info.readBigUInt64LE(0)) ||
        api.ResumeThread(info.readBigUInt64LE(8)) === 0xffffffff
      ) {
        api.TerminateProcess(info.readBigUInt64LE(0), 1);
        if (handle) api.CloseHandle(handle);
        api.CloseHandle(info.readBigUInt64LE(0));
        api.CloseHandle(info.readBigUInt64LE(8));
        throw new Error("Cannot supervise Windows command");
      }
      managedTrees.set(managedId, handle);
    }
    library.symbols.CloseHandle(info.readBigUInt64LE(0));
    library.symbols.CloseHandle(info.readBigUInt64LE(8));
    return info.readUInt32LE(16);
  } finally {
    library.close();
  }
}

function spawnPosixRunner(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  outputLog: string,
  exitFile: string,
  managedId?: string,
) {
  // A pipe held only by this daemon closes even on a crash. The watchdog
  // then terminates the private process group without trusting persisted PIDs.
  const script = managedId
    ? `exec 3<&0; ( read -r _ <&3; kill -KILL -$$ ) & exec 3<&- </dev/null\n${POSIX_WRAPPER}`
    : POSIX_WRAPPER;
  const child = spawn("/bin/sh", ["-c", script, "--", command, outputLog, exitFile], {
    cwd,
    env,
    detached: true,
    stdio: managedId ? ["pipe", "ignore", "ignore"] : "ignore",
  });
  if (managedId && child.pid) {
    const pid = child.pid;
    managedTrees.set(managedId, pid);
    child.stdin?.on("error", () => {});
    child.once("exit", () => {
      child.stdin?.destroy();
    });
  }
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

const managedTrees = new Map<string, bigint | number>();

function releaseCommandTree(id: string): boolean {
  const handle = managedTrees.get(id);
  if (handle === undefined) return false;
  if (typeof handle === "number") {
    try {
      process.kill(-handle, "SIGKILL");
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
  } else {
    const library = dlopen("kernel32.dll", {
      TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
      QueryInformationJobObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    });
    try {
      const api = library.symbols;
      const accounting = Buffer.alloc(48);
      api.TerminateJobObject(handle, 1);
      if (
        !api.QueryInformationJobObject(handle, 1, ptr(accounting), 48, null) ||
        accounting.readUInt32LE(40) > 0
      )
        return false;
      api.CloseHandle(handle);
    } finally {
      library.close();
    }
  }
  managedTrees.delete(id);
  return true;
}

export function commandLogRoot() {
  return join(orcHome(), "monitor-commands");
}
export function retireCommandLog(id: string) {
  if (!/^[a-z0-9]{12}$/.test(id) || managedTrees.has(id)) return false;
  const root = commandLogRoot();
  const record = getBackgroundJob(id, root);
  if (record?.status === "running") return false;
  rmSync(jobDir(id, root), { recursive: true, force: true });
  return true;
}
export function ownsCommandTree(id: string) {
  return managedTrees.has(id);
}
export async function terminateManagedCommand(id: string) {
  const deadline = Date.now() + 3000;
  while (!releaseCommandTree(id)) {
    if (!managedTrees.has(id) || Date.now() >= deadline) return false;
    await Bun.sleep(25);
  }
  const record = getBackgroundJob(id, commandLogRoot());
  if (record && (record.status === "running" || record.status === "interrupted_by_restart"))
    writeMetaAtomic(
      { ...record, status: "stopped", finished_at: Date.now(), error: "Monitor stopped." },
      commandLogRoot(),
    );
  return true;
}

export function startBackgroundJob(
  input: BackgroundJobStartInput,
  rootDir?: string,
  managedId?: string,
): BackgroundJobRecord {
  const parsed = BackgroundJobStartSchema.parse(input);
  const cwd = resolve(parsed.cwd);
  let cwdStat: ReturnType<typeof statSync>;
  try {
    cwdStat = statSync(cwd);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (!cwdStat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${cwd}`);
  }
  if (parsed.env) {
    for (const key of Object.keys(parsed.env)) {
      if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
        throw new Error(`Environment variable ${key} cannot be overridden for background jobs.`);
      }
    }
  }
  const env = { ...process.env, ...parsed.env };
  if (managedId)
    for (const key of Object.keys(env)) if (key.toUpperCase() === "ORC_API_SECRET") delete env[key];
  const environment =
    process.platform === "win32" && (parsed.env || managedId) ? windowsEnvironment(env) : null;
  const id = managedId ?? ulid();
  const dir = jobDir(id, rootDir);
  mkdirSync(backgroundJobsDir(rootDir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  const outputLog = logPath(id, rootDir);
  const exitFile = exitPath(id, rootDir);
  writeFileSync(outputLog, "", { mode: 0o600 });

  const pid =
    process.platform === "win32"
      ? spawnWindowsRunner(dir, parsed.command, cwd, environment, managedId)
      : spawnPosixRunner(parsed.command, cwd, env, outputLog, exitFile, managedId);
  const spawned = typeof pid === "number" && pid > 0;
  const now = Date.now();
  const record: BackgroundJobRecord = {
    id,
    label: parsed.label ?? null,
    command: parsed.command,
    cwd,
    session_id: parsed.session_id ?? null,
    project_id: parsed.project_id ?? null,
    status: spawned ? "running" : "failed",
    pid: spawned ? (pid ?? null) : null,
    started_at: now,
    finished_at: spawned ? null : now,
    exit_code: spawned ? null : 1,
    signal: null,
    error: spawned ? null : "Failed to spawn detached background shell process.",
    log_path: outputLog,
  };
  writeMetaAtomic(record, rootDir);
  return reconcileRecord(record, rootDir);
}

export function getBackgroundJob(id: string, rootDir?: string): BackgroundJobRecord | null {
  const record = readMetaRaw(id, rootDir);
  if (!record) return null;
  return reconcileRecord(record, rootDir);
}

export function listBackgroundJobs(
  filter?: {
    session_id?: string | undefined;
    project_id?: string | undefined;
    project_ids?: string[] | undefined;
    status?: BackgroundJobStatus | undefined;
    limit?: number | undefined;
  },
  rootDir?: string,
): BackgroundJobRecord[] {
  const base = backgroundJobsDir(rootDir);
  if (!existsSync(base)) return [];
  const allowedProjects = filter?.project_ids ? new Set(filter.project_ids) : null;
  const entries = readdirSync(base, { withFileTypes: true });
  const jobs: BackgroundJobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_RE.test(entry.name)) continue;
    const record = getBackgroundJob(entry.name, rootDir);
    if (!record) continue;
    if (filter?.session_id && record.session_id !== filter.session_id) continue;
    if (filter?.project_id && record.project_id !== filter.project_id) continue;
    if (allowedProjects && (!record.project_id || !allowedProjects.has(record.project_id)))
      continue;
    if (filter?.status && record.status !== filter.status) continue;
    jobs.push(record);
  }
  jobs.sort((a, b) => b.started_at - a.started_at);
  const limit = Math.max(1, Math.min(filter?.limit ?? 50, 200));
  return jobs.slice(0, limit);
}

export function readBackgroundJobLog(
  id: string,
  opts?: { tail_bytes?: number | undefined; tail_lines?: number | undefined },
  rootDir?: string,
): { text: string; truncated: boolean; size_bytes: number } {
  const file = logPath(id, rootDir);
  if (!existsSync(file)) return { text: "", truncated: false, size_bytes: 0 };
  const size = statSync(file).size;
  if (size === 0) return { text: "", truncated: false, size_bytes: 0 };
  const maxBytes = Math.max(256, Math.min(opts?.tail_bytes ?? DEFAULT_TAIL_BYTES, MAX_TAIL_BYTES));
  const readBytes = Math.min(size, maxBytes);
  const start = size - readBytes;
  const buffer = Buffer.alloc(readBytes);
  const fd = openSync(file, "r");
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buffer, 0, readBytes, start);
  } finally {
    closeSync(fd);
  }
  let text = buffer.subarray(0, bytesRead).toString("utf8");
  let truncated = start > 0;
  if (opts?.tail_lines !== undefined) {
    const limit = Math.max(1, Math.min(opts.tail_lines, MAX_TAIL_LINES));
    const lines = text.split(/\r?\n/);
    if (lines.length > limit) {
      text = lines.slice(-limit).join("\n");
      truncated = true;
    }
  }
  return { text, truncated, size_bytes: size };
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (res.error || res.status !== 0) process.kill(pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

export async function stopBackgroundJob(
  id: string,
  rootDir?: string,
  graceMs = 3000,
): Promise<BackgroundJobRecord | null> {
  const current = getBackgroundJob(id, rootDir);
  if (!current) return null;
  if (current.status !== "running" || current.pid === null) return current;

  const pid = current.pid;
  signalProcessGroup(pid, "SIGTERM");

  const deadline = Date.now() + Math.max(100, graceMs);
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (isProcessAlive(pid)) {
    signalProcessGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const exit = readExitFile(id, rootDir);
  const stopped: BackgroundJobRecord = {
    ...current,
    status: "stopped",
    finished_at: exit?.finished_at ?? Date.now(),
    exit_code: exit?.exit_code ?? current.exit_code,
    signal: exit?.signal ?? "SIGTERM",
    error: "Stopped by request.",
  };
  writeMetaAtomic(stopped, rootDir);
  return stopped;
}
