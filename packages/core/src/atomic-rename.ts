import { renameSync } from "node:fs";

export function renameReplacingFileSync(source: string, target: string): void {
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      // A Windows reader or antivirus scanner can briefly deny atomic replacement.
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        Date.now() >= deadline
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
