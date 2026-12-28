import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { discoverAgentPath, mergePaths } from "./login-path.js";

describe("mergePaths", () => {
  test("login entries first, duplicates and empties dropped", () => {
    const join = (...entries: string[]) => entries.join(delimiter);
    expect(mergePaths(join("/a", "/b", "/usr/bin"), join("/usr/bin", "", "/c", "/a"))).toBe(
      join("/a", "/b", "/usr/bin", "/c"),
    );
  });
});

describe.skipIf(process.platform === "win32")("login shell PATH", () => {
  async function withShell(run: (dir: string, shell: string) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), "orc-shell-"));
    const shell = join(dir, "shell");
    const old = { PATH: process.env.PATH, SHELL: process.env.SHELL };
    process.env.SHELL = shell;
    process.env.PATH = "/usr/bin:/bin";
    try {
      await run(dir, shell);
    } finally {
      for (const [key, value] of Object.entries(old)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("refreshes one login PATH, uses cached paths immediately and drops stale entries", () =>
    withShell(async (dir, shell) => {
      const install = (path: string) =>
        writeFileSync(
          shell,
          `#!/bin/sh
test "$1" = "-ilc" || exit 1
echo welcome
printf '__ORC_PATH__%s__ORC_PATH__' '${path}'
`,
          { mode: 0o755 },
        );
      install("/first:relative:/usr/bin");
      await discoverAgentPath(dir)?.ready;
      expect(process.env.PATH?.startsWith("/first:/usr/bin:/bin")).toBe(true);
      expect(process.env.PATH).not.toContain("relative");
      process.env.PATH = "/usr/bin:/bin";
      install("/second");
      const next = discoverAgentPath(dir);
      expect(process.env.PATH?.startsWith("/first:")).toBe(true);
      await next?.ready;
      expect(process.env.PATH?.startsWith("/second:")).toBe(true);
      expect(process.env.PATH).not.toContain("/first");
    }));

  test("bounds a hanging shell and its nested process while retaining the inherited PATH", () =>
    withShell(async (dir, shell) => {
      writeFileSync(shell, '#!/bin/sh\nsleep 30 &\necho $! > "$0.pid"\nwait\n', { mode: 0o755 });
      const start = Date.now();
      await discoverAgentPath(dir, 600)?.ready;
      expect(Date.now() - start).toBeLessThan(4000);
      expect(process.env.PATH).toContain("/usr/bin:/bin");
      const pid = Number(readFileSync(`${shell}.pid`, "utf8"));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          return;
        }
        await Bun.sleep(20);
      }
      throw new Error("nested shell process survived");
    }));

  test("malformed shell output and invalid cache do not replace startup paths", () =>
    withShell(async (dir, shell) => {
      const cache = join(dir, "login-path.json");
      writeFileSync(cache, "bad");
      writeFileSync(shell, "#!/bin/sh\necho /bad__ORC_PATH__\n", { mode: 0o755 });
      await discoverAgentPath(dir)?.ready;
      expect(process.env.PATH).not.toContain("/bad");
      expect(readFileSync(cache, "utf8")).toBe("bad");
    }));
});
