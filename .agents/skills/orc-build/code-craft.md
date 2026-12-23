# ORC code craft and repository structure

## Package map and ownership

ORC is a Bun TypeScript strict/ESM workspace under `packages/`. Respect dependency direction so changes stay clean and `ci:pr` domain scoping stays sharp:

| Package                                                                               | Owns                                                                                                               |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `@orcai/core` (`packages/core`)                                                         | Shared Zod contracts, types (`@orcai/core/types`), IDs (`ulid()` from `@orcai/core/ids`), config, pure domain helpers  |
| `@orcai/db` (`packages/db`)                                                             | Drizzle SQLite schema, idempotent migrations, persistence stores                                                   |
| `@orcai/agent-runtime` (`packages/agent-runtime`)                                       | Agent backends (Claude, Codex, OpenCode, Pi, ACP/ACPX), human-request bridge, session execution                    |
| `@orcai/api` (`packages/api`)                                                           | Hono REST + OpenAPI routes, chat/session orchestration, event streams                                              |
| `@orcai/mcp` (`packages/mcp`)                                                           | MCP tool definitions and handlers calling ORC services                                                             |
| `@orcai/sdk` (`packages/sdk`)                                                           | Generated OpenAPI TypeScript types (`packages/sdk/src/openapi.gen.ts`) — regenerate with `bun run sdk:generate`    |
| `@orcai/web` (`packages/web`)                                                           | React 19 + Vite + Tailwind web dashboard (see `orc-ui`)                                                            |
| `orc-ai` (`packages/cli`)                                                             | CLI & daemon bundle with embedded web assets (`@anthropic-ai/claude-agent-sdk`, `sqlite-vec`, `zod` stay external) |
| `@orcai/desktop` (`packages/desktop`)                                                   | Electron shell wrapping the daemon and web app                                                                     |
| `@orcai/runner`, `@orcai/task-service`, `@orcai/knowledge`, `@orcai/channels`, `@orcai/gateway` | Flows/jobs, task services, KB/memory, channel adapters, gateway runtime                                            |

## Structural rules

- Put an agent's role and capability examples in its APM agent profile. Reserve skills for reusable procedures. Check the effective prompt on both existing and fresh installations, including a user-edited profile.
- Use structured job settings and a deterministic check before allocating a worker. Route the result through the flow engine. A prompt rewrite must not change the schedule. Test idle, due, failed and manual runs.
- Start with the shared tool catalog. Add platform-specific tools only for the originating client. A desktop watching a web conversation grants no control to the web turn. Keep file links and attachments usable on both platforms.
- Enforce permission changes in the API using the authenticated caller, direct spawn relationship and current permission ceiling. Treat discovery and authorization as separate checks.
- When retiring a tool, remove its callable name from every dispatch path. Keep legacy transcript rendering isolated from execution. Confirm any requested compatibility exception with the user.
- **Reuse first**: trace existing modules, hooks, routes, and shared Zod schemas before adding new abstractions. Prefer generic, extensible flows over one-off branches.
- **Register handlers** in the existing catalog with a typed factory. Keep each name, input schema, defaults and handler together. Dispatch by registered key after shared authorization and validation. Reject duplicate keys and unknown operations. For MCP, use `packages/mcp/src/define-tool.ts` as in `session-tools.ts` and spread the new definitions into `toolDefinitions`. Do not extend a chain of tool-name comparisons.
- **Use enums for closed sets** such as operation names, states and modes. Reuse the shared Zod enum and its `.enum` members for wire values, infer the type, and keep serialized values stable. Use a named enum for internal discriminators. Keep free-form user values as strings.
- **Contracts live in `@orcai/core`**: define request/response/domain shapes once with Zod, infer TypeScript types from them, and import those types across `db`, `api`, `mcp`, and `web`.
- **Database changes**: add idempotent migrations (`PRAGMA table_info` + `ALTER TABLE` or schema migration) so existing local `~/.orc/orc.db` files upgrade cleanly without data loss.
- **API contract sync**: after adding or modifying any OpenAPI route or schema, run `bun run sdk:generate` and commit `packages/sdk/src/openapi.gen.ts`.
- **Imports and exports**: keep imports at the top of the file (except genuine dynamic `import()`); avoid barrel re-exports (`index.ts` re-export chains).
- **Formatting and hygiene**: run `bun run check` (Biome) and `bun run knip:deps` (unused/unlisted dependencies).
- **Knowledge loop boundary**: when modifying memory, KB digest, KB comment, or instruction-history code, read `docs/internal/knowledge-loop.md`. Never inject KB content or summaries into startup context or runner prompts.

## Docs over comments

- **Do not add comments that narrate code** or explain _what_ a function, variable, or block does. Use clear names and small focused helpers instead.
- Reserve inline comments strictly for non-obvious invariants, subtle concurrency/platform traps, or external protocol quirks that would otherwise cause the next editor to break working behavior.
- Put user-visible behavior (CLI commands/flags, MCP tools, REST routes, config keys, env vars, install/deploy steps) in the matching `docs/docs/` page in the same PR. Add new pages to `docs/.vitepress/config.ts`, use relative links (`./cli.md`), and verify with `bun run docs:build`.
- Put internal design specs and troubleshooting notes in `docs/internal/` (kept in repo, not published).

## Private local references (`./.examples/`)

The gitignored `./.examples/` directory (or sibling checkout `../.examples/`) holds local reference projects for research.

- **Use it to think, never to copy**: inspect reference projects to discover approaches, compare architecture trade-offs, spot edge cases, and study interaction details. Synthesize a cleaner, ORC-native design tailored to ORC's contracts and `DESIGN.md`.
- **Strict zero-leak rule**: never mention any reference project's name, repository, folder name, URL, or file path anywhere that can leave your machine — not in source code, comments, tests, commit messages, PR titles, PR bodies, PR comments, docs, or GitHub issues.
- Run `bash .agents/skills/orc-build/scripts/pr-preflight.sh` before opening a PR; it automatically scans your branch diff against local `.examples/` directory names to catch accidental leaks.
- The scan checks introduced content, changed paths and commit messages so removing old text is allowed. Known Git/agent tooling metadata directories are excluded; hidden reference projects remain protected.
