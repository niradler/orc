# Self-hosted ORC

Self-hosting is optional. Use the [desktop app](./install.md) for a single-machine setup. Run ORC on a server when you need a shared dashboard or remote execution, and keep the server reachable only through a trusted network or authenticated HTTPS proxy.

## Deploy with Docker Compose

1. Start with the [Docker setup and Compose file](./install.md#docker). Prepare a persistent data volume.
2. Set a strong `ORC_API_SECRET` and any provider credentials in a protected environment file.
3. Bind the published port to loopback unless a reverse proxy is providing authenticated HTTPS.
4. Start with `docker compose up -d` and check `http://127.0.0.1:7700/api/health`.
5. Sign in to the dashboard with the API secret, then configure projects and agents.

| Mount | What to keep |
| --- | --- |
| `/data` | Database, settings, secret key, knowledge files and logs |
| `/home/bun` | Agent sign-ins, session history and user flows |
| Repository folders | Use their container paths when creating projects. |

Without authentication, all endpoints are open, including job execution. Never expose an unauthenticated server to a network. See [Configuration: authentication](./configuration.md#authentication).

## Authenticate remote clients

Sign in with the server secret, then issue expiring tokens under **Settings → Security**. Keep them in a secret manager and send them only over HTTPS. Rotating the server secret revokes tokens.

Use a TLS reverse proxy for public or shared access. Forward requests to the loopback-bound ORC service and preserve authorization headers. Restrict proxy access and configure trusted network controls at the proxy. Do not use the container's internal bind address as a public exposure setting.

## Connect a laptop

For remote MCP clients, point the integration at the server's HTTPS `/mcp` endpoint and authenticate with a token. Scope the connection to the intended project. The dashboard can be opened in a browser; a local desktop app remains attached to its local installation unless configured for the remote endpoint.

Keep local and server projects distinct: a project path is interpreted on the execution host. A laptop folder is not automatically available inside the server container. To run work remotely, mount or clone the repository on the server and select that server-side path.

## Move a project to the server

Set the destination token in `ORC_API_SECRET` for the import command only. Export the project on the laptop and import the bundle on the server. Point the second command at the server with `ORC_API_BASE` and `ORC_API_SECRET`, or an access token.

```bash
orc export -p my-app > bundle.json
ORC_API_BASE=https://orc.example.com orc import bundle.json
```

The bundle carries the project's settings (folder, Git remote, tags, worker limit), its tasks with status, comments and links, memories, jobs, webhooks, flows and agent rules, and the chat channels that target the project. If the project is already on the server, the import stops and says what it would replace. Add `--overwrite` to update the matching project, tasks and jobs.

Memories shape what agents do, so the first import holds them back. Read them in the bundle, then import them:

```bash
ORC_API_BASE=https://orc.example.com orc import bundle.json --memories
```

Comments on memories come with them.

Only import bundles from trusted sources. Review commands, flows, paths and free text before sharing or importing them. These can contain sensitive data. Webhook signing secrets and tokens, channel credentials, secret job environment values and project secrets are not written to the bundle. `orc export` lists them, and `orc import` repeats the list under `Needs re-entry`:

| Needs re-entry | What to do on the server |
| --- | --- |
| Webhook `secret` and `token` | `orc import` issues a new pair for each webhook it creates and prints it once. Update the sender, for example the GitHub webhook configuration, with the new secret. |
| Channel credentials | Imported channels that need a credential are disabled. Enter the credential under **Settings → Connections → Channels** and enable the connection. |
| Job environment values | Add the values to the job's environment on the server. Secret entries appear in the list by name. |
| Project secrets | Add each name under the project's **Secrets** step in **Projects**, or under **Settings → Workspace → Secrets**. Jobs whose environment references `project/<name>` run once the secret exists. |

Import disables task auto-start, imported jobs, new webhooks, new channels and imported rules. Review them before enabling them. Existing channels are skipped. Flows are installed in the ORC user flow directory. Paths inside the bundle are laptop paths. Before running jobs on the server, check each job's working folder, watch path and host setting, the project's folder and the folder of any imported agent rule. Rules are skipped when their folder does not exist on the server. Agent routines, sessions, GitHub sync state and the project's execution host stay on the laptop.

To move a single task instead of the whole project, run `orc task move <id> --to https://orc.example.com`. The task, its comments and its links are copied to the destination, then the task is deleted on the laptop. Set `ORC_TO_SECRET` for an authenticated destination. The source token is never reused automatically. Use HTTPS outside loopback. If the task ID already exists, the move stops. If a link cannot be restored or verification fails, check both copies before retrying.

`orc mem export` and `orc mem import` read and write the memory folder on the machine running the CLI and send the file contents to the server, so the same commands move memories between installations.

## Sessions and remote execution

[Send to host](./session-handoff.md) pushes a Git snapshot including uncommitted and untracked files. Review the files first. Running processes stay on the source host. Check the destination folder before resuming.

## Back up and restore

Stop writes or create a consistent volume snapshot before backing up the persistent data volume. Preserve the database and its associated configuration, secret key and knowledge files together. Store backups encrypted and restrict access to them; they may contain conversation and project data.

To restore, stop ORC, restore the complete volume snapshot to the data volume, then start ORC and verify health and representative projects. Do not restore only the database while leaving out its secret key or related files. Test recovery periodically on an isolated copy.

### Go back to an older version

ORC stores the tool activity of a chat in its own table. Always run `orc doctor restore-chat-format` before you start an older version. Without it, the older version shows no tool activity in those chats, and continuing one can lose some for good: when the older version adds an item to an existing message, such as an interrupted status, that item replaces the message's saved activity at the next save in the newer version. To go back without losing any:

1. Stop ORC with `orc daemon stop` and close the desktop app.
2. With the newer version still installed, run `orc doctor restore-chat-format`.
3. Install the older version, then start it.

The command stops without changing anything while another program has the database open. Each chat changes on its own, so you can run it again after an interruption.

The first start of the newer version also saves a copy of the database as it was, in `backups/<database name>-before-chat-activity.db` next to the database. Chats written after that start are not in it. ORC never deletes this copy. Delete it once you no longer need it.

## Related

See [Install](./install.md) for deployment methods and [Configuration](./configuration.md) for environment variables, authentication, ports and storage paths.

## Private dev previews

Forward only trusted services. Preserve the original host, URL path, streaming responses and WebSocket upgrades at your proxy. Hostname routing also needs wildcard DNS and TLS. Apply access controls to preview hosts and disable shared caching of authenticated responses.
