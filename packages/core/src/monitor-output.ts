import { dlopen, ptr } from "bun:ffi";
import { appendFileSync, renameSync } from "node:fs";
import { createLogger } from "./logger.js";

const logger = createLogger("monitor-output");

// Keep two generations within a single budget, including during rotation.
export class MonitorOutput {
  private size = 0;
  private failed = false;
  written = 0;
  constructor(
    private readonly path: string,
    private readonly segmentBytes: number,
  ) {
    if (!Number.isSafeInteger(segmentBytes) || segmentBytes <= 0)
      throw new RangeError("Invalid log segment size");
  }
  append(chunk: Buffer) {
    if (this.failed) return;
    try {
      while (chunk.length) {
        if (this.size === this.segmentBytes) {
          renameSync(this.path, `${this.path}.1`);
          this.size = 0;
        }
        const n = Math.min(chunk.length, this.segmentBytes - this.size);
        appendFileSync(this.path, chunk.subarray(0, n), { mode: 0o600 });
        this.size += n;
        this.written += n;
        chunk = chunk.subarray(n);
      }
    } catch {
      // Drain the pipe even if the volume becomes unwritable.
      this.failed = true;
      logger.warn("Command log unavailable. Further output will be discarded.");
    }
  }
}

// The Windows runner starts suspended inside a Job Object. Restrict inheritance
// to the pipe writer so that no daemon or other command handles escape.
export function windowsOutputPipe(startup: Buffer, output: MonitorOutput) {
  const library = dlopen("kernel32.dll", {
    CreatePipe: { args: ["ptr", "ptr", "ptr", "u32"], returns: "i32" },
    SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    InitializeProcThreadAttributeList: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    UpdateProcThreadAttribute: {
      args: ["ptr", "u32", "u64", "ptr", "u64", "ptr", "ptr"],
      returns: "i32",
    },
    DeleteProcThreadAttributeList: { args: ["ptr"], returns: "void" },
    PeekNamedPipe: { args: ["u64", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  });
  const api = library.symbols;
  const reader = Buffer.alloc(8),
    writer = Buffer.alloc(8),
    size = Buffer.alloc(8);
  api.InitializeProcThreadAttributeList(null, 1, 0, ptr(size));
  const attributes = Buffer.alloc(Number(size.readBigUInt64LE()));
  const initialized = api.InitializeProcThreadAttributeList(ptr(attributes), 1, 0, ptr(size));
  const closeWriter = () => {
    if (initialized) api.DeleteProcThreadAttributeList(ptr(attributes));
    if (writer.readBigUInt64LE()) api.CloseHandle(writer.readBigUInt64LE());
  };
  if (
    !initialized ||
    !api.CreatePipe(ptr(reader), ptr(writer), null, 65536) ||
    !api.SetHandleInformation(writer.readBigUInt64LE(), 1, 1) ||
    !api.UpdateProcThreadAttribute(ptr(attributes), 0, 0x20002n, ptr(writer), 8n, null, null)
  ) {
    closeWriter();
    if (reader.readBigUInt64LE()) api.CloseHandle(reader.readBigUInt64LE());
    library.close();
    throw new Error("Could not open command output pipe");
  }
  startup.writeUInt32LE(0x100, 60);
  writer.copy(startup, 88);
  writer.copy(startup, 96);
  startup.writeBigUInt64LE(BigInt(ptr(attributes)), 104);
  const read = reader.readBigUInt64LE();
  const count = Buffer.alloc(4),
    data = Buffer.alloc(65536);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function drain() {
    if (closed) return false;
    for (let i = 0; i < 16; i++) {
      if (!api.PeekNamedPipe(read, null, 0, null, ptr(count), null)) {
        close();
        return false;
      }
      const bytes = Math.min(data.length, count.readUInt32LE());
      if (!bytes) return false;
      if (!api.ReadFile(read, ptr(data), bytes, ptr(count), null)) {
        close();
        return false;
      }
      output.append(data.subarray(0, count.readUInt32LE()));
    }
    return true;
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    api.CloseHandle(read);
    library.close();
  }
  function pump() {
    const busy = drain();
    if (!closed) {
      timer = setTimeout(pump, busy ? 1 : 15);
      timer.unref();
    }
  }
  return { closeWriter, pump, drain, close };
}
