export type { AcpEffortChoice } from "./acp.js";
export {
  ACPX_MISSING_MESSAGE,
  type AcpxResolution,
  acpxMissingMessage,
  resolveAcpx,
  resolveAcpxCli,
} from "./acpx.js";
export { chatBackendFor, UNKNOWN_CAPABILITIES } from "./capabilities.js";
export { hostClaudeLoggedIn } from "./claude-sdk.js";
export { agentEventSize, boundAgentEvent } from "./io.js";
export {
  type AgentModel,
  discoverAgentCommands,
  discoverAgentModels,
  discoverOpenCodeEffortChoices,
} from "./models.js";
export { peerRpc, readPeerResponse } from "./peer-rpc.js";
export { type BackendProbe, probeBackend, probeBackends } from "./probe.js";
export { redactToolInput } from "./provider-session.js";
export {
  backendSupportsIsolation,
  backendSupportsToolAllowlist,
  createBackend,
  hasBackend,
  listRegisteredBackends,
  registerBackend,
  toolAllowlistBackends,
} from "./registry.js";
export { type RuleGap, sessionRules } from "./rules.js";
export {
  openAgentSession,
  pickUsableBackend,
  resolveToolAllowlistSupport,
} from "./session-factory.js";
export type {
  AgentBackend,
  AgentBackendName,
  AgentEvent,
  AgentGoalUpdate,
  AgentSession,
  AgentUnexpectedExit,
  BackendDescription,
  BackendKind,
  ImageAttachment,
  LivePermissionMode,
  PermissionResult,
  PromptCacheObservation,
  SessionOpts,
} from "./types.js";
export {
  NativeSessionUnavailableError,
  permissionModeAllows,
  SteerNotConsumedError,
} from "./types.js";

// Registration order matters: `claude` is the in-process SDK backend, and
// claude-cli / codex-cli register under their own names so they are selectable
// and probeable instead of dead code. `codex` (no suffix) stays an acpx agent
// identifier, which is the path that works without a native codex install.
import "./claude-sdk.js";
import "./claude.js";
import "./acpx.js";
import "./acp.js";
import "./pi.js";
import "./codex.js";
import "./a2a.js";
import "./agentapi.js";

export { beginManagerTurn, buildOrcMcpServer, verifiedManager } from "./orc-mcp.js";
export { supervise } from "./supervisor.js";
