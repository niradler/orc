# Agent questions and approvals

A human request pauses an agent until you answer a question, approve an action or provide a command decision. Requests appear in the header's **Notifications** menu and may also be sent through configured channels.

## Answer a request

On your phone, open the dashboard over a secure connection. In **Notifications**, choose **Needs you**, then **Review**. Check the host, folder and command before choosing **Approve** or **Deny**.

<img src="/screens/approval.png" width="320" alt="A phone approval shows bun test src/cart, the working directory and the Approve and Deny buttons.">

Open **Notifications** and select the pending request. Read its prompt, options and execution host, then choose a response or enter the requested text. The agent receives your answer and can continue. Open the linked session to review the conversation and subsequent result.

For example, if an agent asks whether to update a dependency, check the proposed change and scope before approving. If the request lacks enough context, deny or ask the agent to explain the impact before trying again.

## Review tool approvals

Some managed agent workflows ask for permission before a tool runs. Inspect the tool and its arguments in the request before allowing it. Availability and approval behavior depend on the backend and its configured permission mode. An approval allows the described action; review the result in the session afterward.

## Snooze a request

If you cannot respond yet, use **Snooze** when available. The request remains pending and can be reopened from Notifications. Snoozing does not answer the agent or authorize the action.

## Independently started agents

Agents started outside ORC may ask questions through supported hooks or integrations. Their request appears only when the provider integration is available and connected. If no request appears, inspect the agent's native application and continue there.

## Secret requests

When an agent asks for a project secret, use the configured secret entry or Settings flow if available. Do not paste credentials into ordinary chat messages or notification comments. Secret availability is scoped by the installation and project configuration. See [Configuration](./configuration.md).

## Channels and limits

Telegram and Slack recipients can receive requests when channels are configured. Review and answer from the notification action or the supported channel reply format. Requests may expire according to installation limits; check the displayed status if an old action is no longer available. See [Notifications](./notifications.md) and [Command requests](./command-requests.md).
