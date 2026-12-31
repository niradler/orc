import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppSession } from "../codex-app";
import { type AgentEvent, NativeSessionUnavailableError, type SessionOpts } from "../types";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories)
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

type Mode =
  | "complete"
  | "blocked"
  | "hold"
  | "missing"
  | "unsupported"
  | "disabled"
  | "fixed-mode"
  | "late";

function fixture(mode: Mode, opts: Partial<SessionOpts> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "orc-codex-goal-"));
  directories.push(cwd);
  const script = join(cwd, "app.ts");
  const log = join(cwd, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    script,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)};
const emit = value => console.log(JSON.stringify(value));
const notify = (method, params) => emit({method, params: {threadId:'native-fixture', ...params}});
let turn = 0; let goal;
const start = () => { turn++; notify('turn/started',{turn:{id:'turn-'+turn}}); };
const text = () => notify('item/agentMessage/delta',{turnId:'turn-'+turn,delta:'part '+turn+'. '});
const end = status => notify('turn/completed',{turn:{id:'turn-'+turn,status}});
for await (const line of createInterface({input:process.stdin})) {
 const msg = JSON.parse(line);
 if (!msg.method) continue;
 appendFileSync(${JSON.stringify(log)}, msg.method + (msg.params?.status ? ':' + msg.params.status : '') + (msg.params?.sandboxPolicy ? ':' + msg.params.sandboxPolicy.type : '') + '\\n');
 const ok = result => emit({id:msg.id,result});
 if (msg.method === 'initialize') ok({});
 else if (msg.method === 'config/read') ok({config:{}});
 else if (msg.method === 'model/list') ok({data:[{model:'m',isDefault:true}]});
 else if (mode === 'missing' && msg.id !== undefined)
   emit({id:msg.id,error:{message:'thread not found: native-fixture'}});
 else if (['thread/start','thread/resume','thread/fork'].includes(msg.method))
   ok({thread:{id:'native-fixture'},model:'m'});
 else if (mode === 'unsupported' && msg.method.startsWith('thread/goal/'))
   emit({id:msg.id,error:{message:'Invalid request: unknown variant \`'+msg.method+'\`, expected one of'}});
 else if (mode === 'disabled' && msg.method.startsWith('thread/goal/'))
   emit({id:msg.id,error:{message:'goals feature is disabled'}});
 else if (mode === 'fixed-mode' && msg.method === 'thread/settings/update')
   emit({id:msg.id,error:{message:'Invalid request: unknown variant'}});
 else if (msg.method === 'thread/goal/clear') { goal = undefined; ok({}); }
 else if (msg.method === 'thread/goal/set') {
   goal = msg.params.status; ok({});
   if (mode === 'fixed-mode' && goal === 'paused') notify('thread/goal/updated',{goal:{status:'active'}});
   notify('thread/goal/updated',{goal:{status:goal}});
   if (goal !== 'active' || mode === 'hold' || mode === 'fixed-mode') continue;
   if (mode === 'late') { end('failed'); await Bun.sleep(30); start(); continue; }
   text(); end('completed');
   await Bun.sleep(30);
   start(); text();
   notify('thread/goal/updated',{goal:{status:mode}});
   end('completed');
 }
 else if (msg.method === 'turn/start') {
   turn++; ok({turn:{id:'turn-'+turn}});
   if (!msg.params.input?.some(i => i.text?.includes('GOAL'))) { text(); end('completed'); }
 }
 else if (msg.method === 'turn/interrupt') {
   ok({}); notify('thread/goal/updated',{goal:{status:'active'}}); end('interrupted');
 }
 else if (msg.id !== undefined) ok({});
}
`,
  );
  const session = new CodexAppSession(
    { cwd, orcMcp: false, ...opts },
    { kind: "local" },
    async () => [process.execPath, script],
  );
  const calls = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((call) => call.startsWith("thread/") || call.startsWith("turn/"));
  return { session, calls };
}

async function drain(session: CodexAppSession, onEvent?: (event: AgentEvent) => void) {
  const events: AgentEvent[] = [];
  for await (const event of session.events()) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}
const goals = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "goal" ? [event.data.status] : []));
const results = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "result" ? [event.data.outcome] : []));

test.each(["complete", "blocked"] as const)(
  "keeps one reply open across native goal turns until %s",
  async (mode) => {
    const { session, calls } = fixture(mode);
    try {
      session.setGoal("GOAL");
      await session.send("GOAL");
      const events = await drain(session);
      expect(goals(events)).toEqual([mode]);
      expect(results(events)).toEqual(["completed"]);
      const text = events.flatMap((event) => (event.type === "text" ? [event.data] : [])).join("");
      expect(text).toContain("part 1.");
      expect(text).toContain("part 2.");
      expect(calls()).toEqual(["thread/start", "turn/start", "thread/goal/set:active"]);
    } finally {
      await session.close();
    }
  },
);

test("pauses the native goal before interrupting and ignores a late active update", async () => {
  const { session, calls } = fixture("hold");
  try {
    session.setGoal("GOAL");
    await session.send("GOAL");
    const reading = drain(session);
    await session.interrupt();
    const events = await reading;
    expect(goals(events)).toEqual(["paused"]);
    expect(results(events)).toEqual(["stopped"]);
    const seen = calls();
    expect(seen.indexOf("thread/goal/set:paused")).toBeGreaterThan(-1);
    expect(seen.indexOf("thread/goal/set:paused")).toBeLessThan(seen.indexOf("turn/interrupt"));
  } finally {
    await session.close();
  }
});

test("a permission change reaches the turns Codex starts for a goal", async () => {
  const { session, calls } = fixture("hold", { permissionMode: "acceptEdits" });
  try {
    session.setGoal("GOAL");
    await session.send("GOAL");
    const reading = drain(session);
    session.setPermissionMode("default");
    await Bun.sleep(100);
    expect(calls()).toContain("thread/settings/update:readOnly");
    expect(calls()).not.toContain("thread/goal/set:paused");
    await session.interrupt();
    await reading;
  } finally {
    await session.close();
  }
});

test.each(["during setup", "while working"])(
  "pauses the goal when Codex refuses a permission change %s",
  async (moment) => {
    const { session, calls } = fixture("fixed-mode", { permissionMode: "acceptEdits" });
    try {
      session.setGoal("GOAL");
      const sending = session.send("GOAL");
      if (moment === "during setup")
        while (!calls().some((call) => call.startsWith("turn/start"))) await Bun.sleep(1);
      else await sending;
      session.setPermissionMode("default");
      await sending;
      const reading = drain(session);
      await Bun.sleep(100);
      expect(
        calls()
          .filter((call) => call.startsWith("thread/goal/set"))
          .at(-1),
      ).toBe("thread/goal/set:paused");
      await session.interrupt();
      expect(goals(await reading)).toEqual(["paused"]);
    } finally {
      await session.close();
    }
  },
);

test("clears a saved goal before resuming its thread", async () => {
  const { session, calls } = fixture("complete", { runtimeSessionId: "native-fixture" });
  try {
    session.setGoal(null);
    await session.send("hello");
    const events = await drain(session);
    expect(goals(events)).toEqual([]);
    expect(calls()).toEqual(["thread/goal/clear", "thread/resume", "turn/start"]);
  } finally {
    await session.close();
  }
});

test("reports a missing thread so the chat can recover", async () => {
  const { session } = fixture("missing", { runtimeSessionId: "native-fixture" });
  try {
    session.setGoal("GOAL");
    const error = await session.send("GOAL").then(
      () => undefined,
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(NativeSessionUnavailableError);
  } finally {
    await session.close();
  }
});

test("explains when Codex cannot set a goal", async () => {
  const { session } = fixture("unsupported");
  try {
    session.setGoal("GOAL");
    const outcome = await session
      .send("GOAL")
      .then(() => drain(session))
      .then((events) => JSON.stringify(events), String);
    expect(outcome).toContain("Codex could not update its goal");
  } finally {
    await session.close();
  }
});

test.each(["unsupported", "disabled"] as const)(
  "a Codex with goals %s still takes messages after a goal is refused",
  async (mode) => {
    const { session, calls } = fixture(mode, { runtimeSessionId: "native-fixture" });
    try {
      session.setGoal(null);
      await session.send("ordinary message");
      expect((await drain(session)).map((event) => event.type)).not.toContain("error");
      expect(calls()).toEqual(["thread/goal/clear", "thread/resume", "turn/start"]);
    } finally {
      await session.close();
    }
  },
);

test("stops a goal turn that starts after the reply has ended", async () => {
  const { session, calls } = fixture("late");
  try {
    session.setGoal("GOAL");
    await session.send("GOAL");
    expect(goals(await drain(session))).toEqual(["paused"]);
    for (let i = 0; i < 100 && !calls().includes("turn/interrupt"); i++) await Bun.sleep(20);
    expect(calls()).toContain("turn/interrupt");
  } finally {
    await session.close();
  }
});
