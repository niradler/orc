# Notifications

Open **Notifications → Needs you** for pending decisions. Select an item to see the request or open its linked task or session.

The bell counts unread groups. Replies, questions and watched pull requests for one session share a group, and so do repeated runs of one job. If any of those runs failed, the group says how many. Opening the session in a focused chat marks its updates read, including those beyond the first page. A background tab leaves them unread. **Needs you** keeps pending requests available even after you read them.

Delegated and automated turns report through their parent or trigger. They do not send a second completion alert. Explicit requests for a person still reach the inbox. To include sessions discovered outside ORC, enable **Settings → Notifications → Also notify for sessions started outside ORC**.

## Human requests

Requests may ask a question, approval or command decision. Review the request text and execution host, then choose an available response. A request can be snoozed when you cannot answer yet; it remains pending until answered, expired or cancelled. See [Agent questions and approvals](./human-requests.md) and [Command requests](./command-requests.md).

## Expiry and history

After 24 hours without new notifications in a session, passive updates move to **Show read**. Pending requests and actionable items stay unchanged. Pending notifications remain available until handled or expired according to the installation's configured limits. The notification history is available from the dashboard, while audit records provide a longer operational trail. Open **Activity → Audit** to inspect recorded events. See [Concepts](./concepts.md).

## Sound, push and channels

Sound starts off on new devices. Use the speaker in the bell menu or phone inbox to enable or mute it. **Settings → Notifications** controls volume and project muting. Under **Mute projects**, search by name and select one or more projects. Select the × beside a project to restore its sound. You can edit the list even when sound is off. ORC plays at most one chime in 15 seconds. Browser push requires granting notification permission in the browser and may depend on the browser or operating system being active. Configured Telegram or Slack connections can forward selected notifications. Channel setup and inbound rules are managed in **Settings → Connections → Channels**.

To remove a connection, edit it and choose **Remove connection**. This stops the connection and deletes its recipients, routing rules and stored credentials.

### Forward notifications

Choose a connection, recipient and event type. Trigger a matching event and check that the recipient gets the notification and can open the link.

### Inbound rules

1. Open **Settings → Connections → Channels** and edit the connection.
2. Select the paired recipient and target agent. Put specific rules before broad ones.
3. Send a test message from that recipient. Confirm it reaches the intended session in **Chat**.

## GitHub comments

Each PR watch keeps one current update in the inbox. Comments and ordinary reviews are quiet. New failed checks, conflicts and requests for changes appear under **Needs you** until all blockers clear or the PR closes. Open the notification to return to the session. GitHub access and repository permissions determine whether ORC can show or act on the comment.
