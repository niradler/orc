import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  dropInheritedClaudeSession,
  localClaudeStarter,
  REMOTE_CLAUDE_STARTER,
  starterFromEnvironment,
  starterFromRemote,
} from "../claude-starter.js";

const STARTER = "0a1b2c3d-1111-4111-8111-abcdefabcdef";
const session = `CLAUDE_CODE_SESSION_ID=${STARTER}`;
const child = "CLAUDE_CODE_CHILD_SESSION=1";

function readStarter(entries: string[], encoding: "utf8" | "utf16le" = "utf8") {
  return starterFromEnvironment({
    block: Buffer.from(entries.map((entry) => `${entry}\0`).join(""), encoding),
    encoding,
  });
}

async function startTime(pid: number): Promise<string> {
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  }
  const query = Bun.spawn(
    ["powershell", "-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],
    { stdout: "pipe" },
  );
  return (await new Response(query.stdout).text()).trim();
}

function spawnChild() {
  return Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: STARTER,
      CLAUDE_CODE_CHILD_SESSION: "1",
      FIXTURE_TOKEN: "must-not-appear",
    },
    windowsHide: true,
  });
}

describe("Claude starter evidence", () => {
  test.each(["utf8", "utf16le"] as const)("should read the starter from a %s block", (encoding) => {
    expect(readStarter([session, "PATH=/bin", child], encoding)).toBe(STARTER);
    expect(readStarter(["PATH=/bin", child, session], encoding)).toBe(STARTER);
  });

  test("should ignore sessions that are not marked as children", () => {
    expect(readStarter([session])).toBeUndefined();
    expect(readStarter([session, "CLAUDE_CODE_CHILD_SESSION=0"])).toBeUndefined();
    expect(readStarter([child])).toBeUndefined();
  });

  test("should reject look-alike names and malformed ids", () => {
    expect(readStarter([`MY_${session}`, child])).toBeUndefined();
    expect(readStarter(["CLAUDE_CODE_SESSION_ID=not-a-session", child])).toBeUndefined();
    expect(readStarter([`${session}-and-more`, child])).toBeUndefined();
  });

  test("should parse filtered remote output", () => {
    expect(starterFromRemote(`${session}\n${child}\n`)).toBe(STARTER);
    expect(starterFromRemote("")).toBeUndefined();
  });

  test("should drop only the inherited session variables", () => {
    const environment = {
      PATH: "/bin",
      CLAUDE_CODE_SESSION_ID: STARTER,
      CLAUDE_CODE_CHILD_SESSION: "1",
    };
    dropInheritedClaudeSession(environment);
    expect(environment as Record<string, string>).toEqual({ PATH: "/bin" });
  });

  test.if(process.platform === "linux" || process.platform === "win32")(
    "should read a live process only when its start time matches",
    async () => {
      const proc = spawnChild();
      try {
        const startedAt = await startTime(proc.pid);
        expect(startedAt).toMatch(/^\d+$/);
        expect(localClaudeStarter(proc.pid, startedAt)).toBe(STARTER);
        expect(localClaudeStarter(proc.pid, `${startedAt}1`)).toBeUndefined();
      } finally {
        proc.kill();
        await proc.exited;
      }
      expect(localClaudeStarter(proc.pid, "1")).toBeUndefined();
    },
    20_000,
  );

  test.if(process.platform === "linux")(
    "should return only the two variables from a remote host",
    async () => {
      const proc = spawnChild();
      try {
        const run = async (startedAt: string) => {
          const probe = Bun.spawn(
            ["sh", "-c", REMOTE_CLAUDE_STARTER, "orc", String(proc.pid), startedAt],
            { stdout: "pipe" },
          );
          return new Response(probe.stdout).text();
        };
        const output = await run(await startTime(proc.pid));
        expect(output.trim().split("\n").sort()).toEqual([child, session]);
        expect(starterFromRemote(output)).toBe(STARTER);
        expect(await run("1")).toBe("");
      } finally {
        proc.kill();
        await proc.exited;
      }
    },
  );
});
