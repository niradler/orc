import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Launch } from "../terminals/launch.js";
import { TerminalManager, type TerminalSink } from "../terminals/manager.js";
import type { PtyHandle, SpawnOptions } from "../terminals/spawn.js";

class FakePty implements PtyHandle {
  pid = 4242;
  written: (string | Uint8Array)[] = [];
  sizes: [number, number][] = [];
  killed = 0;
  private finish!: (code: number | null) => void;
  exited = new Promise<number | null>((resolve) => {
    this.finish = resolve;
  });

  constructor(
    readonly argv: string[],
    readonly options: SpawnOptions,
  ) {}

  write(data: string | Uint8Array) {
    this.written.push(data);
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killed++;
    this.finish(137);
  }
  emit(text: string) {
    this.options.onData(new TextEncoder().encode(text));
  }
  exit(code: number | null) {
    this.finish(code);
  }
}

function setup(
  over: {
    max?: number;
    scrollbackBytes?: number;
    now?: () => number;
    answerDeviceAttributes?: boolean;
    onPreviewUrl?: (info: { id: string }, url: string) => void;
    onTerminalClosed?: (info: { id: string }) => void;
    statePath?: string;
  } = {},
) {
  const ptys: FakePty[] = [];
  const manager = new TerminalManager({
    spawn: (argv, options) => {
      const pty = new FakePty(argv, options);
      ptys.push(pty);
      return pty;
    },
    env: { PATH: "/bin", HOME: undefined },
    max: over.max ?? 8,
    scrollbackBytes: over.scrollbackBytes ?? 1024,
    now: over.now,
    answerDeviceAttributes: over.answerDeviceAttributes,
    onPreviewUrl: over.onPreviewUrl,
    onTerminalClosed: over.onTerminalClosed,
    statePath: over.statePath,
  });
  return { manager, ptys };
}

const launch = (over: Partial<Launch> = {}): Launch => ({
  kind: "shell",
  argv: ["/bin/sh"],
  cwd: "/work/app",
  resume: false,
  ...over,
});

