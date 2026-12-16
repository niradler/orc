import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerFailureMessage, safeProviderCode } from "./providers/base.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("provider diagnostics accept only known codes and never raw errors or credentials", () => {
  expect(safeProviderCode("Channel provider: network_or_timeout")).toBe("network_or_timeout");
  expect(safeProviderCode("http_409_code_409")).toBe("http_409_code_409");
  expect(safeProviderCode("session_expired: Slack rejected this session")).toBe("session_expired");
  for (const value of [
    "https://api.telegram.org/botPRIVATE/getUpdates",
    "PRIVATE",
    "private_token",
    "x".repeat(10000),
  ])
    expect(safeProviderCode(value)).toBe("provider_failure");
});

test("provider failures show what the provider rejected instead of internal codes", () => {
  expect(providerFailureMessage("telegram", "http_401_code_401")).toContain(
    "Telegram rejected the bot token",
  );
  expect(providerFailureMessage("telegram", "http_404_code_404")).toContain(
    "Telegram rejected the bot token",
  );
  expect(providerFailureMessage("github", "http_401_code_0")).toContain(
    "GitHub rejected the token",
  );
  expect(providerFailureMessage("slack", "invalid_auth")).toContain("Slack rejected the bot token");
  expect(providerFailureMessage("slack-user", "session_expired: raw detail")).toContain(
    "Slack rejected this user session",
  );
  expect(providerFailureMessage("slack", "workspace_mismatch: raw detail")).toContain(
    "different workspaces",
  );
  expect(providerFailureMessage("telegram", "http_500_code_500")).not.toMatch(/http_|code_/);
});

test("polling failure and recovery persist safe JSON log entries without repeating every poll", () => {
  const home = mkdtempSync(join(tmpdir(), "orc-channel-diagnostics-"));
  tempDirs.push(home);
  const program = `
    import { Database } from 'bun:sqlite';
    import { ChannelService } from ${JSON.stringify(new URL("./service.ts", import.meta.url).href)};
    import { ChannelStore } from '@orcai/db/channels';
    let report;
    const service = new ChannelService(new ChannelStore(new Database(':memory:')), () => ({
      identity: async () => ({id:'bot',name:'bot'}), send: async () => '1', edit: async () => {},
      start: async (_receive, failed) => { report=failed; }, stop: async () => {},
    }));
    await service.save({id:'diagnostics',name:'diagnostics',provider:'telegram',enabled:true,credentials:{token:'PRIVATE'}});
    report('Channel provider: network_or_timeout');
    report('Channel provider: network_or_timeout');
    if(service.list()[0].status!=='error')throw Error('Failure status missing');
    report('');
    if(service.list()[0].status!=='ready')throw Error('Recovery status missing');
    report('');
    report('https://api.telegram.org/botPRIVATE/getUpdates');
    report('');
    await service.stop();
  `;
  const result = Bun.spawnSync([process.execPath, "-e", program], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ORC_HOME: join(home, ".orc"),
      ORC_LOG_DIR: home,
      ORC_LOG_FILE: "1",
      ORC_LOG_LEVEL: "info",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  });
  expect(result.exitCode).toBe(0);
  const raw = readFileSync(join(home, "logs", "orc.log"), "utf8");
  expect(raw).not.toContain("PRIVATE");
  expect(raw).not.toContain("https:");
  const records = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failures = records.filter((row) => row.msg === "Channel transport failed");
  const recoveries = records.filter((row) => row.msg === "Channel transport recovered");
  expect(failures).toHaveLength(2);
  expect(recoveries).toHaveLength(2);
  expect(JSON.parse(failures[0].data)).toMatchObject({
    connection: "diagnostics",
    provider: "telegram",
    operation: "listen",
    code: "network_or_timeout",
  });
  expect(JSON.parse(recoveries[0].data)).toMatchObject({ code: "network_or_timeout", failures: 2 });
  expect(failures[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(JSON.parse(failures[1].data).code).toBe("provider_failure");
});
