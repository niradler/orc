import { expect, test } from "bun:test";
import {
  agentForSessionBackend,
  canonicalAgentId,
  chatRuntimeFor,
  DEFAULT_ENABLED_AGENTS,
  enabledAgents,
  supportsModelDiscovery,
  usesDirectAcp,
} from "./coding-agents";

test("should default to the built-in agents and drop invalid or duplicate ids", () => {
  expect(DEFAULT_ENABLED_AGENTS).toContain("opencode");
  expect(DEFAULT_ENABLED_AGENTS).not.toContain("copilot");
  expect(enabledAgents(undefined)).toEqual([...DEFAULT_ENABLED_AGENTS]);
  expect(enabledAgents([])).toEqual([]);
  expect(enabledAgents(["opencode", "opencode", "Bad Id", "qoder"])).toEqual(["opencode", "qoder"]);
});

test("should keep native runtimes for Claude and Codex, direct ACP for OpenCode and Cursor, acpx otherwise", () => {
  expect(chatRuntimeFor("claude")).toBe("claude");
  expect(chatRuntimeFor("codex")).toBe("codex-cli");
  expect(chatRuntimeFor("cursor")).toBe("cursor");
  expect(chatRuntimeFor("copilot")).toBe("acpx");
  expect(chatRuntimeFor("opencode")).toBe("opencode");
  expect(chatRuntimeFor("some-new-acp-agent")).toBe("acpx");
  expect(usesDirectAcp("cursor")).toBe(true);
  expect(usesDirectAcp("opencode")).toBe(true);
  expect(usesDirectAcp("gemini")).toBe(false);
});

test("should discover models only where a metadata handshake exists", () => {
  for (const agent of ["claude", "codex", "pi", "opencode", "cursor"])
    expect(supportsModelDiscovery(agent)).toBe(true);
  expect(supportsModelDiscovery("gemini")).toBe(false);
});

test("should map imported session backends to their agent", () => {
  expect(agentForSessionBackend("cursor-agent")?.id).toBe("cursor");
  expect(agentForSessionBackend("opencode")?.id).toBe("opencode");
  // The Cursor IDE's own backend stays unmapped: no CLI can resume its conversations.
  expect(agentForSessionBackend("cursor")).toBeUndefined();
});

test("should canonicalize backend and adapter aliases to their coding agent id", () => {
  expect(canonicalAgentId("codex-cli")).toBe("codex");
  expect(canonicalAgentId("claude-cli")).toBe("claude");
  expect(canonicalAgentId("claude-code")).toBe("claude");
  expect(canonicalAgentId("cursor-agent")).toBe("cursor");
  expect(canonicalAgentId("opencode")).toBe("opencode");
  expect(canonicalAgentId("custom-acp")).toBe("custom-acp");
});