function sink() {
  const out: string[] = [];
  const exits: (number | null)[] = [];
  const events: string[] = [];
  const ends: number[] = [];
  const s: TerminalSink = {
    replay: (start, reset) => events.push(`replay:${start}:${reset}`),
    output: (d, end) => {
      const text = new TextDecoder().decode(d);
      out.push(text);
      ends.push(end);
      events.push(`output:${text}`);
    },
    exit: (c) => {
      exits.push(c);
      events.push("exit");
    },
    replayed: () => events.push("replayed"),
    close: () => events.push("close"),
  };
  return { s, out, exits, events, ends };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = () => new Promise((r) => setTimeout(r, 20));

const stagingDirs: string[] = [];
afterEach(() => {
  for (const dir of stagingDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function stagingDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orc-manager-staging-"));
  stagingDirs.push(dir);
  return dir;
}

describe("TerminalManager", () => {
  test("spawns with a PTY env and the launch cwd", () => {
    const { manager, ptys } = setup();
    const info = manager.create({ launch: launch() });
    expect(info.status).toBe("running");
    expect(info.pid).toBe(4242);
    expect(info.cwd).toBe("/work/app");
    expect(ptys[0]?.options.env).toEqual({
      PATH: "/bin",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "orc",
    });
    expect(ptys[0]?.options.cwd).toBe("/work/app");
  });

  test("removes the package-launch staging dir when the terminal exits", async () => {
    const staging = stagingDir();
    writeFileSync(join(staging, "launch.ts"), "// launch script");
    const { manager, ptys } = setup();
    manager.create({ launch: launch(), staging });
    expect(existsSync(staging)).toBe(true);
    ptys[0]?.exit(0);
    await tick();
    expect(existsSync(staging)).toBe(false);
  });

  test("removes the staging dir when a running terminal is removed", async () => {
    const staging = stagingDir();
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch(), staging });
    manager.remove(id);
    await tick();
    expect(ptys[0]?.killed).toBe(1);
    expect(existsSync(staging)).toBe(false);
  });

  test("answers device-attribute and colour queries a shell prints", () => {
    const { manager, ptys } = setup({ answerDeviceAttributes: true });
    const { id } = manager.create({ launch: launch() });
    manager.attach(id, sink().s);
    ptys[0]?.emit("\x1b[c\x1b]11;?\x07");
    expect(ptys[0]?.written).toEqual(["\x1b[?62;22c", "\x1b]11;rgb:0909/0e0e/1a1a\x07"]);
  });

  test("leaves device attributes to the PTY layer when told to", () => {
    const { manager, ptys } = setup();
    manager.create({ launch: launch() });
    ptys[0]?.emit("\x1b[c\x1b[>0q");
    expect(ptys[0]?.written).toEqual(["\x1bP>|orc\x1b\\"]);
  });

  test("does not answer queries replayed from scrollback", () => {
    const { manager, ptys } = setup({ answerDeviceAttributes: true });
    const { id } = manager.create({ launch: launch() });
    ptys[0]?.emit("\x1b[c");
    ptys[0]?.written.splice(0);
    manager.attach(id, sink().s);
    expect(ptys[0]?.written).toEqual([]);
  });

  test("detaching a socket does not kill the process", () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    const detach = manager.attach(id, sink().s);
    detach();
    expect(ptys[0]?.killed).toBe(0);
    expect(manager.get(id).status).toBe("running");
  });

  test("stop kills the process and keeps the entry as exited", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    const { s, exits } = sink();
    manager.attach(id, s);
    manager.stop(id);
    await tick();
    expect(ptys[0]?.killed).toBe(1);
    expect(manager.get(id)).toMatchObject({ status: "exited", exit_code: 137 });
    expect(exits).toEqual([137]);
  });

  test("remove kills a running process and forgets it", () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    manager.remove(id);
    expect(ptys[0]?.killed).toBe(1);
    expect(() => manager.get(id)).toThrow(/not found/);
  });

  test("reattach replays scrollback then streams live output", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    ptys[0]?.emit("hello ");
    const first = sink();
    const detach = manager.attach(id, first.s);
    ptys[0]?.emit("world");
    await settle();
    detach();
    ptys[0]?.emit("!");
    const second = sink();
    manager.attach(id, second.s);
    expect(first.out).toEqual(["hello ", "world"]);
    expect(second.out.join("")).toBe("hello world!");
  });

  test("marks the end of the replay before live output and before a replayed exit", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    ptys[0]?.emit("old");
    const live = sink();
    manager.attach(id, live.s);
    ptys[0]?.emit("new");
    await settle();
    expect(live.events).toEqual(["replay:0:true", "output:old", "replayed", "output:new"]);

    ptys[0]?.exit(0);
    await tick();
    const late = sink();
    manager.attach(id, late.s);
    expect(late.events).toEqual(["replay:0:true", "output:old", "output:new", "replayed", "exit"]);
  });

  test("remove and shutdown close attached sinks, and detached ones are left alone", () => {
    const { manager } = setup();
    const a = manager.create({ launch: launch() });
    const b = manager.create({ launch: launch() });
    const attached = sink();
    const detached = sink();
    manager.attach(a.id, attached.s);
    manager.attach(a.id, detached.s)();
    manager.remove(a.id);
    expect(attached.events).toContain("close");
    expect(detached.events).not.toContain("close");

    const other = sink();
    manager.attach(b.id, other.s);
    manager.shutdown();
    expect(other.events).toContain("close");
  });

  test("scrollback is capped but never empty", async () => {
    const { manager, ptys } = setup({ scrollbackBytes: 10 });
    const { id } = manager.create({ launch: launch() });
    for (const word of ["aaaaaa", "bbbbbb", "cccccc"]) {
      ptys[0]?.emit(word);
      await settle();
    }
    const late = sink();
    manager.attach(id, late.s);
    expect(late.out).toEqual(["cccccc"]);
    expect(late.events[0]).toBe("replay:12:true");
  });

  test("the first chunk after a quiet window goes out at once and a burst is coalesced", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    const live = sink();
    manager.attach(id, live.s);
    ptys[0]?.emit("a");
    expect(live.out).toEqual(["a"]);
    ptys[0]?.emit("b");
    ptys[0]?.emit("c");
    expect(live.out).toEqual(["a"]);
    await settle();
    expect(live.out).toEqual(["a", "bc"]);
    expect(live.ends).toEqual([1, 3]);
    await settle();
    ptys[0]?.emit("d");
    expect(live.out).toEqual(["a", "bc", "d"]);
  });

  test("a coalesced frame is bounded and exit follows the pending output", async () => {
    const { manager, ptys } = setup({ scrollbackBytes: 1 << 20 });
    const { id } = manager.create({ launch: launch() });
    const live = sink();
    manager.attach(id, live.s);
    ptys[0]?.emit("a");
    ptys[0]?.emit("x".repeat(70_000));
    expect(live.out.map((text) => text.length)).toEqual([1, 70_000]);
    ptys[0]?.emit("tail");
    ptys[0]?.exit(0);
    await tick();
    expect(live.events.slice(-2)).toEqual(["output:tail", "exit"]);
  });

  test("attach from a retained revision sends only the missed bytes, otherwise resets", async () => {
    const { manager, ptys } = setup({ scrollbackBytes: 8 });
    const { id } = manager.create({ launch: launch() });
    ptys[0]?.emit("abc");
    await settle();
    ptys[0]?.emit("def");
    await settle();
    const resumed = sink();
    manager.attach(id, resumed.s, 4);
    expect(resumed.events).toEqual(["replay:4:false", "output:ef", "replayed"]);
    expect(resumed.ends).toEqual([6]);

    const current = sink();
    manager.attach(id, current.s, 6);
    expect(current.events).toEqual(["replay:6:false", "replayed"]);

    ptys[0]?.emit("ghijkl");
    await settle();
    const stale = sink();
    manager.attach(id, stale.s, 1);
    expect(stale.events).toEqual(["replay:6:true", "output:ghijkl", "replayed"]);
  });

  test("a process that exited on its own is replayed with its exit code", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    ptys[0]?.emit("bye");
    ptys[0]?.exit(0);
    await tick();
    const late = sink();
    manager.attach(id, late.s);
    expect(late.out).toEqual(["bye"]);
    expect(late.exits).toEqual([0]);
  });

  test("input and resize reach only a running pty", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({ launch: launch() });
    manager.write(id, "ls\r");
    manager.resize(id, 100, 40);
    expect(ptys[0]?.written).toEqual(["ls\r"]);
    expect(ptys[0]?.sizes).toEqual([[100, 40]]);
    ptys[0]?.exit(0);
    await tick();
    manager.write(id, "ignored");
    expect(ptys[0]?.written).toHaveLength(1);
  });

  test("the running limit is enforced, exited terminals do not count", async () => {
    const { manager, ptys } = setup({ max: 2 });
    manager.create({ launch: launch() });
    manager.create({ launch: launch() });
    expect(() => manager.create({ launch: launch() })).toThrow(/limit/);
    ptys[0]?.exit(0);
    await tick();
    expect(() => manager.create({ launch: launch() })).not.toThrow();
  });

  test("finds a running terminal by live session only", async () => {
    const { manager, ptys } = setup();
    const { id } = manager.create({
      launch: launch(),
      liveSessionId: "live-1",
    });
    expect(manager.findByLiveSession("live-1")?.id).toBe(id);
    expect(manager.findByLiveSession("live-2")).toBeNull();
    ptys[0]?.exit(0);
    await tick();
    expect(manager.findByLiveSession("live-1")).toBeNull();
  });

  test("names default to kind and directory", () => {
    const { manager } = setup();
    expect(manager.create({ launch: launch({ kind: "claude", resume: true }) }).name).toBe(
      "claude (resume) · app",
    );
    expect(manager.create({ launch: launch({ cwd: undefined }) }).name).toBe("shell");
  });

  test("should link a fresh terminal by agent PID while rejecting stale or mismatched records", async () => {
    const { manager, ptys } = setup({ now: () => 1000 });
    const terminal = manager.create({ launch: launch({ kind: "claude" }) });
    const input = {
      id: "live-new",
      pid: terminal.pid,
      backend: "claude",
      createdAt: new Date(1001),
      host: null,
    };
    expect(manager.linkLiveSession({ ...input, pid: null })).toBeNull();
    expect(manager.linkLiveSession({ ...input, pid: 99 })).toBeNull();
    expect(manager.linkLiveSession({ ...input, backend: "codex" })).toBeNull();
    expect(manager.linkLiveSession({ ...input, createdAt: new Date(999) })).toBeNull();
    expect(manager.linkLiveSession(input)?.id).toBe(terminal.id);
    expect(manager.findByLiveSession(input.id)?.id).toBe(terminal.id);
    ptys[0]?.exit(0);
    await tick();
    expect(manager.linkLiveSession(input)).toBeNull();
  });

  test("reports the first dev-server URL once and forgets it on exit", async () => {
    const urls: [string, string][] = [];
    const closed: string[] = [];
    const { manager, ptys } = setup({
      onPreviewUrl: (info, url) => urls.push([info.id, url]),
      onTerminalClosed: (info) => closed.push(info.id),
    });
    const { id } = manager.create({
      launch: launch(),
      metadata: { projectId: "project-1", worktreePath: "/work/app", dev: true },
    });
    expect(manager.get(id)).toMatchObject({
      dev: true,
      project_id: "project-1",
      worktree_path: "/work/app",
      preview_url: null,
    });
    ptys[0]?.emit("starting\n  Local: http://0.0.0.0:3100/\n");
    expect(manager.get(id).preview_url).toBe("http://localhost:3100");
    ptys[0]?.emit("also http://localhost:4000");
    expect(manager.get(id).preview_url).toBe("http://localhost:3100");
    expect(urls).toEqual([[id, "http://localhost:3100"]]);
    ptys[0]?.exit(0);
    await tick();
    expect(closed).toEqual([id]);
    expect(manager.get(id).preview_url).toBeNull();
    manager.remove(id);
    expect(closed).toEqual([id]);
  });

  test("shutdown kills everything", () => {
    const { manager, ptys } = setup();
    manager.create({ launch: launch() });
    manager.create({ launch: launch() });
    manager.shutdown();
    expect(ptys.map((p) => p.killed)).toEqual([1, 1]);
    expect(manager.list()).toEqual([]);
  });
});

