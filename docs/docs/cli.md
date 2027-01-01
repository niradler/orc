# CLI reference

Open ORC Desktop or run `orc daemon start`. Use `orc <command> --help` for flags. For scripts, put `--json` before the command group.

## Open ORC in your browser

With ORC running, use `orc open` to open the local dashboard. To start a fresh chat in your terminal’s current folder, run the following command there.

```sh
orc .
```

Check the folder beside the composer. The agent starts when you send the first message. Your previous chats stay available.

Both commands use the running local daemon’s port, falling back to the configured port. Use `orc --port 7701 open` to target a different local instance. Add `--print` to either command to print the link without opening a browser. The `orc .` link includes the full folder path.

## Global options

These go before the command: `orc --json task list`.

| Option | Overrides | Purpose |
| --- | --- | --- |
| `--json` | | Machine-readable JSON output |
| `--port <n>` | `ORC_API_PORT` | API port |
| `--host <host>` | `ORC_API_HOST` | API host |
| `--secret <secret>` | `ORC_API_SECRET` | API bearer secret |
| `--db <path>` | `ORC_DB_PATH` | Database file |
| `--log-level <level>` | `ORC_LOG_LEVEL` | `debug`, `info`, `warn` or `error` |
| `--runner-timeout <secs>` | `ORC_RUNNER_TIMEOUT` | Default job timeout |
| `--runner-max-jobs <n>` | `ORC_RUNNER_MAX_JOBS` | Max concurrent jobs |
| `--snapshot-max-bytes <n>` | `ORC_SNAPSHOT_MAX_BYTES` | Session snapshot budget |
| `--version` | | Print the version |

Commands that take a project (`task`, `job`, `mem`, `kb`) default to the active project set with `orc project use <name>`. Pass `-p <name>` to pick another, or `--no-project` where offered to see everything.

## Server and system

