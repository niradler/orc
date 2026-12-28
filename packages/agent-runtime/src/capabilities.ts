import { chatRuntimeFor } from "@orcai/core/coding-agents";
import { loadConfig } from "@orcai/core/config";
import type { AgentCapabilities } from "@orcai/core/types";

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

export const CURSOR_CAPABILITIES: AgentCapabilities = Object.freeze<AgentCapabilities>({
  ...ACP_CAPABILITIES,
  permissionModes: ["default", "plan"],
  resume: true,
  modelSelection: true,
  images: true,
  questions: true,
  mcp: true,
  subagents: true,
});

export function chatBackendFor(agent: string): string {
  return loadConfig().agent_loop.acp_commands?.[agent] ? "acp" : chatRuntimeFor(agent);
}

export function claudeToolInventory(
  tools: readonly string[],
  servers: readonly { name: string; status: string }[],
): NonNullable<AgentCapabilities["tools"]> {
  const mcp: { name: string; status?: string; tools: string[] }[] = servers
    .slice(0, 100)
    .map((server) => ({
      name: server.name.slice(0, 200),
      status: server.status.slice(0, 60),
      tools: [],
    }));
  const builtin: string[] = [];
  for (const tool of tools) {
    const parts = tool.split("__");
    if (parts[0] !== "mcp" || parts.length < 3) {
      if (builtin.length < 500) builtin.push(tool.slice(0, 200));
      continue;
    }
    const prefix = (name: string) => `mcp__${name.replace(/[^A-Za-z0-9_-]/g, "_")}__`;
    const server = mcp
      .filter((entry) => tool.startsWith(prefix(entry.name)))
      .sort((a, b) => b.name.length - a.name.length)[0];
    const owner = server ?? { name: (parts[1] ?? "").slice(0, 200), tools: [] };
    if (!server && mcp.length < 100) mcp.push(owner);
    if (owner.tools.length < 500)
      owner.tools.push(tool.slice(prefix(owner.name).length).slice(0, 200));
  }
  return { builtin, mcp };
}
