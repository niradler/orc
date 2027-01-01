# Desktop app and web dashboard

ORC's web dashboard and desktop app provide the same workspace. The desktop app opens the dashboard in a dedicated window and adds local browser and terminal integrations. For installation and startup, see [Quick start](./quick-start.md).

## Open a project and navigate

Select a project in the header to scope your work. Choose **All projects** for an overview or **Unassigned** to find work without a project.

| Action                                     | Shortcut                  |
| ------------------------------------------ | ------------------------- |
| Find a command                             | **Ctrl+K** or **Cmd+K**   |
| Jump to the next session needing attention | **Alt+J** or **Option+J** |

Open **Terminals** or **Settings** at the bottom of the sidebar. The dot beside them is green when connected and red when offline. Hover, focus or tap it to check the connection and execution host.

Change theme, background, text size and chat width under **Settings → General → Appearance**. The dark theme starts with a black background. Choose **Charcoal** or **Custom** for another color. A light color switches ORC to the light theme.

## Chat with an agent

1. Open **Chat** and choose a session or start a new one.
2. Check the agent, model and working folder. Enter your request.
3. Open **Inspector → Changes** to review the patch or **Files** to browse the checkout.

An agent can offer a button in its reply, for example to turn on a job. Press it to run the action with your access. The agent then gets the result and replies, which uses one turn. If you cancel the confirmation, that action does not run. The agent is not woken when nothing ran.

Open the model picker beside **+** to choose an agent, provider, model and supported reasoning effort. Select **+** or drop files into the composer. **Voice mode** appears in a conversation when voice mode is available. The microphone inserts dictated text into your draft when speech transcription is configured and enabled.

While an agent responds, use **Send now** to steer the current response when the agent supports it, or **Queue message** to wait for the next turn. Attachments always queue. Text also queues if the agent is starting, waiting for an answer or unable to accept a live message. If delivery is unconfirmed, check the reply before sending the same text again.

Expand **pending** above the composer to review queued messages. After a reload, ORC restores unsent messages and attachments for a saved chat in the same browser. The restored queue is paused. **Send now** stops any active response and sends the selected message first. Sending a new message also resumes the queue. Clearing site data clears unsent messages.

If ORC is unreachable when you send, the message returns to **pending** and the session shows **Not sent**. ORC sends it once when the connection is back. If that also fails, the queue pauses until you select **Send now**. Keep the page open, because after a reload the queue stays paused.

Select a file path in a reply or tool call to open it in **Inspector → Files**. Relative, `~/`, absolute and `file://` paths work, and a `:42` or `#L42` suffix jumps to that line. A partial path such as `src/cart/total.ts` opens the matching file nearest the session folder. In the browser, an absolute path outside the checkout opens read-only if the conversation names that exact file. Images display inline and HTML opens as source. Missing files, folders, `.git` paths and files over the preview limit show an error.

In a read-only preview outside the checkout, select the filename to see the full path.

Open the terminal drawer to run a command in the session folder. Closing the drawer leaves the process running. See [terminal workspaces](./terminal-workspace.md).

Each message shows the local date and time. Messages from other years also show the year. Hover over the time to see the full timestamp. Select **…** beside the time to copy the message, save it to a scratchpad or fork an assistant reply into a new session. To save only an excerpt, select the text first. On a phone, long-press to select text.

New chats get a short local title immediately. On supported local Claude Code and Codex providers, ORC can refine it in the background with one low-cost model request. This does not add a session to history. If you rename the chat, your title takes priority.

To avoid the extra request, open **Settings → Agents → Chat**, clear **Generate session titles with AI** and choose **Save chat defaults**.

Select the chat title for settings, analytics, refresh and supported actions such as **Continue in terminal** and **Compact context**. Select the project beside the title (on a phone, tap the title and choose **Workspace**) to check the host, copy the working folder or see the current branch. Choose the workspace in the composer before sending the first message.

If ORC reports that a chat reached its history size limit, start a new chat. You can still read the original. ORC checks for 20 million characters of saved message data before each turn, including tool output and formatting. Imported history is excluded. Refreshing or compacting the model’s context does not shrink saved history.

In a session viewer, select the magnifying glass to search the transcript. Open **Session actions** (•••) to copy the resume command, refresh, attach a task, rename, hide or send the session to a host. Linked tasks and scratchpads appear there when available.

