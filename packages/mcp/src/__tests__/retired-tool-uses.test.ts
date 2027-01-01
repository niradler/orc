import { expect, test } from "bun:test";
import { matchToolRule, retiredToolUses } from "@orcai/core/retired-tool-uses";
import { retiredTools } from "../retired-tools.js";

test("rules cover every retired tool under its current replacement", () => {
  expect(retiredToolUses.map(({ old, now }) => [old, now]).sort()).toEqual(
    Object.entries(retiredTools)
      .map(([old, { replacement }]) => [old, replacement])
      .sort(),
  );
});

const uses: [old: string, now: string, input: Record<string, unknown>][] = [
  ["kb_evidence", "kb_search", { query: "x", token_budget: 500 }],
  ["kb_add_url", "kb_write", { url: "https://example.com" }],
  ["kb_move", "kb_document", { action: "move" }],
  ["kb_maintenance", "kb_manage", { action: "maintenance" }],
  ["kb_documents", "kb_list", { folder: "notes" }],
  ["flow_inspect", "flow_status", { run_id: "r" }],
  ["flow_runs", "flow_status", { saved_runs: true }],
  ["flow_draft", "flow_preview", { draft_id: "d" }],
  ["flow_simulate", "flow_preview", { draft_id: "d", outcomes: {} }],
  ["flow_catalog", "flow_list", { catalog: "templates" }],
  ["agent_create", "agent_update", { name: "a" }],
  ["agent_package_import", "agent_package_update", { name: "a" }],
  ["agent_package_list", "agent_list", { packages: true }],
  ["agent_package_read", "agent_read", { package: "a" }],
  ["agent_package_delete", "agent_delete", { package: "a" }],
  ["skill_history", "skill_read", { name: "s", history: true }],
  ["skill_revert", "skill_update", { name: "s", change_id: "c" }],
  ["skill_file_write", "skill_update", { name: "s", path: "scripts/a.py" }],
  ["preview_open_url", "preview_open", { url: "http://127.0.0.1" }],
  ["preview_open_file", "preview_open", { path: "a.html" }],
  ["preview_browser_snapshot", "preview_read", { format: "text" }],
  ["preview_browser_screenshot", "preview_read", { format: "screenshot" }],
  ["preview_clients", "preview_status", {}],
  ["preview_request_get", "preview_status", { id: "p" }],
  ["memory_history", "memory_read", { id: "m", history: true }],
  ["memory_revert", "memory_update", { id: "m", revert: { change_id: "c" } }],
  ["task_batch_create", "task_create", { tasks: [] }],
  ["task_link", "task_update", { id: "t", link: {} }],
  ["job_create", "job_save", { name: "j" }],
  ["job_update", "job_save", { job: "j" }],
  ["job_list", "job_status", {}],
  ["human_request_acknowledge", "human_request_update", { action: "acknowledge" }],
  ["human_request_snooze", "human_request_update", { action: "snooze" }],
  ["human_request_unsnooze", "human_request_update", { action: "unsnooze" }],
  ["channel_targets", "channel_list", { connection: "c" }],
  ["channel_message_get", "channel_list", { message_id: "m" }],
  ["channel_message_update", "channel_send", { message_id: "m" }],
  ["proxy_create", "proxy", { action: "create" }],
  ["proxy_list", "proxy", { action: "list" }],
  ["proxy_stop", "proxy", { action: "stop" }],
  ["digest_complete", "kb_digest", { action: "complete" }],
];

const names = (value: string) => ({
  match: "all" as const,
  conditions: [{ predicate: { field: "tool" as const, operator: "equals" as const, value } }],
});

test("the cases below cover every retired tool", () => {
  expect(uses.map(([old]) => old).sort()).toEqual(Object.keys(retiredTools).sort());
});

test.each(uses)("a rule on %s covers only its use of %s", (old, now, input) => {
  const rule = names(`mcp__orc__${old}`);
  expect(matchToolRule(rule, { tool: `mcp__orc__${now}`, input })).toEqual({ retired: old, now });
  const others = uses.filter(([name, tool]) => tool === now && name !== old);
  for (const [, , other] of others)
    expect(matchToolRule(rule, { tool: `mcp__orc__${now}`, input: other })).toBeUndefined();
  expect(matchToolRule(rule, { tool: `mcp__other__${now}`, input })).toBeUndefined();
});
