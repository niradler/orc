# Ask Assistant

Open **Assistant** in the workspace header to manage work across projects. Use **Chat** when you want to work directly with a coding agent in a checkout.

Ask “What can you do?” for examples based on your configured integrations, messaging channels and permissions. Assistant uses an agent profile in `.apm/agents/assistant.agent.md`. Look for it under **Agents**. The reusable memory review procedure remains under **Skills** as **memory-digest**. You can ask Assistant to save a preference, manage a knowledge base, create a shared pad, render a chart, coordinate workers, design a flow or draft guardrail rules with you. For human decisions, ask it to send a request to Notifications and, when configured, alert you through Slack or Telegram.

## Scheduled routines

Open **Jobs** and select **All projects** to see Assistant’s routines. **System** jobs can be disabled and re-enabled. ORC keeps their history and blocks deletion from Jobs.

- **memory-digest** checks Assistant’s project every six hours. Its flow starts a worker for new, changed or newly inactive memories (30 days by default), or changed evidence when [native review](#review-native-project-memory) is on. Failed reviews leave the work due. **Run** requests a review immediately.
- **morning-brief** starts disabled. Enable it for a weekday summary of open work at 09:00. You can ask Assistant to schedule a separate evening brief.
- **heartbeat** starts disabled. Enable it for follow-ups on standing goals.

### Review native project memory

Open **Jobs**, edit the local project's memory digest and choose **Destination → Native project memory**. Check the selected project. The built-in Assistant routine belongs to Assistant's own project. For another repository, ask Assistant to create a [project memory digest](./api.md#jobs-webhooks-and-channels) with native review off, then edit that job. Select **Read-only tools** and **Meta** ORC tools.

| Mode | What happens on the next review |
| --- | --- |
| Off (default) | The digest uses ORC memory only. Independent Claude sharing rules and manual transfers keep working. |
| Learn | ORC checks project notes against committed files and saves verified facts in project memory. Native files stay unchanged. |
| Learn & Maintain | ORC can also correct an unambiguous port number in an editable Claude project note. Codex stays read-only. |

Select **Run** and check the job output for learned facts, corrected notes and items that need review. For example, a Claude project note with `cwd: /work/shop` and `API port: 8146` yields a fact for port 8147 when that checkout commits `API_PORT=8147` in `.env.example`. Maintain can change those four digits. ORC never deletes a native note. Check **Audit** for the source identifier and the old and new values before reversing a correction in the original note.

Claude and Codex notes need an explicit `cwd` matching the primary checkout, in the frontmatter or on a separate line. Different repositories can share a Claude folder name. ORC skips notes without a matching path. Keep local port settings separate from other environments. Conflicting values, unclear context, different-length replacements and conflicting human records need review. For script-based port evidence, ORC accepts only a simple `vite --port 5173` or `next dev --port 3000` command with a literal port.

Use a local Git checkout or registered worktree. The digest uses the primary checkout's committed `.env.example` and `package.json`. It recognizes explicit API, web and development ports, package managers, Node.js requirements and common package scripts. It skips unrelated or unscoped Codex groups and does not read session transcripts. A source identifier in the report is the provider and the first 16 hexadecimal characters of the SHA-256 of the absolute note path. Private note text stays out of reports.

## Find work that needs you

Name the project and the decision you need to make. Try this with your project name in place of `shop`.

> In shop, list tasks waiting for review. For each one, link the task, summarize the latest evidence and tell me what still needs a decision. Don’t change anything.

Follow a task link to check the evidence. If the list looks wrong, ask Assistant which project it checked.

## Delegate a focused investigation

> In shop, start a Codex session to trace where checkout rounds totals. Ask it for file paths and one failing example. No edits. Give me the session link.

Check the selected agent and project before approving any request. Opening the session lets you follow the investigation directly. For repeated work, [save a flow](./task-flows.md).

## Switch providers

In the built-in Assistant composer, open the model picker and choose **Provider**. Select an enabled provider when the reply has finished. The choice also updates **Settings → Assistant**. Your next message sends prior conversation context to the selected provider. The transcript stays in place. The model and effort return to provider defaults and permission mode resets to the default.

## Resume a conversation

Use **Session history** to reopen an earlier conversation with the selected persistent agent. **New session** keeps that agent’s persistent memory and starts with an empty transcript. Wait for the current reply to finish before switching.

Select the conversation title for Assistant settings, refresh and session analytics. In the side panel, the same menu lets you switch between persistent agents when you have more than one.

On a phone, Assistant opens full screen. Tap the conversation title and choose **Back to chat** to return to regular sessions.

## Persistent agents

Ask for “a developer” to start a temporary worker from a profile. Name an existing persistent agent to continue its conversation. Check which project it will use.

## Follow up on work

Ask Assistant to [track a standing goal](./task-flows.md#standing-goals) in a named project. After opening Assistant, go to **Settings → Assistant**. Choose a **Heartbeat interval**, check **Enabled** and save. Changing the interval alone leaves a disabled heartbeat off. **Open job** shows the same schedule and run history in Jobs, where you can set custom timing. Expand **Goal review** and select **Goal** to open the tracking task. **Watched task** opens the same-project task that supplied the evidence, when available. The card keeps the links it had when sent. A card does not start a new conversation or grant permission to act.

## Where Assistant runs

Assistant sessions, the workers they spawn and their scheduled routines run on the configured [execution host](./configuration.md), like Chat. When ORC runs in a container and `ssh.host` points at another machine, Assistant works on that machine instead of inside the container. Its profile and memory stay with ORC; only the working folder moves to the host. If a routine fails to start, confirm the selected agent is installed on the execution host.

## Channel replies

In **Settings → Connections → Channels**, edit a connection. Under **Recipients**, authorize the chat and sender, then choose **Set up agent replies**. Select Assistant or another persistent agent. Each channel thread keeps its own transcript. For an ambient message without a direct mention, the agent can return exactly `ORC_QUIET` to keep the turn in history without posting a reply, progress message or reaction. Direct messages and mentions keep their usual feedback.

## Team access

To connect installations, enable API authentication and open **Settings → Team** on each one. Copy the installation IDs, configure trusted HTTPS peers and select an enabled Claude SDK provider for remote turns. Confirm the target project and agent before sending a request.
