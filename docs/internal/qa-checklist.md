# ORC QA Checklist

> **Version tested:** 0.1.17
> **Last run:** 2026-04-14
> **Method:** Automated e2e - `bash scripts/e2e.sh` starts API on isolated port, runs CLI + curl against it
> **Test DB:** ephemeral (`/tmp/orc-e2e-*.db`), auth via random secret per run

---

## How to Run

```bash
# Automated (recommended) - runs full suite, reports pass/fail
bash scripts/e2e.sh

# Manual - start isolated API + CLI
PORT=9742
SECRET="my-test-secret"
DB="/tmp/orc-qa-test.db"
ORC_API_PORT=$PORT ORC_API_SECRET=$SECRET ORC_DB_PATH=$DB bun run packages/api/src/index.ts &
ORC="bun run packages/cli/src/index.ts --port $PORT --secret $SECRET --db $DB"
curl -s -H "Authorization: Bearer $SECRET" http://127.0.0.1:$PORT/health
```

---

## Legend

- [x] = PASS
- [ ] = FAIL (see notes)
- [~] = PARTIAL (works with caveats)

---

## 1. Server & Infrastructure

### 1.1 Health & Status

- [x] `GET /health` returns `{"status":"ok","version":"...","uptime":N}`
- [x] `orc status` shows API status, task counts, job counts, memory counts
- [x] `orc home` shows ORC home dir, DB path, config, daemon state
- [x] `orc --version` returns correct version

### 1.2 Authentication

- [x] Auth disabled by default when no `ORC_API_SECRET` / `api.secret` configured
- [x] Request without token returns `401 Unauthorized` (when secret set)
- [x] Request with wrong token returns `401 Unauthorized`
- [x] Request with correct token succeeds
- [ ] `GET /docs` (Swagger UI) requires auth - should be public for dev convenience

### 1.3 OpenAPI Spec

- [x] `GET /openapi.json` returns valid OpenAPI 3.1.0 spec
- [x] Spec includes all route paths

### 1.4 Build Health

- [x] `bun typecheck` - all 9 packages pass
- [~] `bun check` (biome lint) - 2 warnings (`noExplicitAny` on `globalThis as any` in `static.ts` and `bin-entry.ts` - unavoidable for embedding)
- [x] `bun test` - 352 pass, 0 fail

---

## 2. Project Management

### 2.1 Project CRUD

- [x] `orc project add <name> -d "desc" --tags "a,b"` creates project
- [x] `orc project list` shows projects with status, task/mem/job counts
- [x] `orc project show <name>` shows project details
- [x] `orc project update <name> -d "..." --status active` updates fields
- [x] `orc project archive <name>` sets status to archived
- [x] `orc project delete <name>` deletes project
- [x] `orc project list -t <tag>` filters by tag
- [x] `orc project list --status <s>` filters by status

### 2.2 Active Project

- [x] `orc project use <name>` sets active project
- [x] `orc project use <name> --clear` clears active project
- [x] Active project scopes task/mem/job commands automatically

### 2.3 Project API

- [x] `GET /projects` lists projects
- [x] `GET /projects/{id}` returns project by ID
- [x] `POST /projects` creates project
- [x] `PATCH /projects/{id}` updates project
- [x] `DELETE /projects/{id}` deletes project
- [x] `GET /projects/by-name/{name}` finds project by name (case-insensitive)
- [x] `GET /projects/{id}/summary` returns task/memory/job counts
- [x] `POST /projects/{id}/comments` adds comment to project
- [x] `GET /projects/{id}/comments` lists project comments

---

## 3. Task Management

### 3.1 Task CRUD

- [x] `orc task add <title> -p <project> --priority high -b "body"` creates task
- [x] `orc task add <title> --no-project` creates unscoped task
- [x] `orc task show <id>` shows full task details (short ID suffix works)
- [x] `orc task update <id> --title/--body/--status/--priority/--progress/--tags` updates fields
- [x] `orc task delete <id>` deletes task
- [x] `orc task list` lists tasks grouped by status
- [x] `orc task list --flat` lists tasks ungrouped
- [x] `orc task list -p <project>` filters by project
- [x] `orc task list -s <status>` filters by status
- [x] `orc task list -t <tag>` filters by tag
- [x] `orc task list --no-project` shows all tasks across projects

