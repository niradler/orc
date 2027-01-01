# Continue on another host

Use **Send to host…** to move a Claude Code, Codex, OpenCode or Pi session to another ORC installation. Both hosts need access to the same Git remote. The destination project needs an existing checkout and a working agent.

## Send from the dashboard

1. Save the destination in **Settings → Connect → Servers, hosts and team**.
2. Review the transcript and working tree before sending. ORC pushes a snapshot to an `orc/send/<send-id>` branch on `origin`. The snapshot includes uncommitted and untracked files. ORC filters some sensitive filenames. Check for private content yourself.
3. Open the session actions, choose **Send to host…**, select the host and project, and add a note about what remains.
4. Follow the destination link and open **Ready to resume**. Check dependencies and the working folder before continuing. Running processes stay on the source machine.

## Send from an agent

Claude Code and Codex can use the handoff instructions in the bundled `orc-platform` skill. Confirm Git publication is authorized before the agent pushes anything. It verifies the remote commit and calls `session_handoff` to transfer the conversation.

If a send fails, inspect the destination before retrying. OpenCode must have run there at least once. Pi needs an enabled Pi provider.
