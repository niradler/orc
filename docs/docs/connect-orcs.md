# Connect two ORCs

Connect ORC installations to open one from another and to send work between them. No ORC is the main one. Each ORC decides what the others may do with it.

## Connect with a code

1. On one ORC, open **Settings → Connect** and choose **Show a code**. The code works once and expires after 10 minutes.
2. On the other ORC, choose **Connect an ORC**. Enter the first ORC's web address or SSH host, then the code.

Use HTTPS for a teammate's ORC. Plain HTTP is only suitable on a home network you trust. If a computer accepts no incoming connections, connect from it over SSH. ORC then uses that SSH connection in both directions.

## Choose what each ORC may do

Every connection starts as **Off**. Set access on each ORC separately.

| Setting | What the other ORC can do here |
| --- | --- |
| **Off** | Nothing |
| **Chosen projects** | See tasks in the projects you select and send you items to review |
| **Everything** | Full control, including running commands. Use it only between your own machines |

The private Assistant project is never listed or sent. **Everything** gives full API access, so it cannot hide that project.

**View activity** shows what the other ORC did. **Disconnect** ends its access at once. If you no longer trust an ORC that had **Everything**, change your API secret too.

## Send an item

Choose **Send to…** on a task, project, skill, rule or memory. For a document, use **Send to another ORC** in its actions menu.

- **Keep a copy here** leaves your original in place.
- **Move it** removes your original only after the other ORC confirms it saved the item. A moved project is archived, with its jobs turned off. ORC refuses a move while an agent is working on the item; send a copy or wait.

The item waits under **Waiting for you** on the other ORC. Nothing is saved until someone there reviews it and chooses **Accept**. **Decline** changes nothing on either side. Skills and rules arrive switched off. A task that was in review arrives paused. A single task carries its project's name, not your folders or project settings; a whole project carries both. If the connection drops, ORC tries again and keeps your original until the move is confirmed.

To continue a chat on another machine, [hand off the session](./session-handoff.md).

## Limits

- Terminals, voice and agent tool connections do not work through an opened ORC.
- **Open** is not available inside the desktop app.
- Channel settings are not sent with a project.
