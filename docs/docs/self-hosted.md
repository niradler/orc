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

## Sessions and remote execution

[Send to host](./session-handoff.md) pushes a Git snapshot including uncommitted and untracked files. Review the files first. Running processes stay on the source host. Check the destination folder before resuming.

## Back up and restore

Stop writes or create a consistent volume snapshot before backing up the persistent data volume. Preserve the database and its associated configuration, secret key and knowledge files together. Store backups encrypted and restrict access to them; they may contain conversation and project data.

To restore, stop ORC, restore the complete volume snapshot to the data volume, then start ORC and verify health and representative projects. Do not restore only the database while leaving out its secret key or related files. Test recovery periodically on an isolated copy.

## Related

See [Install](./install.md) for deployment methods and [Configuration](./configuration.md) for environment variables, authentication, ports and storage paths.

## Private dev previews

Forward only trusted services. Preserve the original host, URL path, streaming responses and WebSocket upgrades at your proxy. Hostname routing also needs wildcard DNS and TLS. Apply access controls to preview hosts and disable shared caching of authenticated responses.
