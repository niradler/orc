import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a read-only log folder warns once on stderr",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "orc-readonly-logs-"));
    const logs = join(dir, "logs");
    mkdirSync(logs);
    chmodSync(logs, 0o555);
    try {
      const script = `import { createLogger } from ${JSON.stringify(join(import.meta.dir, "logger.ts"))};
const log = createLogger("probe");
log.info("first");
log.info("second");`;
      const proc = Bun.spawn(["bun", "-e", script], {
        env: { ...process.env, ORC_LOG_DIR: dir, ORC_LOG_FILE: "1" },
        stderr: "pipe",
      });
      const stderr = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(0);
      const warnings = stderr
        .split("\n")
        .filter((line) => line.startsWith("[orc] Not writing logs"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(join(logs, "orc.log"));
    } finally {
      chmodSync(logs, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a log folder that becomes writable again gets later lines",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "orc-recovering-logs-"));
    const logs = join(dir, "logs");
    mkdirSync(logs);
    chmodSync(logs, 0o555);
    try {
      const script = `import { chmodSync } from "node:fs";
import { createLogger } from ${JSON.stringify(join(import.meta.dir, "logger.ts"))};
const log = createLogger("probe");
log.info("while read-only");
chmodSync(${JSON.stringify(logs)}, 0o755);
log.info("after recovery");`;
      const proc = Bun.spawn(["bun", "-e", script], {
        env: { ...process.env, ORC_LOG_DIR: dir, ORC_LOG_FILE: "1" },
        stderr: "pipe",
      });
      await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(0);
      const written = readFileSync(join(logs, "orc.log"), "utf8");
      expect(written).toContain("after recovery");
      expect(written).not.toContain("while read-only");
    } finally {
      chmodSync(logs, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
