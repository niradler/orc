# Terminal workspace

The terminal workspace gives you a shell and file tools in an ORC execution folder. Open **Terminals** to find terminals, inspect their state and open one. A terminal may be local or attached to a configured remote host; its header identifies the host and working folder.

![A terminal workspace with Files and Git open side by side](/screens/workspace.png)

## Find and manage terminals

Use the terminal list to select a running terminal. Open its actions to close or inspect it. Closing the view does not necessarily stop the process; check the displayed state before assuming a command ended. A chat session can also open a terminal drawer in its working folder.

## Files and Git

When a terminal is associated with a checkout, use the file browser to inspect and edit files. The changes view shows working-tree changes and offers available Git actions. Review diffs before staging or committing. A detached checkout may not have a branch or pull request association.

## Review a pull request

For a linked pull request, switch the changes view to **PR** to inspect its diff, checks and discussion. Use the GitHub link to open it externally. Pull request status requires GitHub access; cached status may be labeled as last known. See [Desktop app and web dashboard](./desktop-and-web.md) for the session inspector.

## Dev server and preview

Start a development server in the terminal using your project's documented command. When ORC detects or exposes a forwarded port, open the preview from the terminal or session inspector. Preview availability depends on the host and network configuration. Stop the process from its terminal when you are finished.

## Local and SSH hosts

The execution host determines where commands and files live. Check the terminal header before running commands that read or change files. SSH hosts must be configured by an administrator or in the installation settings. If a host is unavailable, reconnect or select a configured host before starting new work.
