# Notifications

The notification menu collects events that need your attention, including agent questions, approvals and task updates. Open **Notifications** in the header and select an item to view its source. Answer a request there so the waiting agent receives your response. You can also open the related session or task to see context.

## Human requests

Requests may ask a question, approval or command decision. Review the request text and execution host, then choose an available response. A request can be snoozed when you cannot answer yet; it remains pending until answered, expired or cancelled. See [Agent questions and approvals](./human-requests.md) and [Command requests](./command-requests.md).

## Expiry and history

Pending notifications remain available until handled or expired according to the installation's configured limits. The notification history is available from the dashboard, while audit records provide a longer operational trail. Open **Activity → Audit** to inspect recorded events. See [Concepts](./concepts.md).

## Sound, push and channels

Notification preferences are available in Settings. Browser push requires granting notification permission in the browser and may depend on the browser or operating system being active. Configured Telegram or Slack connections can forward selected notifications. Channel setup and inbound rules are managed in **Settings → Connections → Channels**.

### Forward notifications

Choose a channel connection and recipient using its settings, then enable the supported notification types. Test by generating an event that matches the selected type. The message includes a link back to ORC when the recipient can access that installation. Channel delivery depends on the external service and connection state.

### Inbound rules

Inbound rules decide which agent receives a message from a paired channel recipient. In **Settings → Connections → Channels**, add or edit an ordered rule, select the matching connection and recipient, then choose the route and agent. Send a test message from that recipient and confirm the resulting session in Chat. More specific rules should precede broad rules. Agents can reply in the same channel conversation.

## GitHub comments

When GitHub is connected, relevant pull request comments can appear as notifications. Open the notification to inspect the linked pull request and session. GitHub access and repository permissions determine whether ORC can show or act on the comment.
