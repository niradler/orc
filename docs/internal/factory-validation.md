# Saved flow verification

Run the API integration cases with Bun from the repository root.

```sh
bun test --cwd packages/api ./src/__tests__/factory.test.ts ./src/__tests__/factory-agent.test.ts ./src/__tests__/factory-jobs.test.ts ./src/__tests__/factory-pickup.test.ts
```

The fixtures use temporary SQLite databases, registered test agents and an
offline channel. The suite races three Bun processes against one command,
reopens the database during a join and event wait, and subjects 128 starts to
four deliveries each. A lost command receipt requires manual evidence. A
persisted channel receipt recovers without resending. The performance cases
cover recovery, regression and insufficient data with controlled measurements.

## Opt-in live demonstration

Use the development environment file with the configured development API
secret. These commands use paid Claude sessions with automatic tool approval
inside an isolated temporary project. Only use the supplied fixtures, inspect
each preview and keep the credentials private. No external channel is needed.
The local server binds 127.0.0.1 on port 7712 and expires after 90 minutes.
Use the development web client connected to this API. Record the temporary
folder name from startup to reopen the same database.

```sh
bun --env-file=.env scripts/demo-factory.ts serve
```

In another terminal use the same command prefix, replacing `serve` with
`author TASK_ID`. Review the returned draft using `draft DRAFT_ID`. Use
`revise DRAFT_ID` to add the extra grace-period check, then `finalize DRAFT_ID`
with the revised ID to constrain the handoff. Check each new graph. Use
`start TASK_ID FINAL_DRAFT_ID` only for an approved graph. The Assistant
saves and starts with a 900-second and 120,000-token budget. Use `status`
to monitor and `verify RUN_ID` at the gate to check the Git worktree,
resumed builder, independent reviewer, stale revision rejection and duplicate
handoff behavior. Choose the human outcome in ORC. Approval creates a local
draft file, leaving the task in review. Rejecting ends the process without it.

### Performance

In the same Assistant ask for a shared, taskless flow with these steps.

1. Run `bun p95.ts baseline` and `bun p95.ts candidate` with metric pattern
   `p95=([0-9]+)`. Compare the candidate to 80. Route a higher value to
   investigation and absent data or errors to an insufficient-data terminal.
2. Wait for event `deployed` with a 600-second timeout. On receipt run
   `bun p95.ts recovered` and compare the new measurement to the same target.
3. Preview and save. Ask Assistant to start with input
   `{"correlation":"rollout-77"}`. Stop the demo process at the event wait.
   Restart with `serve TEMP_FOLDER_NAME`, then ask Assistant to send
   `flow_signal` with the saved flow ID, the same correlation and a unique
   delivery key. Inspect the run and replay that key to check deduplication.
4. Copy the graph with `bun p95.ts slow` or `bun p95.ts missing` as the final
   check. Expect investigation or insufficient samples respectively.

### Scheduled report

Ask Assistant to preview a shared taskless flow of script Jobs `collect` and
`render`. Map `{"rows":{"var":"collect_output"}}` into render inputs. On
success notify `demo/report` with `Daily {{render_output}}`. Route failures to
a separate terminal. Save and ask Assistant to create a cron Job targeting
the saved flow in expiry-lab. Use `*/1 * * * *` for an accelerated demo and
disable the Job immediately after one tick. Inspect two Job IDs and one
accepted offline channel receipt. No provider delivery occurs.

### Observed local evidence

The live Assistant authored and started software run `h0l6kz`. Its first
verification failed. The same native builder resumed and passed both tests.
A separate reviewer approved the candidate. Recorded usage was 39,054,
6,308 and 52,258 tokens respectively. The human gate survived server restart.
Performance run `15dfpc` recorded 100, 75 and 76 across the restart and
correlated event. Scheduled run `y31bx7` recorded script runs `ybxwcy` and
`ptdalo` and local channel receipt `eag0k9`. IDs belong to the isolated demo
database. These checks measure behavior on one workstation.
