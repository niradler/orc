# Live agent sessions

ORC can display sessions started outside ORC by supported coding agents, alongside sessions it started itself. A discovered session can be read in ORC, continued when its provider supports resume, or left untouched in its native app. See [Session handoff](./session-handoff.md) to move a local session into ORC.

## Find a session

Open **Chat** and use the session list. Search by title or summary; filters narrow by state or agent. Choose a session to read its transcript. A read-only session offers no continuation action; use its native application to keep working. The session view shows available project, working folder, agent and status information. Use refresh to import recent agent activity when the list is stale.

## Continue or message

For a resumable session, choose **Continue in chat** or the available resume action. ORC opens a conversation attached to that session. You can also send a note to an active session from chat using `/send <session id> <message>`. ORC queues the note for a safe point and reports its queue position; inspect **Messages** in the session viewer to review or manage queued notes. Availability and delivery timing depend on the agent.

You may rename or hide a session from its actions. Hiding changes the list, not the agent's process. A fork starts a separate conversation from available context; it does not stop the original session.

## Handle interrupted sessions safely

An **Interrupted** state means ORC observed an unexpected end or interruption. The final assistant output may be missing if the process stopped before ORC received it. Treat the transcript as incomplete until you inspect the work area.

Before retrying, open the session's **Files** or **Changes** view and inspect the relevant files and Git status. Review any command output that was captured and check whether a build, test or other long-running command is still active. If the result is unclear, resume the original session when supported and ask the agent to report what it completed before doing more work. For example:

> The previous run was interrupted. Check the current files and running commands, summarize what completed, and identify what remains. Do not repeat completed changes.

If the session cannot resume, start a new one with the same folder and give it the task plus the interruption context. Ask it to inspect the existing changes before continuing. Avoid blindly rerunning commands that could duplicate external effects or overwrite work.

## Preserve useful context

Use the session transcript and inspector resources to find decisions, files, links and task associations. Link a relevant task or pull request when available so the session is easy to locate later. For work that should continue on another machine or through ORC, use [Session handoff](./session-handoff.md).

## Choose a model

The model picker shows the models currently offered for the selected agent and installation. Select an option that is visibly available; model names and availability vary by provider and configuration. ORC does not guarantee that every provider can resume with a different model.
