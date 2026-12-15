# Desktop app and web dashboard

ORC's web dashboard and desktop app provide the same workspace. The desktop app opens the dashboard in a dedicated window and adds local browser and terminal integrations. For installation and startup, see [Quick start](./quick-start.md).

## Open a project and navigate

Open the dashboard at the address configured for your ORC installation. Use the project picker in the header to select a project, **All projects**, or **Unassigned**. The selection scopes pages and chat where applicable. The sidebar opens Activity, Chat, Tasks, Knowledge, Terminals, Library and Settings; **Projects** has its own page. Each page has a shareable URL.

Press **Ctrl+K** (or **Cmd+K** on macOS) to find a command. **Alt+J** (or **Option+J**) opens the next session needing attention, then a finished session you have not viewed. It does nothing while you type. Use **Settings → General → Appearance** to choose theme, text size, chat width and fonts; browser-specific preferences stay on that device.

## Chat with an agent

Open **Chat** or use the chat panel available from other pages. Choose an agent and, when offered, a model. Select or create a conversation, enter a request, then send it. The conversation shows the response, progress and any tool activity. The session list includes ORC chats, terminal agents and discovered live sessions. Search or filter the list to find a conversation; select one to read it or resume it when supported. Some providers expose read-only history.

Use the session actions to rename or hide a session, or to continue a completed native session in its terminal when that option is available. The inspector shows session overview, resources and related changes. Open **Changes** to review the working tree or linked pull request, and **Files** to browse the checkout. A terminal drawer opens a shell in the session folder; closing the drawer hides it while leaving the process running.

For requests requiring a decision, answer them from **Notifications**. See [Agent questions and approvals](./human-requests.md) and [Notifications](./notifications.md).

## Tasks and activity

Open **Tasks** to create work, inspect its status and review submitted results. A task may run a saved flow; see [Task flows](./task-flows.md). Activity pages show recent events, jobs, webhook deliveries and audit records. Open a task or session link to inspect its details.

## Knowledge and reusable work

Use **Knowledge** to search project reference material and open its documents. **Memories** stores short facts agents can use later. **Scratchpads** are shared working documents, diagrams or HTML pages with revision history. Library pages hold skills, agent profiles, packages and rules. Use these pages to inspect and manage reusable guidance; see [Concepts](./concepts.md) for how the records relate.

## Phone and desktop behavior

The dashboard adapts to the available width. On a narrow screen, chat and the inspector use the main page rather than a side panel; controls remain available in the header and menus. On desktop, panels can be resized with their splitter; double-click a splitter to restore its default width. Menus close when you click outside or press Escape.

The desktop app adds a **Browser** tab to the session inspector when available. Browser actions run in the desktop environment. Web-only users can still use the dashboard's chat, task, knowledge and session features.

## Live chat visuals

Ask a connected agent to render a chart in chat. Try “Chart the last week of test durations by suite. Link the slowest run.” Give it access to the results first.

Open **Inspector → Overview → Recents** to find the chart alongside links, tasks and scratchpads. Select the chart to inspect it or jump back to its message. Switch to **Changes** to compare the report with the patch.

## Scratchpads

Use **Knowledge → Scratchpads** for a draft you want to revisit. Open the pad, edit it and save a revision. Share its ORC link with an agent that has access to the same project.
