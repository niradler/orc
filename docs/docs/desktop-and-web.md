# Desktop app and web dashboard

ORC's web dashboard and desktop app provide the same workspace. The desktop app opens the dashboard in a dedicated window and adds local browser and terminal integrations. For installation and startup, see [Quick start](./quick-start.md).

## Open a project and navigate

Select a project in the header to scope your work. Choose **All projects** for an overview or **Unassigned** to find work without a project.

| Action | Shortcut |
| --- | --- |
| Find a command | **Ctrl+K** or **Cmd+K** |
| Jump to the next session needing attention | **Alt+J** or **Option+J** |

Change theme, text size and chat width under **Settings → General → Appearance**.

## Chat with an agent

1. Open **Chat** and choose a session or start a new one.
2. Check the agent, model and working folder. Enter your request.
3. Open **Inspector → Changes** to review the patch or **Files** to browse the checkout.

Select a file path in a reply or tool call to open it in **Inspector → Files**. Relative, `~/`, absolute and `file://` paths work, and a `:42` or `#L42` suffix jumps to that line. A partial path such as `src/cart/total.ts` opens the matching file nearest the session folder. If the file is missing, a folder or outside the checkout, an error appears next to the link.

Open the terminal drawer to run a command in the session folder. Closing the drawer leaves the process running. See [terminal workspaces](./terminal-workspace.md).

Select **Session analytics** in a chat, or expand **Analytics** on a live session, to review session usage. The **Context breakdown** map and list show what fills the current context, grouped into system and tools, files, shell, skills, agents, MCP, web, other tools, messages and reasoning. Select a category to see its largest items. The breakdown estimates transcript content and reconciles it to the context size the agent recorded. System prompts, tool definitions and any part of the context not stored in the transcript appear as the remaining baseline. The page also summarizes tokens, turns, models, context and cache, tools, skills and compactions; the skills table includes context tokens per skill. Use the turn timeline to switch between tokens, duration and cache views. Select **Raw** to view or copy the JSON payload, and the download icon to save it as `session-analytics-<id>.json`.

For requests requiring a decision, answer them from **Notifications**. See [Agent questions and approvals](./human-requests.md) and [Notifications](./notifications.md).

## Tasks and activity

Open **Tasks** to create work, inspect its status and review submitted results. A task may run a saved flow; see [Task flows](./task-flows.md). Activity pages show recent events, jobs, webhook deliveries and audit records. Open a task or session link to inspect its details.

## Knowledge and reusable work

[Search project knowledge](./usage-guide.md) for decisions. Open **Library** to reuse skills, agent profiles and packages.

## Phone and desktop behavior

On a phone, chat and Inspector open as full pages. On desktop, drag a divider to resize a panel or double-click to restore its width.

The desktop app adds a **Browser** tab to the session inspector when available. Browser actions run in the desktop environment. In a browser you can still chat, review tasks and search project knowledge.

## Live chat visuals

Ask a connected agent to render a chart in chat. Try “Chart the last week of test durations by suite. Link the slowest run.” Give it access to the results first.

Open **Inspector → Overview → Recents** to find the chart alongside links, tasks and scratchpads. Select the chart to inspect it or jump back to its message. Switch to **Changes** to compare the report with the patch.

## Scratchpads

Use **Knowledge → Scratchpads** for a draft you want to revisit. Open the pad, edit it and save a revision. Share its ORC link with an agent that has access to the same project.
