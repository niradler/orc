interface RetiredTool {
  replacement: string;
  usage: string;
  /** First version that may delete this entry. */
  removeIn: string;
}

const removeIn = "0.2.0";

/** Old tool names that now return an error naming their replacement. They never run. */
export const retiredTools: Readonly<Record<string, RetiredTool>> = {
  kb_evidence: { replacement: "kb_search", usage: "{query, token_budget: 6000}", removeIn },
  kb_add_url: { replacement: "kb_write", usage: "{kb_id, url}", removeIn },
  kb_move: {
    replacement: "kb_document",
    usage: '{action: "move", source_kb_id, destination_kb_id, document_ids}',
    removeIn,
  },
  kb_maintenance: {
    replacement: "kb_manage",
    usage: '{action: "maintenance", kb_id}',
    removeIn,
  },
  kb_documents: { replacement: "kb_list", usage: "{kb_id, folder?, label?}", removeIn },
  flow_inspect: { replacement: "flow_status", usage: "{run_id}", removeIn },
  flow_runs: {
    replacement: "flow_status",
    usage: "{saved_runs: true, project?, task?, flow_id?}",
    removeIn,
  },
  flow_draft: { replacement: "flow_preview", usage: "{draft_id}", removeIn },
  flow_simulate: {
    replacement: "flow_preview",
    usage: "{draft_id, outcomes, input?}",
    removeIn,
  },
  flow_catalog: {
    replacement: "flow_list",
    usage: '{catalog: "saved" | "templates", project?}',
    removeIn,
  },
  agent_create: { replacement: "agent_update", usage: "{id, content}", removeIn },
  agent_package_import: {
    replacement: "agent_package_update",
    usage: "{name, content, files, format?} without expected_revision",
    removeIn,
  },
  agent_package_list: { replacement: "agent_list", usage: "{packages: true}", removeIn },
  agent_package_read: { replacement: "agent_read", usage: "{package, ref?}", removeIn },
  agent_package_delete: {
    replacement: "agent_delete",
    usage: "{package, expected_revision}",
    removeIn,
  },
  skill_history: { replacement: "skill_read", usage: "{name, history: true}", removeIn },
  skill_revert: {
    replacement: "skill_update",
    usage: "{skill_name, change_id, expected_change_id, reason}",
    removeIn,
  },
  skill_file_write: {
    replacement: "skill_update",
    usage: "{skill_name, path, content, expected_content, reason}",
    removeIn,
  },
  preview_open_url: { replacement: "preview_open", usage: "{url}", removeIn },
  preview_open_file: { replacement: "preview_open", usage: "{path}", removeIn },
  preview_browser_snapshot: {
    replacement: "preview_read",
    usage: '{format: "text", selector?}',
    removeIn,
  },
  preview_browser_screenshot: {
    replacement: "preview_read",
    usage: '{format: "screenshot"}',
    removeIn,
  },
  preview_clients: { replacement: "preview_status", usage: "{session_id?}", removeIn },
  preview_request_get: { replacement: "preview_status", usage: "{id}", removeIn },
  memory_history: { replacement: "memory_read", usage: "{name, history: true}", removeIn },
  memory_revert: {
    replacement: "memory_update",
    usage: "{name, revert: {change_id, expected_change_id, reason}}",
    removeIn,
  },
  task_batch_create: { replacement: "task_create", usage: "{tasks: [...]}", removeIn },
  task_link: {
    replacement: "task_update",
    usage:
      '{id, link: {action: "list" | "add" | "remove", to_task_id?, link_type?, link_id?, target?}}',
    removeIn,
  },
  job_create: { replacement: "job_save", usage: "the same fields, without job", removeIn },
  job_update: { replacement: "job_save", usage: "{job, ...changed fields}", removeIn },
  job_list: { replacement: "job_status", usage: "{project?, limit?} without run_id", removeIn },
  human_request_acknowledge: {
    replacement: "human_request_update",
    usage: '{action: "acknowledge", id, version}',
    removeIn,
  },
  human_request_snooze: {
    replacement: "human_request_update",
    usage: '{action: "snooze", id, version, until | after_seconds}',
    removeIn,
  },
  human_request_unsnooze: {
    replacement: "human_request_update",
    usage: '{action: "unsnooze", id}',
    removeIn,
  },
  channel_targets: { replacement: "channel_list", usage: "{connection}", removeIn },
  channel_message_get: { replacement: "channel_list", usage: "{message_id}", removeIn },
  channel_message_update: {
    replacement: "channel_send",
    usage: "{message_id, ...new content}",
    removeIn,
  },
  proxy_create: { replacement: "proxy", usage: '{action: "create", port, mode}', removeIn },
  proxy_list: { replacement: "proxy", usage: '{action: "list"}', removeIn },
  proxy_stop: { replacement: "proxy", usage: '{action: "stop", id}', removeIn },
  digest_complete: {
    replacement: "kb_digest",
    usage: '{action: "complete", token, outcome, note}',
    removeIn,
  },
};

export function retiredToolMessage(name: string): string | undefined {
  if (!Object.hasOwn(retiredTools, name)) return;
  const tool = retiredTools[name];
  if (tool)
    return `${name} was replaced by ${tool.replacement}. Nothing ran. Call ${tool.replacement} with ${tool.usage}.`;
}
