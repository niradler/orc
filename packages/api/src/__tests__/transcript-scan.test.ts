import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRuntime, LOCAL_HOST } from "@orcai/core/exec-host";
import { TranscriptScans } from "../sessions/transcript-scan";

const dir = mkdtempSync(join(tmpdir(), "orc-scan-"));
const runtime = hostRuntime(LOCAL_HOST);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function scans() {
  const seen: string[] = [];
  const scanner = new TranscriptScans(
    () => ({ lines: 0 }),
    (state: { lines: number }, line: string) => {
      state.lines += 1;
      seen.push(line);
    },
  );
  return { seen, scanner };
}

const stat = (path: string) => {
  const { size, mtimeMs } = statSync(path);
  return { size, mtimeMs };
};

test("should resume from the last complete line and read only appended bytes", async () => {
  const path = join(dir, "append.jsonl");
  const big = JSON.stringify({ text: "x".repeat(600 * 1024) });
  writeFileSync(path, `${big}\n{"n":1}\n{"n":`);
  const { seen, scanner } = scans();
  expect((await scanner.scan(runtime, path, stat(path))).lines).toBe(2);
  appendFileSync(path, `2}\n{"n":3}\n`);
  expect((await scanner.scan(runtime, path, stat(path))).lines).toBe(4);
  expect(seen.slice(1)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
});

test("should take a final line without a newline once it is complete JSON", async () => {
  const path = join(dir, "tail.jsonl");
  writeFileSync(path, `{"n":1}\n{"n":2}`);
  const { seen, scanner } = scans();
  await scanner.scan(runtime, path, stat(path));
  appendFileSync(path, `\n{"n":3}\n`);
  await scanner.scan(runtime, path, stat(path));
  expect(seen.filter(Boolean)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
});

test("should rescan a file rewritten in place", async () => {
  const path = join(dir, "rewrite.jsonl");
  writeFileSync(path, `{"a":1}\n`);
  const { seen, scanner } = scans();
  await scanner.scan(runtime, path, stat(path));
  writeFileSync(path, `{"b":1}\n{"b":2}\n`);
  const state = await scanner.scan(runtime, path, stat(path));
  expect(state.lines).toBe(2);
  expect(seen).toEqual(['{"a":1}', '{"b":1}', '{"b":2}']);
});
