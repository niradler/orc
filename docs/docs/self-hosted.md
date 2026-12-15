# Self-hosted ORC

Self-hosting is optional. Use the [desktop app](./install.md) for a single-machine setup. Run ORC on a server when you need a shared dashboard or remote execution, and keep the server reachable only through a trusted network or authenticated HTTPS proxy.

## Deploy with Docker Compose

1. Start with the [Docker setup and Compose file](./install.md#docker). Prepare a persistent data volume.
2. Set a strong `ORC_API_SECRET` and any provider credentials in a protected environment file.
3. Bind the published port to loopback unless a reverse proxy is providing authenticated HTTPS.
4. Start with `docker compose up -d` and check `http://127.0.0.1:7700/api/health`.
5. Sign in to the dashboard with the API secret, then configure projects and agents.

The `/data` volume holds the database, configuration, secret key, knowledge originals and logs. Mount `/home/bun` separately if agent CLI logins, session histories and user flows should persist. Mount repository folders into the container and use their container paths as project folders. Agent credentials are not included in the image; configure each provider securely.

Without authentication, all endpoints are open, including job execution. Never expose an unauthenticated server to a network. See [Configuration: authentication](./configuration.md#authentication).

## Authenticate remote clients

Use the server secret for initial sign-in and create revocable access tokens for agents and scripts in **Settings → Security**. Send the token as a bearer credential over HTTPS. Tokens expire; rotating the server secret revokes them. Keep the secret and tokens in a secret manager or protected environment, never in a URL or source file.

Use a TLS reverse proxy for public or shared access. Forward requests to the loopback-bound ORC service and preserve authorization headers. Restrict proxy access and configure trusted network controls at the proxy. Do not use the container's internal bind address as a public exposure setting.

## Connect a laptop

For remote MCP clients, point the integration at the server's HTTPS `/mcp` endpoint and authenticate with a token. Scope the connection to the intended project. The dashboard can be opened in a browser; a local desktop app remains attached to its local installation unless configured for the remote endpoint.

Keep local and server projects distinct: a project path is interpreted on the execution host. A laptop folder is not automatically available inside the server container. To run work remotely, mount or clone the repository on the server and select that server-side path.

## Sessions and remote execution

Use session handoff to send supported local conversation context to the server. **Send to host** pushes a Git snapshot including uncommitted and untracked changes. Review it for private files first. Running processes stay on the source host. For remote agents, configure an SSH host or run the agent in the container with its own credentials. Check the execution host and folder in the session before issuing commands. See [Session handoff](./session-handoff.md) and [Terminal workspace](./terminal-workspace.md).

## Back up and restore

Stop writes or create a consistent volume snapshot before backing up the persistent data volume. Preserve the database and its associated configuration, secret key and knowledge files together. Store backups encrypted and restrict access to them; they may contain conversation and project data.

To restore, stop ORC, restore the complete volume snapshot to the data volume, then start ORC and verify health and representative projects. Do not restore only the database while leaving out its secret key or related files. Test recovery periodically on an isolated copy.

## Related

See [Install](./install.md) for deployment methods and [Configuration](./configuration.md) for environment variables, authentication, ports and storage paths.

## Private dev previews

Forward only trusted services. Preserve the original host, URL path, streaming responses and WebSocket upgrades at your proxy. Hostname routing also needs wildcard DNS and TLS. Apply access controls to preview hosts and disable shared caching of authenticated responses.
