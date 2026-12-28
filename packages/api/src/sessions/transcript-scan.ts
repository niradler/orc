import { closeSync, openSync, readSync } from "node:fs";
import type { HostRuntime } from "@orcai/core/exec-host";

const LOCAL_CHUNK_BYTES = 256 * 1024;
const REMOTE_CHUNK_BYTES = 8 * 1024 * 1024;
const GUARD_BYTES = 64;
const REMOTE_READ_RANGE =
  "import sys\nwith open(sys.argv[1], 'rb') as f:\n  f.seek(int(sys.argv[2]))\n  sys.stdout.buffer.write(f.read(int(sys.argv[3])))";

export type FileLines = { size: number; mtimeMs: number };

export async function readRange(
  runtime: HostRuntime,
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (runtime.host.kind === "local") {
    const fd = openSync(path, "r");
    try {
      const buffer = new Uint8Array(length);
      return buffer.subarray(0, readSync(fd, buffer, 0, length, offset));
    } finally {
      closeSync(fd);
    }
  }
  const python = await runtime.binary("python3");
  if (!python) throw new Error(`python3 is required to read ${path} on the remote host`);
  const result = await runtime.exec(
    [python, "-c", REMOTE_READ_RANGE, path, String(offset), String(length)],
    { login: false, timeoutMs: 60_000 },
  );
  if (result.code !== 0) throw new Error(`Could not read ${path}: ${result.stderr.trim()}`);
  return result.bytes ?? new TextEncoder().encode(result.stdout);
}

export async function scanLines(
  runtime: HostRuntime,
  path: string,
  offset: number,
  size: number,
  onLine: (line: string) => void,
): Promise<number> {
  const chunk = runtime.host.kind === "local" ? LOCAL_CHUNK_BYTES : REMOTE_CHUNK_BYTES;
  const decoder = new TextDecoder();
  let carry = new Uint8Array(0);
  let position = offset;
  while (position < size) {
    const bytes = await readRange(runtime, path, position, Math.min(chunk, size - position));
    if (!bytes.length) break;
    position += bytes.length;
    const buffer = carry.length ? concat(carry, bytes) : bytes;
    const end = buffer.lastIndexOf(10);
    if (end === -1) {
      carry = buffer.slice();
      continue;
    }
    for (const line of decoder.decode(buffer.subarray(0, end)).split("\n")) onLine(line);
    carry = buffer.slice(end + 1);
  }
  if (carry.length) {
    const tail = decoder.decode(carry);
    try {
      JSON.parse(tail);
    } catch {
      return position - carry.length;
    }
    onLine(tail);
  }
  return position;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export class TranscriptScans<State> {
  private readonly scans = new Map<
    string,
    { size: number; mtimeMs: number; offset: number; guard: Uint8Array; state: State }
  >();

  constructor(
    private readonly create: () => State,
    private readonly line: (state: State, line: string, file: FileLines) => void,
    private readonly finish: (state: State) => void = () => {},
  ) {}

  async scan(runtime: HostRuntime, path: string, file: FileLines): Promise<State> {
    let entry = this.scans.get(path);
    if (entry && file.mtimeMs < entry.mtimeMs) return entry.state;
    if (entry && (entry.size !== file.size || entry.mtimeMs !== file.mtimeMs)) {
      const guard =
        file.size < entry.offset
          ? null
          : await readRange(runtime, path, entry.offset - entry.guard.length, entry.guard.length);
      if (!guard || !sameBytes(guard, entry.guard)) entry = undefined;
    }
    if (!entry)
      entry = { size: 0, mtimeMs: 0, offset: 0, guard: new Uint8Array(0), state: this.create() };
    if (entry.size !== file.size || entry.mtimeMs !== file.mtimeMs) {
      const state = entry.state;
      try {
        entry.offset = await scanLines(runtime, path, entry.offset, file.size, (line) =>
          this.line(state, line, file),
        );
      } catch (error) {
        this.scans.delete(path);
        throw error;
      }
      this.finish(state);
      const length = Math.min(GUARD_BYTES, entry.offset);
      entry.guard = await readRange(runtime, path, entry.offset - length, length);
      entry.size = file.size;
      entry.mtimeMs = file.mtimeMs;
    }
    this.scans.set(path, entry);
    return entry.state;
  }

  retain(paths: Set<string>): void {
    for (const path of this.scans.keys()) if (!paths.has(path)) this.scans.delete(path);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