### 3.2 Task Status Flow (HITL)

- [x] `todo → doing` via `task update --status doing`
- [x] `doing → review` via `task review <id>`
- [x] `review → changes_requested` via `task reject <id> -r "reason"`
- [x] `changes_requested → doing` via `task update --status doing`
- [x] `doing → review → done` via `task review` then `task approve`
- [x] `task approve -c "comment"` adds approval comment
- [x] Invalid transitions are blocked (e.g. `todo → done` returns error)

### 3.3 Batch Create

- [x] `POST /tasks/batch` with `ref` + `depends_on` creates tasks with links
- [x] Returns mapping of ref → ID

### 3.4 Task Links

- [x] `POST /tasks/{id}/links` creates a link (`blocks` type)
- [x] `GET /tasks/{id}/links` lists links (both directions)
- [x] `DELETE /tasks/{id}/links/{linkId}` removes a link
- [x] Batch-created dependencies appear as links

### 3.5 Task Comments

- [x] `POST /tasks/{id}/comments` with `{"content":"...","author":"..."}` creates comment
- [x] `GET /tasks/{id}/comments` lists comments

### 3.6 Task API

- [x] `GET /tasks` with query params (status, project_id, tag, limit)
- [x] `GET /tasks/{id}` returns task by ID
- [x] `POST /tasks` creates task
- [x] `PATCH /tasks/{id}` updates task
- [x] `DELETE /tasks/{id}` deletes task
- [ ] **No pagination** - `offset` param is silently ignored (no cursor/page support)

---

## 4. Memory Management

### 4.1 Memory CRUD (CLI)

- [ ] `orc mem add <name> -d <description> -c <content> --priority 60 -p <project>` creates a memory
- [ ] `orc mem add` rejects a non lowercase-hyphenated name and content over the cap (suggests a skill)
- [ ] `orc mem list` lists memories by reads; `--sort recent|priority` and `-q <text>` work
- [ ] `orc mem list -p <project>` scopes to a project
- [ ] `orc mem show <name>` shows the full memory
- [ ] `orc mem edit <name>` updates description/content/priority with a reason
- [ ] `orc mem delete <name>` deletes the memory
- [ ] `orc mem sources` lists native memory folders and marks the project's Claude folder
- [ ] `orc mem export <codex notes dir>` writes notes without `MEMORY.md`; `orc mem import` reads plain `# heading` Codex notes, dropping the date prefix from the name
- [ ] `orc mem import [dir]` previews statuses; `--all` imports new only; a one-letter copy shows `[duplicate]` with its match; `--replace <name>` updates with history
- [ ] `orc mem export [dir] --dry-run` compares; export writes `<name>.md` with frontmatter and updates `MEMORY.md`; rerun reports identical
- [ ] `orc skill local --path <dir>` scans a folder; near copies and renamed copies are flagged and not importable
- [ ] `orc skill export-to <agent|dir> <names...>` writes `SKILL.md` folders; existing folders need `--overwrite`; a backup is kept
- [ ] Skills export/import dialogs list each project's checkout skill folders (from the project scope and local session git roots, worktrees folded in); `--project <name>` on `export-to` / `local` targets `<repo>/.claude/skills` or `<repo>/.agents/skills`
- [ ] `orc mem history <name>` lists changes; `orc mem revert <name> <change-id> --expected-change-id <latest-change-id> -r <reason>` restores

### 4.2 Memory API

- [ ] `POST /memories` creates a memory (201; 409 on duplicate name)
- [ ] `GET /memories?project_id&q&sort&limit` lists memories with read counts
- [ ] `GET /memories/{name}?project_id` reads a memory and counts the read for `X-Orc-Source`
- [ ] `PATCH /memories/{name}` updates description/content/priority
- [ ] `DELETE /memories/{name}?project_id` deletes the memory (204)
- [ ] `GET /memories/{name}/history` and `POST /memories/{name}/revert` restore earlier states
- [ ] **No pagination** - no offset/cursor support

---

## 5. Job Management

### 5.1 Job CRUD

