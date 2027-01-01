# Live agent sessions

ORC can display sessions started outside ORC by supported coding agents, alongside sessions it started itself. A discovered session can be read in ORC, continued when its provider supports resume, or left untouched in its native app. See [Session handoff](./session-handoff.md) to move a local session into ORC.

## Find a session

Open **Chat** to see recent sessions across projects. Select **Recents** to switch to **Projects**, filter by agent or status, change the order, or show hidden sessions. ORC remembers your view and expanded projects. Select **Search sessions** to search titles and summaries. Turn on **Search inside conversations** for transcript matches.

Choose **Pi** in the **Agent** filter to see a linked Pi worker under the session that started it, even if that session uses another agent. Independent Pi sessions stay separate.

Hover over the robot icon or press and hold it on a phone to see how a session started. **Started by another session** marks a separate session with a recorded launch link. The icon also identifies jobs, flows and channels. Native subagents stay grouped as a count on their parent.

An independent conversation started in Claude Desktop appears under its starter just like one started in ORC. ORC needs the launch record and a visible parent in the same project on the same host. Discovery updates older entries when it finds that record. Renaming the parent keeps the link intact.

In **Projects**, the current session’s group comes first, followed by work that needs you, running work and recent activity. Saved projects, working folders and **Unassigned** share six places. **Show more** reveals up to six more groups and shows how many hidden groups need you. **Show fewer** returns to six. **Load older sessions** affects only the open group you choose.

Search by project name, folder, path or session title to find groups beyond the first six. A single matching group opens automatically. Clear the search to return to your previous list.

Hover over a provider icon or focus it with the keyboard to see the model, permissions and folder when available. Click or tap the icon to keep the details open. Select the session title to read its transcript.

## Keep a chat working with Goal

In a local Codex or Claude chat, send `/goal Verify all checkout flows, fix failures and report the final counts. Do not merge.` A compact row above the composer shows the objective, checks met, current state and elapsed time. Select the row to inspect the plan and evidence. A completed goal leaves a **Goal complete** entry in the conversation. Select it to reopen the details.

Send `/goal` alone to open the editor. Describe the outcome in **Done when** and select **Start goal**. During a reply, **Queue goal** waits for the next turn. A new `/goal` replaces the assignment and starts a fresh follow-up budget. Each goal can contain up to 3,000 characters. A chat goal lives in the conversation. For a separate task with a required command check, use `goal_create`.

Keep chatting while a goal is active. An ordinary message leaves the assignment intact. Use **Steer** for an immediate correction where supported. Queued messages go first. Once the worker finishes and the queue is empty, the supervisor checks the original goal against the latest evidence. After completion, ordinary messages no longer trigger reviews. Use `/goal` to start another goal.

Select the goal row and choose **Edit** to change the outcome or the supervisor. Use the **Supervisor** picker to choose an enabled Codex or Claude agent and a supported low-cost model. Choosing another agent shares review context with that agent. The worker keeps its permissions. Supervisor tools are off. Select **Save settings** to change only the review options for this chat, or **Update goal** to send a changed assignment.

**Checked by** decides who keeps the goal going. A chat uses one at a time.

- **ORC supervisor** is the default. A separate low-cost model reviews each stop, as described below.
- **Codex goal** or **Claude goal** hands the objective to the agent's own goal feature. The agent continues by itself inside one reply until it reports the goal complete or blocked. ORC shows that result and sends no reviews. Supervisor settings, message limits, checklists and PR watching do not apply, and usage follows the provider's own rules.

With a provider goal, **Pause** and **Stop** end the current reply, and **Resume** sets the goal again. Claude can keep working after it asks a question in plain text, so choose the ORC supervisor when you expect to give input along the way. An ordinary message after you pause clears the provider's goal. If the agent has no goal feature, or its version is too old, the reply explains this and you can switch to the ORC supervisor.

Expand **Advanced** for the review profile, custom prompt and limits. Try “Require test results before accepting a fix.” **Messages per stop** defaults to 8 automatic prompts for one unresolved gap. **Stops per goal** defaults to 5 interventions. Each accepts 1–10. A partial answer stays in the same stop. When evidence resolves one gap and another needs work, the next prompt starts a new stop. Older chats keep their saved total limit until you change either limit.

The supervisor can add a short hint alongside your original message. For substantial work it asks the worker to summarize changes, verification and blockers. After each normal stop it compares the answer with your request and prior exchanges. It can follow up again if the worker answered a question but left the action unfinished. The chat labels automated messages **Goal review**. The worker receives the follow-up without that label. When an approach fails, the supervisor looks for a specific discrepancy, counterexample or different check. ORC rejects repeated or ungrounded drafts and allows one rewrite before showing **Review unavailable**. Four consecutive follow-ups without progress end the loop. New progress resets this count. A concrete blocker, a need for human input or completion can end it sooner. Answering the worker's question keeps the goal going. Dismissing the question or denying an approval pauses it. While background work or a child session is running, the goal shows **Waiting** and the review runs after the result arrives. With a numeric limit, the supervisor checks the final reply but sends no further follow-up.

