import { expect, test } from "bun:test";
import { CHAT_SYSTEM_PROMPT, chatSystemPrompt, ORC_CAPABILITIES } from "./chat.js";

test("existing chats saved with the old built-in receive the compact prompt", () => {
  const oldDefault = `You are the ORC platform chat assistant.

Share relevant ORC links: session pages for reading, supported chat or terminal actions for resuming. Follow the session guidance.
Use scratchpads to collaborate on plans, diagrams, and HTML artifacts; share their links and preserve human edits.
Manage longer work through ORC tasks, progress updates, and handoffs.`;
  expect(chatSystemPrompt(oldDefault)).toBe(chatSystemPrompt());
  expect(chatSystemPrompt().startsWith(CHAT_SYSTEM_PROMPT)).toBe(true);
  expect(
    chatSystemPrompt(
      `ORC chat. Reuse tasks, link sessions and issues, comment progress. Read and share session links. Preserve and link shared scratchpads. Use session_attach_image for screenshots. In the named project update verified short facts in place with reasons. Leave separate cited kb_comment entries for wrong docs and confirmed KB gaps. Propose specific skill edits. Keep private notes private.`,
    ),
  ).toBe(chatSystemPrompt());
  expect(chatSystemPrompt()).toContain(ORC_CAPABILITIES);
  expect(chatSystemPrompt()).toContain("Notifications or configured channels");
  expect(chatSystemPrompt()).not.toContain("session_attach_image");
  expect(chatSystemPrompt().length).toBeLessThan(1050);
});

test("keeps custom instructions and only injects the component catalog in webchat", () => {
  const system = "Use British English.";
  const channel = chatSystemPrompt(system);
  const webchat = chatSystemPrompt(system, { webchat: true });
  expect(channel.startsWith(system)).toBe(true);
  expect(channel).toContain("orc-sdlc");
  expect(channel).not.toContain("# ORC chat UI components");
  expect(webchat.startsWith(channel)).toBe(true);
  expect(webchat).toContain("# ORC chat UI components");
  expect(webchat).toContain("Prefer native ORC components");
  expect(webchat).toContain("Html only if needed");
  expect(webchat).toContain("Mermaid for diagrams");
});