- [x] `orc job add <name> -c "command" --trigger manual -p <project>` creates job
- [x] `orc job add <name> -c "command" --trigger cron --cron "*/30 * * * * *"` creates cron job
- [x] `orc job list` shows jobs with trigger type and run count
- [x] `orc job show <name>` shows full job details
- [x] `orc job update <name> -d "..." --timeout 60` updates job
- [x] `orc job update <name> --disabled` disables job
- [x] `orc job update <name> --enabled` enables job
- [~] `orc job delete <name>` - fails if sessions reference job_runs (FK constraint without cascade)

### 5.2 Job Execution

- [x] `orc job run <name>` triggers job, returns run ID
- [x] `orc job runs <name>` lists runs with status and duration
- [x] `orc job runs <name> --logs` shows stdout/stderr per run
- [x] `orc job runs <name> --sessions` shows linked agent sessions per run
- [x] Job stdout captured and stored as log lines

### 5.3 Job API

- [x] `GET /jobs` lists jobs
- [x] `GET /jobs/{id}` returns job details
- [x] `POST /jobs` creates job
- [x] `PATCH /jobs/{id}` updates job
- [~] `DELETE /jobs/{id}` - 500 if sessions reference job_runs (missing cascade on sessions.job_run_id)
- [x] `POST /jobs/{id}/trigger` triggers job
- [x] `GET /jobs/{id}/runs` lists runs
- [x] `GET /jobs/{id}/runs/{runId}/logs` returns log lines

---

## 6. Skills

### 6.1 Skill Discovery

- [x] `orc skill list` shows all built-in skills
- [x] `orc skill list -q "orc"` searches by keyword
- [x] `orc skill list --source builtin` filters by source
- [x] `orc skill list --reload` forces cache rebuild
- [x] `orc skill read <name>` shows full skill content + metadata

### 6.2 User Skills

- [x] `orc skill create <name> -c "content"` creates user skill _(fixed: validates frontmatter before writing file)_
- [x] User skills discoverable after creation via `skill list` and `skill read`
- [x] `POST /skills` API creates skill file on disk (returns CONFLICT on duplicate)

### 6.3 Skill API

- [x] `GET /skills` lists skills with optional search/source filter
- [x] `GET /skills/{name}` reads skill content
- [x] `POST /skills` creates user skill

---

## 7. Sessions

### 7.1 Session CLI

- [x] `orc session list` shows recent sessions (ID, agent, when, summary)
- [x] `orc session list -a <agent>` filters by agent name
- [x] `orc session show <id>` shows session detail
- [x] `orc session show <id> -e` shows session events
- [x] `orc session log <summary> -a <agent> --agent-version <v>` logs a session

### 7.2 Session API

- [x] `GET /sessions` lists sessions with agent/job_run filtering
- [x] `GET /sessions/{id}` returns session detail with events

---

## 8. MCP Tool Proxy (`POST /mcp/tool`)

### 8.1 Context & Search

- [x] `context` - returns active tasks + top memories by priority + last session
- [ ] `memory_list` with `args.q` - finds matching memories
- [x] `search` (unified) with `args.query` - searches across knowledge bases, tasks and memories
- [x] `project_list` - returns all projects

### 8.2 Memory Tools

- [ ] `memory_create` - creates a memory
- [ ] `memory_read` - reads a memory by name
- [ ] `memory_update` - updates memory fields with a reason
- [ ] `memory_delete` - deletes a memory
- [ ] `memory_read` history / `memory_update` revert - lists changes and restores an earlier state

### 8.3 Task Tools

- [x] `task_create` - creates task
- [x] `task_list` - lists tasks
- [x] `task_get` - fetches task by ID(s)
- [x] `task_update` - updates task with status + comment
- [x] `task_create` with `tasks` - creates tasks with dependencies

### 8.4 Job Tools

- [x] `job_status` without `run_id` - lists jobs
- [x] `job_run` - triggers job by name
- [x] `job_status` - returns run status/exit code

### 8.5 Skill Tools

- [x] `skill_list` - lists skills
- [x] `skill_read` - reads full skill content
- [x] `skill_create` - creates user skill

### 8.6 Session Tools

- [x] `session_event` - records event
- [x] `session_snapshot` - builds XML snapshot
- [x] `session_restore` - restores session context
- [x] `session_log` - logs session summary

---

## 9. Knowledge

### 9.1 Knowledge API