Select the chat title and choose **Session analytics** to review usage. In a read-only transcript, open **Session actions** and choose **Analytics**. The **Context breakdown** map and list show what fills the current context, grouped into system and tools, files, shell, skills, agents, MCP, web, other tools, messages and reasoning. Select a category to see its largest items. The breakdown estimates transcript content and reconciles it to the context size the agent recorded. System prompts, tool definitions and any part of the context not stored in the transcript appear as the remaining baseline. The page also summarizes tokens, turns, models, context and cache, tools, skills and compactions; the skills table includes context tokens per skill. Use the turn timeline to switch between tokens, duration and cache views. Select **Raw** to view or copy the JSON payload, and the download icon to save it as `session-analytics-<id>.json`.

For requests requiring a decision, answer them from **Notifications**. See [Agent questions and approvals](./human-requests.md) and [Notifications](./notifications.md).

## Tasks and activity

Open **Tasks** to create work, inspect its status and review submitted results. A task may run a saved flow; see [Task flows](./task-flows.md). Activity pages show recent events, jobs, webhook deliveries and audit records. Open a task or session link to inspect its details.

## Knowledge and reusable work

[Search project knowledge](./usage-guide.md) for decisions. Open **Library** to reuse skills, agent profiles and packages.

## Open another server in a browser

In a browser, open **Settings → Connect → Servers, hosts and team** and choose **Add server** to save the address of another ORC installation, with an optional access token and proxy headers. **Save and use** switches the dashboard to it.

The server's name and address stay saved in this browser. Its token and headers stay in the current tab only, including after a reload. To reuse them in other tabs and after a browser restart, turn on **Remember credentials in this browser** for that server.

Tokens and headers saved before this setting existed move into the current tab the first time ORC reads them. To keep one, edit that server and turn on **Remember credentials in this browser** before closing the tab.

The other server must list this dashboard's origin under **Settings → Security → Allowed web UI origins** and should use HTTPS, because a plain-http address sends the token and headers unencrypted. Prefer a revocable access token from that server's Security settings. Scripts running on this dashboard's origin can read saved tokens and headers.

## Phone and desktop behavior

On a phone, chat and Inspector open as full pages. On desktop, drag a divider to resize a panel or double-click to restore its width.

To read on the whole phone screen, open a session and tap **Session only** in its header. The headers, pending messages and message box hide, and your draft and queue are kept. Permission prompts and questions still appear for you to answer. Tap **Show controls** at the top right, or go Back, to return.

The desktop app adds a **Browser** tab to the session inspector when available. Browser actions run in the desktop environment. In a browser you can still chat, review tasks and search project knowledge.

### Browser profiles and imports

Each chat uses the shared ORC browser profile unless you pick a named profile or **Temporary · this chat only** in the browser options. Named profiles keep logins and imported data separate and survive restarts; temporary profiles and their imported data last for the current app session.

To import from another browser, open **Browser options → Browser data…** inside the browser panel, or open **Settings → General → Browser → Browser profiles → Import from another browser** and select the target profile there. Scan browser profiles, then choose a source profile:

- **Bookmarks, history and saved passwords** are available for Chromium profiles (Chrome, Edge, Brave, Chromium, Vivaldi). They merge into the target profile. Open the **Bookmarks** and **History** sections of the browser data dialog to visit entries, or use **Fill** in **Saved logins** to fill the matching site's login form in the current browser tab. Saved passwords are encrypted on this computer and are never shown in the list or to agents.
- **Logins (cookies)** copy cookies for the sites you select. On Windows, Chrome and Edge use app-bound cookie encryption, so ORC cannot copy their cookies from profile files; use the live-browser connection for those logins instead.
- **Clear imported data** removes the target profile's imported bookmarks, history and saved passwords without signing out its sites. Removing a saved profile or clearing the ORC browser also removes its imported data.

## Live chat visuals

Ask a connected agent to render a chart in chat. Try “Chart the last week of test durations by suite. Link the slowest run.” Give it access to the results first.

Open **Inspector → Overview → Recents** to find the chart alongside links, tasks and scratchpads. Select the chart to inspect it or jump back to its message. Switch to **Changes** to compare the report with the patch.

## Scratchpads

Use **Knowledge → Scratchpads** for a draft you want to revisit. Open the pad, edit it and save a revision. Share its ORC link with an agent that has access to the same project.

In a task, choose **Links → Attach pad**, search for a pad in that project and select it. Expand **Pads** to open the attached work. From a pad, use **Attach task** or expand **Tasks** to open a task. One pad can belong to several tasks. **Detach** removes just that connection.

A task attachment protects a pad from automatic expiry like a reference in a task description. Archiving the pad hides its attachments until you restore it. Permanently deleting either item clears its connections. Links grant no permissions and start no watches.
