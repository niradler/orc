# Your first session

Use a repository you know. You’ll ask an agent to identify a missing test, then review its patch beside the conversation.

## 1. Open your project

[Install ORC Desktop](./install.md) and launch it. On **Set up ORC**, check **Coding agents**. Follow the install or sign-in instructions for one agent if none is ready. ORC uses the agent’s own account.

Under **Suggested projects**, select your repository and choose **Create 1 project**. If the folder isn’t listed or you skipped setup, add it from **Projects**. Select the project before starting work.

## 2. Ask for a plan

Open **Chat → New session**. Check the working folder, pick a ready agent and send this prompt.

> Find a boundary case the current tests miss. Show the relevant function, the closest test and the command to run that test. Wait for my approval before editing.

You should see the reply in the session. Check the paths against your project. If you see the wrong repository, start a session in the correct folder.

## 3. Review a change

If the suggestion looks useful, reply with the following.

> Add just that test. Run it and tell me what happened. Leave the change uncommitted.

Open **Inspector → Changes** and select the test file. Check the assertion against the expected behavior. Changes shows the working tree, which may include edits you made before starting. A failing test can reveal a real bug. Ask for an explanation before changing the expected result.

## What next?

- [Turn the bug into a task with human review](./task-flows.md).
- [Respond to a permission request](./human-requests.md).
- [Recover an interrupted session](./live-sessions.md#handle-interrupted-sessions-safely).
- [Connect an external agent to ORC tools](./connect-agents.md).