- [x] `GET /knowledge/status` - returns collections, doc count, dbPath, searchMode
- [x] `GET /knowledge/collections` - lists collections
- [x] `POST /knowledge/collections` with `{"name":"...","path":"..."}` - adds and indexes collection
- [x] `DELETE /knowledge/collections/{name}` - removes collection
- [x] `GET /knowledge/search?q=<query>` - searches documents (BM25)
- [x] `GET /knowledge/documents/{id}` - returns full document by docid
- [ ] **BUG: `POST /knowledge/update`** (re-index) returns 500 Internal Server Error

### 9.2 Embed (hybrid search)

- [x] Auto-embed on collection add when `search_mode === "hybrid"`
- [x] Auto-embed on knowledge update when hybrid mode configured
- [ ] **Not tested:** Full hybrid search flow (requires embedding model setup)

---

## 10. Tags

- [x] `GET /tags` returns tag list with counts _(fixed: removed nonexistent `prompts` table reference)_
- [x] `GET /tags?resource_type=task` filters by resource type

---

## 11. Gateway

- [x] `GET /gateway/status` - returns gateway state
- [x] `orc gateway status` - shows "Gateway not running"
- [x] `orc gateway send --platform telegram --chat 12345 --text "test"` - returns appropriate error
- [ ] **Not tested:** Live Telegram/Slack integration (requires external setup)

---

## 12. Daemon

- [x] `orc daemon status` - shows "No scheduled jobs" when none defined
- [ ] **Not tested:** `orc daemon start` / `orc daemon stop` (would conflict with running server)

---

## 13. Schema

- [x] `orc schema --list` lists all available schemas
- [x] `orc schema task` outputs Task schema JSON

---

## 14. Web Dashboard (`packages/web`)

React SPA replacing the removed TUI - all TUI views plus Dashboard, Settings, Kanban board, and a live chat panel.

**Two ways to run it:**

1. **Production**: `orc daemon start` (or `orc api`) - the API server hosts the prebuilt SPA at `/`. Endpoints exposed at both `/api/*` (used by the dashboard) and root `/*` (legacy SDK/CLI/MCP). The CLI build copies `packages/web/dist/` → `packages/cli/dist/web/` so the published `orc-ai` package ships with the dashboard included.
2. **Frontend dev**: `bun run --filter @orcai/web dev` - Vite hot-reload on `ORC_WEB_PORT` (default 3077), proxying `/api/*` → `ORC_API_PORT`.

### 14.1 Build & Dev

- [x] `bun run --filter @orcai/web dev` - starts Vite with hot reload
- [x] `bun run --filter @orcai/web build` - `tsc -b` + `vite build` produces `dist/`
- [x] `bun run --filter @orcai/web typecheck` - no errors
- [x] `bun run --filter orc-ai build` - bundles CLI **and** copies web dist into `packages/cli/dist/web/`
- [x] `bun run packages/cli/dist/index.js api` then `curl http://localhost:7700/` returns `index.html`
- [x] Same bundled server: `curl /api/health` → 200 (web prefix), `curl /health` → 200 (legacy prefix)

### 14.2 Views

All views scope to the sidebar project selector. `"All Projects"` → no filter, `"Unassigned"` → `project_id IS NULL`, specific project → exact match.

- [x] **Dashboard** - counts (tasks, jobs, memories, sessions) + stat cards
- [x] **Tasks** - table + detail sheet + create dialog with project Select
- [x] **Kanban** - `todo | doing | blocked | review | done` columns with drag-and-drop (`@dnd-kit`). Invalid transitions snap back.
- [x] **Jobs** - list + detail sheet + run history + create dialog
- [x] **Memories** - list + create dialog + search
- [x] **Projects** - CRUD (create/edit/archive/delete)
- [x] **Sessions** - session log viewer with detail sheet
- [x] **Knowledge** - collections + search
- [x] **Skills** - skill library browser
- [x] **Settings** - sign-in sets an HttpOnly `orc_session` cookie; Security creates API access tokens

### 14.3 Chat Panel

- [x] `POST /api/chat/stream` - SSE round-trip spawning `acpx` (claude | codex | gemini | copilot)
- [x] Clear error surfaced when `acpx` not on PATH (503)
- [x] Cancel button aborts stream and kills child process
- [x] Agent name validated against `^[a-z][a-z0-9-]{0,31}$` (prevents argv injection)

