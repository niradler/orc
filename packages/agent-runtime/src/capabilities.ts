import { chatRuntimeFor } from "@orc/core/coding-agents";
import { loadConfig } from "@orc/core/config";
import type { AgentCapabilities } from "@orc/core/types";

export const UNKNOWN_CAPABILITIES: AgentCapabilities = Object.freeze({
  version: 1,
  source: "unknown",
  resume: false,
  modelSelection: false,
  images: false,
  toolOutput: false,
  approvals: false,
  questions: false,
  livePermissions: false,
  interrupt: false,
  steering: false,
  mcp: false,
  fork: false,
  rollback: false,
});
export const ACPX_CAPABILITIES: AgentCapabilities = Object.freeze({
  ...UNKNOWN_CAPABILITIES,
  source: "adapter",
  resume: true,
  modelSelection: true,
  toolOutput: true,
  mcp: true,
});
export const CLAUDE_CAPABILITIES: AgentCapabilities = Object.freeze<AgentCapabilities>({
  ...ACPX_CAPABILITIES,
  images: true,
  approvals: true,
  questions: true,
  livePermissions: true,
  permissionModes: ["default", "plan", "acceptEdits", "auto", "bypassPermissions"],
  interrupt: true,
  steering: true,
  // Both the Claude SDK (forkSession) and the CLI (--fork-session) fork natively.
  fork: true,
  subagents: true,
  approvalFeedback: true,
});
export const CODEX_CAPABILITIES: AgentCapabilities = Object.freeze<AgentCapabilities>({
  ...CLAUDE_CAPABILITIES,
  permissionModes: ["default", "plan", "acceptEdits", "auto", "bypassPermissions"],
  permissionLabels: {
    default: { label: "Read only", description: "Asks before edits and commands" },
    acceptEdits: { label: "Auto", description: "Workspace only, asks outside" },
    auto: { label: "Auto-review", description: "Workspace only, reviewer decides" },
    bypassPermissions: { label: "Full access", description: "No sandbox, never asks" },
  },
  interrupt: true,
  steering: true,
});
export const CODEX_EXEC_CAPABILITIES: AgentCapabilities = Object.freeze({
  ...ACPX_CAPABILITIES,
});
export const ACP_CAPABILITIES: AgentCapabilities = Object.freeze({
  ...UNKNOWN_CAPABILITIES,
  source: "adapter",
  toolOutput: true,
  approvals: true,
  interrupt: true,
  approvalFeedback: true,
});
/** What `opencode acp` advertises; re-negotiated from the live handshake on every session. */
export const OPENCODE_CAPABILITIES: AgentCapabilities = Object.freeze<AgentCapabilities>({
  ...ACP_CAPABILITIES,
  permissionModes: ["default", "plan"],
  resume: true,
  modelSelection: true,
  images: true,
  mcp: true,
  // OpenCode accepts steering: 2.x through the `_session/steering` extension,
  // 1.x as a second session/prompt during a turn (verified against 1.19.5 over
  // `opencode acp`). steer() downgrades per session if an agent rejects one.
  steering: true,
  subagents: true,
});

/**
 * What `cursor-agent acp` advertises; re-negotiated from the live handshake on
 * every session. Verified against cursor-agent 2026.11.22-e9042b2: loadSession,
 * image prompts, HTTP MCP (initialize, tools/list and tools/call all reached
 * ORC's server), session/request_permission with once/always/reject options, and
 * agent/plan/ask modes.
 *
 * Deliberately false: no session/fork or session/delete; no mid-turn steering
 * (a second session/prompt is accepted but runs as its own turn, so ORC queues
 * instead); no live permission-mode switch; no child-session updates. Questions
 * stay false because Cursor asks through its own `cursor/ask_question` extension
 * and falls back to permission options, never a form elicitation ORC could render.
 */
export const CURSOR_CAPABILITIES: AgentCapabilities = Object.freeze<AgentCapabilities>({
  ...ACP_CAPABILITIES,
  permissionModes: ["default", "plan"],
  resume: true,
  modelSelection: true,
  images: true,
  mcp: true,
});

export function chatBackendFor(agent: string): string {
  return loadConfig().agent_loop.acp_commands?.[agent] ? "acp" : chatRuntimeFor(agent);
}
