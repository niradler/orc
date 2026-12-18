/**
 * Self-contained presentation fixture. Uses real ORC routes and an in-memory
 * database, with no configured agent, shell execution or production data.
 */
import assert from "node:assert/strict";
import { req, setupTestApp, teardownTestApp } from "../packages/api/src/__tests__/helpers";
import { type BuddyTransport, runBridge } from "../packages/buddy/src/bridge";
import { createBuddyApi } from "../packages/buddy/src/orc";
import { LineDecoder } from "../packages/buddy/src/protocol";
import { openSerialTransport } from "../packages/buddy/src/transports/serial";

const port = process.argv[2];
if (!port)
  throw Error("Specify a USB port, --check, or use radio.py --bridge bun scripts/buddy-demo.ts");
const check = port === "--check";
const stdio = port === "buddy" && process.argv[3] === "--stdio";
const app = setupTestApp();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: (r) => app.fetch(r),
});
const baseUrl = `http://127.0.0.1:${server.port}`;
const api = createBuddyApi({ baseUrl, secret: process.env.ORC_API_SECRET });
const decoder = new LineDecoder();
let deliver: (v: unknown) => void = () => {};
const stream: BuddyTransport = {
  label: check ? "check" : "wireless demo",
  onMessage(fn) {
    deliver = fn;
    if (stdio) {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        for (const value of decoder.push(String(chunk))) fn(value);
      });
    }
  },
  onClose(fn) {
    if (stdio) process.stdin.once("end", fn);
  },
  send(line) {
    if (stdio) process.stdout.write(line);
  },
  close() {
    if (stdio) process.stdin.pause();
  },
};
async function create(kind: "approval" | "question") {
  const body =
    kind === "approval"
      ? {
          title: "Demo tests",
          prompt: "Run tests?",
          action: { tool: "Bash", input: { command: "bun test" }, cwd: "/demo", host: "local" },
        }
      : { title: "Demo theme", prompt: "Pick a colour", choices: ["Ocean", "Mint"] };
  const res = await req(app, "POST", "/human-requests", {
    kind,
    ...body,
    origin: { backend: "codex", session_id: "demo", request_id: crypto.randomUUID() },
    deliver_to_session: false,
  });
  assert.equal(res.status, 200);
  return (await res.json()).id as string;
}
let bridge: Awaited<ReturnType<typeof runBridge>> | undefined;
try {
  assert.equal((await fetch(`${baseUrl}/api/human-requests`)).status, 401);
  const approval = await create("approval");
  const question = await create("question");
  const transport = check || stdio ? stream : await openSerialTransport(port);
  bridge = await runBridge({ api, transport, log: console.error, keepaliveMs: 4000 });
  const snapshot = bridge.snapshot();
  assert(
    snapshot && snapshot.needs_you.length === 2 && snapshot.needs_you.every((r) => r.actionable),
  );
  console.error("DEMO • Review the inbox. No commands will run.");
  if (check) {
    deliver({ cmd: "respond", id: approval, decision: "deny" });
    deliver({ cmd: "answer", id: question, choice: "Mint" });
  }
  const pending = new Set([approval, question]);
  const start = Date.now();
  let stopped = false;
  process.once("SIGINT", () => {
    stopped = true;
  });
  void bridge.done.then(() => {
    stopped = true;
  });
  while (!stopped && pending.size) {
    if (check && Date.now() - start > 5000) throw Error("Timed out waiting for ORC");
    await Bun.sleep(250);
    for (const id of pending) {
      const row = await (await req(app, "GET", `/human-requests/${id}`)).json();
      if (row.status !== "answered") continue;
      if (check)
        assert.deepEqual(
          row.response,
          id === approval
            ? { kind: "approval", approved: false }
            : { kind: "question", answer: "Mint" },
        );
      console.error("Recorded in demo database", row.response);
      pending.delete(id);
    }
  }
  if (!pending.size) console.error("Demo complete.");
  if (!check && !stopped) await Bun.sleep(5000);
} finally {
  await bridge?.stop();
  server.stop(true);
  teardownTestApp();
}
process.exit(0);