### 14.4 Playwright E2E

Selectors are `data-testid` only - never rely on text or class names.

```bash
cd packages/web
bun add -D @playwright/test          # one-time
bun x playwright install chromium    # one-time
bun run test:e2e                     # auto-starts API + web via webServer
bun run test:e2e:ui                  # headed picker UI
```

Specs in `packages/web/tests/e2e/` cover: chat, dashboard, jobs, kanban, memories, projects, scope, tasks.

### 14.5 Not covered here

- [ ] Visual regression (no snapshot testing yet)
- [ ] Accessibility audit (axe / Lighthouse)
- [ ] Mobile / small-viewport responsiveness

---

## 16. CLI Global Options

### 16.1 Global Flags

- [x] `--port <n>` overrides API port
- [x] `--secret <secret>` overrides API secret
- [x] `--db <path>` overrides DB path
- [x] `--json` enables machine-readable JSON output
- [x] `--version` shows version

### 16.2 JSON Output Mode

- [x] `--json task list` returns JSON
- [x] `--json project list` returns JSON
- [x] `--json job list` returns JSON
- [x] `--json mem list` returns JSON

---

## 17. Error Handling

- [x] Nonexistent task ID returns "Task not found" (not a crash)
- [x] Nonexistent job name returns "Job not found"
- [x] Nonexistent skill returns "Skill not found"
- [x] Invalid status transitions return clear error messages

---

## Bug Summary

| #   | Severity   | Area      | Description                                                                                            | Status           |
| --- | ---------- | --------- | ------------------------------------------------------------------------------------------------------ | ---------------- |
| 1   | **MEDIUM** | Jobs      | `job delete` fails with 500 if sessions reference job_runs (FK without cascade on sessions.job_run_id) | Open             |
| 2   | **MEDIUM** | Knowledge | `POST /knowledge/update` (re-index) returns 500 Internal Server Error                                  | Open             |
| 3   | **LOW**    | API       | No pagination support (offset/cursor) on `GET /tasks`, `GET /memories`                                 | Open             |
| 4   | ~~LOW~~    | Build     | ~~`bun typecheck` fails~~                                                                              | **Fixed**        |
| 5   | **LOW**    | Build     | `bun check` (biome) has 2 `noExplicitAny` warnings on `globalThis` casts - unavoidable                 | Open (won't fix) |
| 6   | **LOW**    | UX        | Swagger UI (`/docs`) requires auth token - inconvenient for dev                                        | Open             |

### Fixed This Session

| #   | Area       | Fix                                                                                   |
| --- | ---------- | ------------------------------------------------------------------------------------- |
| 2   | CLI        | Removed `--dry-run` flag and all related code (was never fully implemented)           |
| 3   | Tags API   | `GET /tags` - removed nonexistent `prompts` table from `RESOURCE_TABLES`              |
| 4   | Skills     | `skill create` - validate frontmatter before writing file to disk                     |

---

## E2E Test Script

Run the full automated suite:

```bash
bash scripts/e2e.sh
```

**Covers:** 62 tests across 20 sections:

- Health, auth, OpenAPI spec
- Project CRUD (CLI + API)
- Task CRUD + HITL status flow (review/reject/approve)
- Task comments + batch create + links
- Memory CRUD, history and revert (CLI + API)
- Job CRUD + execution + run logs
- Skill list + create + read
- Session log + list
- MCP tool proxy (8 tools)
- Tags API
- Knowledge status + collections
- Schema listing
- Gateway status
- JSON output mode
- Error handling
- Cleanup + dry-run removal verification

---

## Not Tested (Requires External Setup)

- [ ] Telegram gateway integration (requires `ORC_TELEGRAM_TOKEN`)
- [ ] Slack gateway integration (requires Slack config)
- [ ] Agent loop / task loop (requires `claude`/`acpx` on PATH)
- [ ] A2A protocol (requires remote agent URL)
- [ ] Daemon start/stop lifecycle
- [ ] MCP server via stdio (`orc mcp`)
- [ ] Cron job actual scheduling (tested create/update only)
- [ ] Watch trigger (file watching)
- [ ] Webhook trigger
- [ ] Multi-backend agent routing
- [ ] Session resume logic
- [ ] Concurrent worker limits
- [ ] Full hybrid search (embedding model required)