| Command | Purpose |
| --- | --- |
| `orc daemon start` | Run API, scheduler, file watchers, channels and task loop as one process |
| `orc daemon stop [--force] [--timeout <s>]` | Wait up to 30 seconds by default for active turns. `--force` stops immediately. |
| `orc daemon restart [--force] [--timeout <s>]` | Stop gracefully, then start again in the background (appending stdout/stderr to `ORC_HOME/daemon.log`) |
| `orc daemon status` | Scheduler state and next run times of active jobs |
| `orc daemon install [--force]` | Register the daemon to start on login/boot and start it now |
| `orc daemon uninstall` | Remove the auto-start registration |
| `orc logs` | Read recent daemon and worker logs (`-n/--lines`, `-l/--level`, `--ns`, `-q/--query`, `--source orc\|daemon\|all`, `--local`) |
| `orc api` | Start the API server only |
| `orc mcp [--mode meta\|full] [--include <tools>] [--exclude <tools>]` | Start the MCP server on stdio. See [MCP](./mcp.md) |
| `orc home` | Show `ORC_HOME` files (including `logs/orc.log` and `daemon.log`), daemon state and API config |
| `orc status` | API health and counts |
| `orc doctor` | Check which agent backends are usable on this machine |
| `orc doctor restore-chat-format` | Store chats the way older ORC versions read them. Always run it, with ORC stopped, before [going back to an older version](./self-hosted.md#go-back-to-an-older-version): without it, saved tool activity can be lost |
| `orc schema [resource] [--list]` | Show resource schemas from the running API's OpenAPI spec |

## Projects

`orc project github-sync [name]` runs GitHub issue/task status sync for the named
or active project. Configure a GitHub remote first, then use `--enable` to opt in,
`--disable` to stop, `--status-label <status=label...>` to customize mappings, and
`--config-only` to inspect/save settings without running sync. For example:

```sh
orc project github-sync my-app --enable --status-label doing=in-progress review=needs-review
orc project github-sync my-app --config-only
```

`orc task list` includes imported issues with a GitHub issue number and sync-error
or pending-status indicator. `--json` includes task sync metadata. Status updates
use the existing task commands and reach GitHub on the next sync cycle.

| Command | Main flags |
| --- | --- |
| `orc project list` | `--status <s>`, `-t, --tag <tag>`, `-l, --limit <n>` (1-100, default 20), `--offset <n>` |
| `orc project add <name>` | `-d, --description`, `--scope <s>`, `--git-remote-url <url>`, `--tags <csv>` |
| `orc project show [name]` | |
| `orc project use <name>` | `--clear` unsets the active project |
| `orc project update <name>` | `--name`, `-d`, `--status active\|paused\|archived`, `--scope`, `--git-remote-url`, `--clear-git-remote-url`, `--tags` |
| `orc project archive <name>` | |
| `orc project restore <name>` | Cancel a scheduled deletion and reactivate |
| `orc project delete <name>` | `--now` to delete permanently instead of scheduling it after 30 days |

## Tasks

Task IDs accept the full ULID or its last 6 characters.

| Command | Main flags |
| --- | --- |
| `orc task list` | `-p, --project`, `--no-project`, `-s, --status`, `-t, --tag`, `-l, --limit` (default 20), `--flat` |
| `orc task add <title>` | `-p`, `--no-project`, `--priority low\|normal\|high\|critical`, `-b, --body`, `--skill <name>`, `--backend claude\|codex\|cursor`, `--model <model>`, `--flow <name>` (default `orc-default`) |
| `orc task show <id>` | `--no-comments` |
| `orc task update <id>` | `--title`, `--body`, `--status`, `--priority`, `--progress 0-100`, `--tags <csv>`, `-p`, `--no-project`, `--skill`, `--flow` |
| `orc task comment <id> <text>` | `--author <name>` (default `human`) |
| `orc task done <id>` | |
| `orc task review <id>` | Submit for review |
| `orc task approve <id>` | `-c, --comment` |
| `orc task reject <id>` | `-r, --reason` |
| `orc task move <id>` | `--to <url>` (required): destination API base such as `https://orc.example.com` or loopback `127.0.0.1:7700`. Use HTTPS for remote hosts and set `ORC_TO_SECRET` or pass `--to-secret <secret>` for destination authentication. Copies the task, its comments and links, then deletes it here. See [Move a project to the server](./self-hosted.md#move-a-project-to-the-server) |
| `orc task delete <id>` | |

Status values: `todo`, `doing`, `review`, `changes_requested`, `blocked`, `done`, `cancelled`.

## Export and import

Move a project between two ORC installations. Secrets are left out and listed for re-entry. See [Move a project to the server](./self-hosted.md#move-a-project-to-the-server).

| Command | Main flags |
| --- | --- |
| `orc export` | `-p, --project <name>` (required). Writes the bundle JSON to stdout, so redirect it to a file |
| `orc import <file>` | Bundle file, or `-` to read stdin. `--overwrite` replaces a project that is already there, `--memories` imports only the memories after you read them. Prints what was imported, what needs re-entry and the new webhook secrets |

## Flows

See [Task flows](./task-flows.md).

| Command | Main flags |
| --- | --- |
| `orc flow list` | `-q, --query`, `--source builtin\|user\|project`, `--reload` |
| `orc flow show <name>` | |
| `orc flow validate` | `-f, --file <path>` or `-d, --definition <json>` |
| `orc flow create` | `-f` or `-d`, `--overwrite`, `--shadow-builtin` |
| `orc flow attach <taskId>` | `-n, --name <flow>` or `-f` / `-d` for an inline graph, `--start` |
| `orc flow status <taskId>` | Run and ledger |
| `orc flow resume <taskId>` | Resolve a human node: `-o, --outcome`, `-s, --summary`, `--var key=value` (repeatable) |
| `orc flow halt <taskId>` | `-r, --reason` |

## Attention (human requests)

See [Human requests](./human-requests.md).

| Command | Main flags |
| --- | --- |
| `orc attention list` | |
| `orc attention get <id>` | |
| `orc attention request <file>` | JSON file or `-` for stdin; `--wait` |
| `orc attention respond <id> <file>` | Answer or approval JSON; `--version <n>` |
| `orc attention acknowledge <id>` | `--version <n>` |
| `orc attention cancel <id>` | `--version <n>` |
| `orc attention snooze <id>` | `--for <duration>` (e.g. `15m`, `1h`, `3h`) or `--until <iso>`; optional `--version <n>` |
| `orc attention unsnooze <id>` | Wake immediately; optional `--version <n>` |

## Memory

Memories are short facts. Project commands use `-p, --project` and default to the active project. Use `--global` instead on list, show, add, edit, delete, history, revert and import to
target facts shared across all projects. For a global import, pass the folder explicitly
and preview it before selecting names.

Project exports stay local to the project.

```bash
orc mem list --global
orc mem show --global eta-zone
orc mem add --global eta-zone -d "Timezone for estimates" -c "Report estimates in UTC"
orc mem import ./shared-facts --global --name eta-zone
orc mem grant reviewer
orc mem revoke reviewer
```

The easiest way to share a fact is to [ask the Assistant](./assistant.md).
Direct global changes, including grants and revocations, require [operator verification](./configuration.md#global-memory-operator).
Use the persistent agent instance ID for grants. Revoking access takes effect on the next write, including in an open session.

| Command | Main flags |
| --- | --- |
| `orc mem list` | `-q, --q <text>`, `-s, --sort reads\|recent\|priority`, `-l, --limit` (default 30) |
| `orc mem show <name>` | |
| `orc mem add <name>` | `-d, --description`, `-c, --content`, `--priority 0-100` |
| `orc mem edit <name>` | `-d`, `-c`, `--priority <n\|none>`, `-r, --reason` |
| `orc mem delete <name>` | Revertible from history |
| `orc mem history <name>` | |
| `orc mem revert <name> <change-id>` | `-r, --reason`, `--expected-change-id` |
| `orc mem sources` | List native memory folders (Claude Code, Codex) |
| `orc mem import [dir]` | `-n, --name <names...>`, `--all`, `--replace <names...>`. Reads the folder on the machine running the CLI and sends the file contents |
| `orc mem export [dir]` | `-n`, `--overwrite <names...>`, `--overwrite-all`, `--dry-run`. Writes the folder on the machine running the CLI |

## Knowledge bases

Use `-p <name>` or `--project <name>` on each KB command that targets a base, document, comment, source or digest. For example, run `orc kb docs -p Beta Reference` before `orc kb add -p Beta Reference notes.md`. An explicit project requires a matching owner, even for IDs and citation handles.

Use `--no-project` to target global knowledge and `--global` to create a global KB.

By default you see the active project and global knowledge bases; with no active project, pass `-p <name>` or `--no-project` (global only). If the current folder belongs to another project, select the intended project before writing. Check ownership with `orc kb list --scope all`.

To recover misfiled documents, ask [Assistant to move them](./mcp.md#knowledge-bases).

| Command | Main flags |
| --- | --- |
| `orc kb list` | `-p`, `--no-project`, `-s, --scope default\|project\|global\|all` |
| `orc kb create <name>` | `-p`, `-g, --global`, `-d`, `--editable-by mcp,api,cli,ui\|none` |
| `orc kb editable-by <kb> <sources>` | Which call sources may change documents |
| `orc kb docs <kb>` | `-f, --folder`, `-l, --label` |
| `orc kb get <ref>` | Document ID or citation `kb:<doc>@<rev>#<n>`; `-H, --heading` |
| `orc kb search <query>` | `-p`, `--no-project`, `-s`, `-k, --kb <ids>`, `--labels`, `-m, --mode`, `-l, --limit` (default 10) |
| `orc kb evidence <query>` | Same filters as search, plus `-b, --budget <tokens>` (default 6000) |
| `orc kb add <kb> [files...]` | `--url <url>` to fetch a web page instead of files; `-t, --title`, `--path`, `--labels`, `-d` |
| `orc kb rm <document>` | |
| `orc kb reparse <document>` | |
| `orc kb refetch <document>` | Fetch a URL source again; a changed page becomes a new revision |
| `orc kb history <document>` | |
| `orc kb lines <document> [start] [end]` | Numbered lines for partial edits |
| `orc kb usage <id>` | `--doc` when the ID is a document |
| `orc kb status` | Counts, jobs, embeddings, parsers |
| `orc kb settings` | `--parser auto\|basic\|docling`, `--embedding-provider`, `--embedding-model`, `--embedding-url`, `--embedding-key` |
| `orc kb comment list\|add\|resolve\|dismiss\|reopen` | Comments on a KB or document (`--doc`) |
| `orc kb digest show\|template\|set\|run\|runs\|rm` | Inspect, configure or run a digest. For [scheduled batching](./concepts.md#scheduled-digests), use `orc kb digest set <kb> --min-items 3 --max-age-minutes 1440`. |
| `orc kb sources list\|add\|scan\|rm` | Local folders synced into a KB; `add` takes `--pattern <glob>` |
| `orc kb docling status\|install\|remove` | Optional Docling parser |

`orc kb add <kb> --url <url>` fetches a web page and stores it as an immutable cited source: the
original bytes plus the URL, fetch date and content hash, parsed like an upload (HTML becomes
Markdown).

Adding a URL the KB already has refetches it instead of creating a duplicate;
`orc kb refetch <document>` checks a stored source for changes, and a changed page becomes a new
revision that flags derived documents as stale.

A private or failed fetch leaves an open KB
comment naming the URL and the error, so the digest sees it.

Use a shareable HTTP or HTTPS link. ORC rejects embedded usernames and passwords.
The submitted URL, including its query string, is visible to KB readers. Keep access
tokens and signed links out of it.

## Jobs

| Command | Main flags |
| --- | --- |
| `orc job list` | `-p`, `--no-project` |
| `orc job add <name>` | `-c, --command`, `--action-config <json>`, `--trigger manual\|cron\|watch\|one-shot\|webhook`, `--cron <expr>`, `--watch <path>`, `--timeout` (default 300), `--retries`, `--notify never\|failure\|always`, `--enable`, `-d`, `-p`, `--no-project` |
| `orc job show <name-or-id>` | |
| `orc job update <name-or-id>` | `--name`, `-d`, `-c`, `--trigger`, `--cron`, `--timeout`, `--retries`, `--notify`, `--enabled` / `--disabled` |
| `orc job run <name-or-id>` | `-w, --wait`, `--wait-secs` (1-240) |
| `orc job runs <name-or-id>` | `-l, --limit` (default 10), `-s, --sessions`, `--logs` |
| `orc job delete <name-or-id>` | |

New jobs are disabled until `--enable` or `orc job update <job> --enabled`.

Retries are off by default. `--retries <n>` (up to 10) runs a failed job again, so only
use it for work that is safe to repeat. Each attempt is its own run in `orc job runs`.
The first retry waits about 10 seconds, and the wait doubles up to about 5 minutes.
Waiting retries survive a daemon restart, except for file-watch, webhook and channel
runs: their input is not stored, so after a restart the retry ends as failed.
A waiting webhook or channel retry is cancelled if that webhook or channel no longer
starts the job.
To stop a waiting retry, lower the job's retries or delete the job. Disabling the job also
stops it for scheduled, file-watch, webhook and channel runs, but not for runs started by
hand or through the API.
If ORC stops while an attempt is running, that attempt is marked failed on the next start
and counts as used, so the job runs again only if it has retries left.
Waiting retries of one job run one after the other, and at most
`runner.max_concurrent_jobs` (default 5) retries run at once.
A scheduled job starts no new run while one of its retries is waiting or running. With the
default overlap setting, any other new run is skipped while an attempt is running.
A scheduled job is turned off after three failures in a row. A run and its retries count
once, and skipped and cancelled runs do not count.
After an upgrade, existing jobs that already have retries above 0 start retrying.
You get one notification, after the last attempt. Skipped and cancelled runs are not
retried, flow steps follow the flow's own rules, and `orc job run --wait` returns the
first attempt's result.

## Sessions

| Command | Main flags |
| --- | --- |
| `orc session list` | `-a, --agent claude-code\|cursor\|codex`, `-n, --limit` |
| `orc session show <id>` | Show recorded, live, chat UUID, or native (`ses_...`) session details (`-e, --events`, `-s, --snapshot`, `-n, --limit`) |
| `orc session log <summary>` | `-a, --agent` (default `human`), `--agent-version` |

## Scratchpads

| Command | Main flags |
| --- | --- |
| `orc pad ls` | `-k, --kind doc\|diagram\|html`, `-p`, `--unassigned`, `-s, --session <id\|current>`, `-t, --tag`, `-q`, `-l` |
| `orc pad show <id>` | |
| `orc pad new <kind> <title>` | `-f, --file`, `-p`, `-t, --tag` (repeatable), `--no-session` |
| `orc pad pull <id> [file]` | Write the pad to disk |
| `orc pad push <id> <file>` | `-r, --if-revision <n>` |
| `orc pad rm <id>` | `--now` to delete permanently instead of scheduling it after 30 days |
| `orc pad restore <id>` | |

## Skills

See [Skills](./skills.md).

| Command | Main flags |
| --- | --- |
| `orc skill list` | `-q, --query`, `--project-id`, `--source builtin\|user`, `--limit` (1-500, default 30), `--offset`, `--reload` |
| `orc skill read <name>` | `--project-id`, `--ref <path>` |
| `orc skill create <name>` | `-c, --content`, `-f, --file`, `-d, --directory <path>` (whole folder) |
| `orc skill update <name>` | `-c` or `-f` (full `SKILL.md`), `--reason`, `--project-id` |
| `orc skill file <name> <path>` | `-c` or `-f`, `--new`, `--reason`, `--project-id` |
| `orc skill history <name>` | `--project-id` |
| `orc skill revert <name> <change-id>` | `--expected-change-id`, `--reason`, `--project-id` |
| `orc skill delete <name> --yes` | User skills only |
| `orc skill validate <directory>` | Check a folder against the Agent Skills spec |
| `orc skill export <name> <directory>` | Original `SKILL.md` plus supporting files |
| `orc skill import <source>` | GitHub repo or skills.sh link; `--list`, `-s, --skill <names...>` |
| `orc skill sync <name>` | Pull GitHub updates, keep local edits |
| `orc skill origin <name>` | Import provenance |
| `orc skill local [agent]` | `-p, --path <dir>`, `--project <name>`, `-s, --skill <names...>`, `--all` |
| `orc skill export-to <target> [names...]` | `--project`, `--overwrite <names...>`, `--overwrite-all`, `--dry-run` |
| `orc skill project-folders` | `--project <name>` |
| `orc skill projects <name>` | `--set <ids...>`, `--global` |
| `orc skill visibility` | `--hidden-skills <names...>`, `--hidden-builtins <names...>` |

`orc skill create` exits with status 1 when the server rejects the skill.

## Agents and packages

See [Reusable agent packages](./agent-packages.md).

| Command | Main flags |
| --- | --- |
| `orc agent list` | |
| `orc agent read <id>` | |
| `orc agent create <id>` | `-f, --file <path>` (APM `.agent.md`) |
| `orc agent export <id> <file>` | |
| `orc agent-package list` | |
| `orc agent-package import <directory>` | `apm.yml` or `plugin.json` package |
| `orc agent-package export <name> <directory>` | |

## Rules and hooks

See [Agent rules](./agent-rules.md).

| Command | Main flags |
| --- | --- |
| `orc rules catalog [template]` | `--workspace <path>` |
| `orc rules list` | `--workspace <path>` |
| `orc rules check <file>` | |
| `orc rules activate <file>` | `--expected <revision>`, `--reason` |
| `orc rules revert <revision>` | `--reason` |
| `orc rules install-hook <backend>` | `--target <settings-file>`, `--events <list>`, `--legacy-hooks-dir <dir>`, `--timeout-seconds` (default 10) |
| `orc rules hook <backend> <event>` | Native hook stdin/stdout entry point; called by the agent, not by hand |

## Channels

Connections, recipients and inbound rules live in **Settings → Connections →
Channels**; see [Notifications → Inbound rules](./notifications.md#inbound-rules).

| Command | Main flags |
| --- | --- |
| `orc channels list` | Connections with status, destination and rule counts |
| `orc channels rm <id>` | Stop and remove a connection with its routes, recipients and stored credentials |
| `orc channels send` | `--connection <id>`, `--target <id>`, `--text <text>`, `--thread <id>` |
| `orc channels test` | `--connection <id>`, `--sender <id>`, `--chat <id>`, `--text <text>`, `--thread <id>`, `--direct`, `--mention`, `--followup` — shows which rule would match, without running it |

## Examples

```bash
orc project add my-app -d "Customer portal" --git-remote-url https://github.com/acme/my-app.git
orc project use my-app

orc task add "Fix login redirect" --priority high --skill orc-sdlc --backend claude
orc task list -s doing
orc task show 3f9k2a

orc mem add deploy-window -d "When deploys are allowed" -c "Weekdays 09:00-16:00 UTC only"

orc job add nightly-backup --trigger cron --cron "0 22 * * *" -c "./scripts/backup.sh" --enable
orc job run nightly-backup --wait

orc kb search "rollback procedure" -l 5
orc --json task list --no-project
```

## Installation identity

`orc installation` prints the stable ID stored in
`<ORC_HOME>/identity/identity.json`. Keep this file with your backup when
restoring an installation. A new runtime ID is still generated on each daemon
start. Neither ID is a credential.

For an independent clone, stop the copied daemon. Point `ORC_HOME` at the **copy** and run `orc installation --clone-of <source-id>` before startup. This changes the ID only. Review credentials separately.