describe("tickets", () => {
  test("a ticket works once, for its own terminal", () => {
    const { manager } = setup();
    const a = manager.create({ launch: launch() });
    const b = manager.create({ launch: launch() });
    const { ticket } = manager.mintTicket(a.id);
    expect(manager.redeemTicket(ticket, b.id)).toBe(false);
    const again = manager.mintTicket(a.id).ticket;
    expect(manager.redeemTicket(again, a.id)).toBe(true);
    expect(manager.redeemTicket(again, a.id)).toBe(false);
  });

  test("tickets expire", () => {
    let now = 1_000_000;
    const { manager } = setup({ now: () => now });
    const { id } = manager.create({ launch: launch() });
    const { ticket, expires_in } = manager.mintTicket(id);
    now += (expires_in + 1) * 1000;
    expect(manager.redeemTicket(ticket, id)).toBe(false);
  });

  test("tickets are unguessable and unique", () => {
    const { manager } = setup();
    const { id } = manager.create({ launch: launch() });
    const tickets = new Set(Array.from({ length: 50 }, () => manager.mintTicket(id).ticket));
    expect(tickets.size).toBe(50);
    for (const t of tickets) expect(t.length).toBeGreaterThanOrEqual(32);
  });

  test("minting for an unknown terminal fails", () => {
    expect(() => setup().manager.mintTicket("nope")).toThrow(/not found/);
  });
});

