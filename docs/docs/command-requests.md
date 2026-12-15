# Commands that need user input

Some agent actions require a command decision before ORC continues. ORC presents a command request in **Notifications** with the session and execution host so you can inspect the context.

Open the request, read the command or action it describes, then choose one of the available responses. Approving lets the described action proceed; denying returns the decision to the agent. If the command is unclear or broader than the task needs, deny it and ask for a narrower proposal in chat.

The agent may be running in a terminal or through a managed session. After responding, open that session to see whether the command ran and review its output. An approval is not evidence of successful completion. For general questions and tool permissions, see [Agent questions and approvals](./human-requests.md).

## Chat and terminal folders

The request identifies where the action runs. Confirm that folder and host match the intended project before approving file or command changes. You can inspect the terminal and checkout through the session view; see [Terminal workspace](./terminal-workspace.md).

## When a command needs a value

Check the script and match each masked field to its variable in the preview. Supply values only in the request form. The command receives them on the execution host. A script can send data elsewhere, so decline requests you cannot verify.

Agents can use `human_request` with `kind: "command"`. Include the origin, prompt, host, working directory, script and input labels. Keep sensitive values out of the prompt and script.
