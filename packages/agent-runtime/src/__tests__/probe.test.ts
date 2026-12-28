import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAcpxCli } from "../acpx.js";
import { listRegisteredBackends, probeBackend, probeBackends } from "../index.js";

const ORIGINAL_ACPX_PATH = process.env.ORC_ACPX_PATH;
// describe and preflight can each spend 30 seconds checking a real installed CLI.
const PROBE_TIMEOUT_MS = 75_000;

afterEach(() => {
  if (ORIGINAL_ACPX_PATH === undefined) delete process.env.ORC_ACPX_PATH;
  else process.env.ORC_ACPX_PATH = ORIGINAL_ACPX_PATH;
});

describe("resolveAcpxCli", () => {
  it("should prefer ORC's installed ACPX over an unrelated global CLI", () => {
    delete process.env.ORC_ACPX_PATH;
    const resolved = resolveAcpxCli();
    const bundled = fileURLToPath(import.meta.resolve("acpx/dist/cli.js")).replaceAll("\\", "/");
    expect(resolved?.source).toBe("bundled");
    expect(resolved?.path).toBe(bundled);
  });

  it("honours an explicit ORC_ACPX_PATH over PATH lookup", () => {
    const dir = join(tmpdir(), `orc-acpx-probe-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const fake = join(dir, "acpx");
    writeFileSync(fake, "#!/bin/sh\necho 9.9.9\n");
    try {
      process.env.ORC_ACPX_PATH = fake;
      const resolved = resolveAcpxCli();
      expect(resolved?.source).toBe("config");
      expect(resolved?.path).toBe(fake.replaceAll("\\", "/"));
      // A bare binary is spawned directly.
      expect(resolved?.cmd).toEqual([fake.replaceAll("\\", "/")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a .js entry point through an interpreter rather than spawning it", () => {
    const dir = join(tmpdir(), `orc-acpx-js-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const cli = join(dir, "cli.js");
    writeFileSync(cli, "console.log('9.9.9');\n");
    try {
      process.env.ORC_ACPX_PATH = cli;
      const resolved = resolveAcpxCli();
      expect(resolved?.cmd).toHaveLength(2);
      expect(resolved?.cmd[1]).toBe(cli.replaceAll("\\", "/"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores a stale ORC_ACPX_PATH instead of resolving to something missing", () => {
    process.env.ORC_ACPX_PATH = join(tmpdir(), "definitely-not-here", "acpx");
    const resolved = resolveAcpxCli();
    // Falls through to PATH or the bundled copy; never returns the missing path.
    expect(resolved?.source).not.toBe("config");
    expect(resolved?.path).not.toContain("definitely-not-here");
  });
});

describe("probeBackends", () => {
  it(
    "reports one entry per registered backend",
    async () => {
      const probes = await probeBackends();
      expect(probes.map((p) => p.name).sort()).toEqual([...listRegisteredBackends()].sort());
    },
    PROBE_TIMEOUT_MS,
  );

  it(
    "classifies how each backend reaches its agent",
    async () => {
      const probes = await probeBackends();
      const byName = new Map(probes.map((p) => [p.name, p]));
      // The point of the split: `claude` needs no external binary spawned by us,
      // acpx does, and agentapi is a service.
      expect(byName.get("claude")?.kind).toBe("in-process");
      expect(byName.get("acpx")?.kind).toBe("cli");
      expect(byName.get("agentapi")?.kind).toBe("http");
    },
    PROBE_TIMEOUT_MS,
  );

  // The digest backend picker uses this to mark backends that run without a tool whitelist.
  it(
    "reports whether a session here can enforce a tool whitelist",
    async () => {
      const probes = await probeBackends();
      expect(probes.find((p) => p.name === "claude")?.toolAllowlist).toBe(true);
      expect(probes.find((p) => p.name === "claude-cli")?.toolAllowlist).toBe(true);
      expect(probes.find((p) => p.name === "pi")?.toolAllowlist).toBe(true);
      for (const name of ["acpx", "codex-cli", "opencode", "a2a"])
        expect(probes.find((p) => p.name === name)?.toolAllowlist, name).toBe(false);
      // An unregistered backend still reports, with no capabilities claimed.
      // biome-ignore lint/suspicious/noExplicitAny: testing invalid input
      expect((await probeBackend("nope" as any)).toolAllowlist).toBe(false);
    },
    PROBE_TIMEOUT_MS,
  );

  it(
    "says what a backend requires even when it is unavailable",
    async () => {
      const probe = await probeBackend("acpx");
      expect(probe.requires).toContain("acpx");
      // Unavailable must come with a reason, or the UI has nothing to show.
      if (!probe.available) expect(probe.error).toBeTruthy();
    },
    PROBE_TIMEOUT_MS,
  );

  it("does not throw for an unregistered backend, it reports it", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: testing invalid input
    const probe = await probeBackend("nope" as any);
    expect(probe.available).toBe(false);
    expect(probe.error).toContain("No agent backend registered");
  });
});
