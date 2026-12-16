# Notifications

Open **Notifications → Needs you** for pending decisions. Select an item to see the request or open its linked task or session.

## Human requests

Requests may ask a question, approval or command decision. Review the request text and execution host, then choose an available response. A request can be snoozed when you cannot answer yet; it remains pending until answered, expired or cancelled. See [Agent questions and approvals](./human-requests.md) and [Command requests](./command-requests.md).

## Expiry and history

Pending notifications remain available until handled or expired according to the installation's configured limits. The notification history is available from the dashboard, while audit records provide a longer operational trail. Open **Activity → Audit** to inspect recorded events. See [Concepts](./concepts.md).

## Sound, push and channels

Notification preferences are available in Settings. Browser push requires granting notification permission in the browser and may depend on the browser or operating system being active. Configured Telegram or Slack connections can forward selected notifications. Channel setup and inbound rules are managed in **Settings → Connections → Channels**. To remove a connection, edit it and choose **Remove connection**; this stops the connection and deletes its recipients, routing rules and stored credentials.

### Forward notifications

Choose a connection, recipient and event type. Trigger a matching event and check that the recipient gets the notification and can open the link.

### Inbound rules

1. Open **Settings → Connections → Channels** and edit the connection.
2. Select the paired recipient and target agent. Put specific rules before broad ones.
3. Send a test message from that recipient. Confirm it reaches the intended session in **Chat**.

## GitHub comments

When GitHub is connected, relevant pull request comments can appear as notifications. Open the notification to inspect the linked pull request and session. GitHub access and repository permissions determine whether ORC can show or act on the comment.
