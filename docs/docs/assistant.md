# Ask Assistant

Open **Assistant** in the workspace header to manage work across projects. Use **Chat** when you want to work directly with a coding agent in a checkout.

## Find work that needs you

Name the project and the decision you need to make. Try this with your project name in place of `shop`.

> In shop, list tasks waiting for review. For each one, link the task, summarize the latest evidence and tell me what still needs a decision. Don’t change anything.

Follow a task link to check the evidence. If the list looks wrong, ask Assistant which project it checked.

## Delegate a focused investigation

> In shop, start a Codex session to trace where checkout rounds totals. Ask it for file paths and one failing example. No edits. Give me the session link.

Check the selected agent and project before approving any request. Opening the session lets you follow the investigation directly. For repeated work, [save a flow](./task-flows.md).

## Resume a conversation

Use **Session history** to reopen an earlier conversation with the selected persistent agent. **New session** keeps that agent’s persistent memory and starts with an empty transcript. Wait for the current reply to finish before switching.

On a phone, Assistant opens full screen. Choose **Back to chat** to return to regular sessions.

## Persistent agents

Ask for “a developer” to start a temporary worker from a profile. Name an existing persistent agent to continue its conversation. Check which project it will use.

## Follow up on work

Ask Assistant to [track a standing goal](./task-flows.md#standing-goals) in a named project. Enable its heartbeat in **Jobs** to receive review cards here. A card does not start a new conversation or grant permission to act.

## Where Assistant runs

Assistant sessions, the workers they spawn and their scheduled routines run on the configured [execution host](./configuration.md), like Chat. When ORC runs in a container and `ssh.host` points at another machine, Assistant works on that machine instead of inside the container. Its profile and memory stay with ORC; only the working folder moves to the host. If a routine fails to start, confirm the selected agent is installed on the execution host.

## Channel replies

In **Settings → Connections → Channels**, edit a connection. Under **Recipients**, authorize the chat and sender, then choose **Set up agent replies**. Select Assistant or another persistent agent. Each channel thread keeps its own transcript. For an ambient message without a direct mention, the agent can return exactly `ORC_QUIET` to keep the turn in history without posting a reply, progress message or reaction. Direct messages and mentions keep their usual feedback.

## Team access

To connect installations, enable API authentication and open **Settings → Team** on each one. Copy the installation IDs, configure trusted HTTPS peers and select an enabled Claude SDK provider for remote turns. Confirm the target project and agent before sending a request.