describe("restart", () => {
  test("terminals from before a restart come back as exited with a notice", async () => {
    const statePath = join(stagingDir(), "terminals.json");
    const before = setup({ statePath });
    const running = before.manager.create({ launch: launch(), name: "build" });
    const done = before.manager.create({ launch: launch({ cwd: "/work/other" }) });
    before.ptys[1]?.exit(3);
    await tick();
    before.manager.shutdown();
    await tick();

    const after = setup({ statePath });
    const list = after.manager.list();
    expect(list.map((t) => [t.id, t.name, t.cwd, t.status, t.exit_code, t.pid])).toEqual([
      [running.id, "build", "/work/app", "exited", null, null],
      [done.id, done.name, "/work/other", "exited", 3, null],
    ]);
    const { s, out, exits } = sink();
    after.manager.attach(running.id, s);
    expect(out.join("")).toContain("ORC restarted; this terminal is no longer running.");
    expect(exits).toEqual([null]);
    expect(after.ptys).toHaveLength(0);
  });

  test("the saved terminal list is private to the user", () => {
    const statePath = join(stagingDir(), "terminals.json");
    setup({ statePath }).manager.create({ launch: launch() });
    // POSIX mode bits are not honored on Windows; privacy there comes from ACLs.
    if (process.platform !== "win32") expect(statSync(statePath).mode & 0o777).toBe(0o600);
  });

  test("a closed terminal does not come back", () => {
    const statePath = join(stagingDir(), "terminals.json");
    const before = setup({ statePath });
    const info = before.manager.create({ launch: launch() });
    before.manager.remove(info.id);
    expect(setup({ statePath }).manager.list()).toEqual([]);
  });

  test("an unreadable state file starts empty", () => {
    const statePath = join(stagingDir(), "terminals.json");
    writeFileSync(statePath, "{not json");
    expect(setup({ statePath }).manager.list()).toEqual([]);
  });
});