Open the goal row for the assignment, remaining work, limits and up to five checks. Expand **Review history** for recent decisions, prompts, usage and guidance, or **Linked work** for tasks and PRs. ORC asks for another review if the supervisor accepts work with open or blocked items. A blocked item pauses follow-ups unless the supervisor identifies a separate open item it can pursue independently. The supervisor can misinterpret a result, so check its evidence. Supervisors receive recent message excerpts, tool outcomes, selected file names, failure codes, test names and saved evidence. ORC refreshes up to three same-project tasks, their latest goal runs, three issue references and three linked PRs at review time. Goals started by this chat through `goal_create` with a success check link their task automatically. The supervisor leaves running goals to their own workers. Linked status shows the last check time and can change between reviews.

The assignment and short review history survive reloads and context compaction. Say “Status only, do not continue” to ask for a report without more work. Choose **Pause** in the goal sheet to stop future reviews or **Stop** in the composer to interrupt the worker. Select **Resume** or send `/goal resume` to continue with the saved plan and budget. When the worker is idle, select the trash icon and confirm **Delete goal** to remove the saved assignment and plan. Chat messages and review settings stay in place.

Enable **Resume after linked PR checks** to allow another review when checks finish. ORC can watch one pending PR linked directly to the session for up to 30 minutes. ORC checks the linked PR again before sending a follow-up. A different commit, restarted checks, unlinking the PR or pausing the goal cancels that follow-up. A new message ends the watch and keeps the assignment.

Reviews and extra worker turns can cost money. ORC shows estimated supervisor costs when pricing is available. **Review unavailable** leaves the response intact. Check that the provider offers the chosen model and the workspace does not require custom routing. You can still continue manually.

## Continue or message

When you open a long saved chat, ORC shows the latest messages first. Scroll to the top and select **Load older messages** to read earlier turns. A direct message link opens the relevant history automatically.

Select a session in **Chat** to continue a supported conversation. A live session link (`sessionLive`) opens its running terminal if one exists. Otherwise, ORC resumes the chat when supported or shows the transcript. A transcript link (`sessionView`) always opens the history read-only.

When the status says **messages queue**, type a note in the composer at the bottom of the chat. The running agent receives it at its next safe point, such as after a tool call. Expand **Messages** above the composer to check delivery, reorder queued notes or cancel one. If sending is locked, wait for the current turn to finish.

In a connected channel, use `/send` to list live sessions, then `/send <session id> <message>` to queue a note.

You may rename or hide a session from its actions. Right-click the title or select the time at the end of the row. Choose **Hide from sessions** on an open chat to keep its history and background work while hiding the row. Turn on **Show hidden sessions** in the session list to bring a hidden session back. Hiding changes the list, not the agent's process. A fork starts a separate conversation from available context; it does not stop the original session.

## Handle interrupted sessions safely

**Interrupted** means the turn ended unexpectedly. The last reply may be incomplete even if a command finished.

If the ORC daemon stops in the middle of a turn, the chat keeps the text and tool steps received up to that moment. When ORC starts again, it also adds what Claude or Codex wrote to its own transcript after that point. This can take a few seconds, and the turn stays marked **Interrupted**. OpenCode and Pi keep only what ORC had received.

1. Check **Inspector → Changes** for edits already on disk.
2. Read the command output and check for jobs or tests still running.
3. Verify external actions, such as a push, before repeating them.
4. Resume the session if possible. Try this prompt.

> The previous run was interrupted. Check the current files and running commands, summarize what completed, and identify what remains. Do not repeat completed changes.

If the session cannot resume, start a new one with the same folder and give it the task plus the interruption context. Ask it to inspect the existing changes before continuing. Avoid blindly rerunning commands that could duplicate external effects or overwrite work.

## Preserve useful context

Use the session transcript and inspector resources to find decisions, files, links and task associations. Link a relevant task or pull request when available so the session is easy to locate later. For work that should continue on another machine or through ORC, use [Session handoff](./session-handoff.md).

## Configure a chat

Open the provider icon below your draft to choose **Provider**, **Model**, **Effort** and **Permissions**. The menu shows the choices your agent supports. An amber shield on the icon means **Full access** is on. Use **Saved profiles** to reuse a combination.

Before sending your first message, choose a host and folder from the folder menu. In a Git repository, use the branch menu to choose a checkout or worktree. After the session starts, those menus show its folder and branch.

If a model is missing, check **Settings → Agents → Providers**. Some providers require a new session to switch models. The microphone appears only when dictation is configured and enabled.
