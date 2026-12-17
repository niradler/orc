# @orcai/sdk

TypeScript client for the [ORC](https://github.com/niradler/orc) HTTP API. Works in Node 18+ and Bun. The package is self-contained: no `@orcai/core` install is required.

## Install

```bash
npm install @orcai/sdk
```

## Quick start

```ts
import { createOrcClient } from "@orcai/sdk";

const orc = createOrcClient();
const { data, error } = await orc.health.check();

if (error) throw new Error(`${error.code}: ${error.error}`);
console.log(data?.version);
```

Point it at a running installation by passing the origin and secret:

```ts
const orc = createOrcClient({
  baseUrl: "http://127.0.0.1:7700",
  secret: process.env.ORC_API_SECRET,
});
```

## Configuration

`createOrcClient` resolves its settings in this order:

1. The `baseUrl` and `secret` options.
2. `ORC_API_BASE` (origin, no `/api`), then `ORC_API_HOST` and `ORC_API_PORT`.
3. `ORC_API_SECRET`.
4. `config.json` inside `ORC_HOME` (default `~/.orc`).
5. Default `http://127.0.0.1:7700`.

The client never sends the secret to a workspace directory. Only the global ORC config is read, matching the server.

## Options

| Option           | Purpose                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| `baseUrl`        | API origin, without `/api`                                               |
| `secret`         | Bearer secret or access token                                            |
| `project_id`     | Active project for knowledge scope                                       |
| `kbOwner`        | Require exact KB ownership on targeted calls; `null` selects global only |
| `actor`          | `{ name, session_id }` attribution for knowledge reads and writes        |
| `source`         | Call source for knowledge edit rights (`api` by default)                 |
| `memoryOperator` | Operator credential for global memory writes                             |

## Results and errors

Every call returns `{ data, error }`. Check `error` before using `data`.

```ts
const { data, error } = await orc.tasks.list({ status: "doing" });

if (error) {
  // error.code is the HTTP code or NETWORK_ERROR
  console.error(error.code, error.error);
} else {
  for (const task of data.tasks) console.log(task.title);
}
```

## Resources

| Namespace                                    | What it covers                                   |
| -------------------------------------------- | ------------------------------------------------ |
| `health`, `system`, `backends`               | Health, about, restart, agent backend readiness  |
| `tasks`                                      | Tasks, comments, links and attached flows        |
| `sessions`                                   | Sessions, messages, sends, handoffs and archives |
| `projects`                                   | Projects and their settings                      |
| `flows`                                      | Flow definitions and runs                        |
| `jobs`                                       | Jobs, runs and schedules                         |
| `skills`, `agentPackages`                    | Skills, imports, exports and agent packages      |
| `agents`, `agentInstances`                   | Agent definitions and remote instances           |
| `memories`, `scratchpads`                    | Project and global memory, scratchpads           |
| `kb`                                         | Knowledge bases, documents, search and digests   |
| `channels`, `notifications`, `push`          | Channels, notification inbox and push devices    |
| `proxies`, `handoffs`, `humanRequests`       | Port forwards, handoffs and human input          |
| `projectSecrets`, `rules`                    | Project secrets, rule policies and revisions     |
| `usage`, `tags`, `audit`, `settings`, `chat` | Usage, tags, audit log, settings and chat        |

Methods mirror the REST routes. `GET /openapi.json` on any installation lists every route and schema.

## Pagination

List endpoints take `limit` and `offset` and return `next_offset`. Follow it until it is `null`.

```ts
let offset: number | undefined;
do {
  const { data } = await orc.projects.list({ limit: 50, offset });
  for (const project of data?.projects ?? []) console.log(project.name);
  offset = data?.next_offset ?? undefined;
} while (offset !== null);
```

## Requirements

- Node 18 or later, or Bun.
- A reachable ORC API. Set `ORC_API_SECRET` on both the server and the client.

## Documentation

- API and SDK guide: https://niradler.github.io/orc/docs/api
- Source and issues: https://github.com/niradler/orc

## License

MIT
