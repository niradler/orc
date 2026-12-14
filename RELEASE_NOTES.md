# Release v0.1.80

Supersedes 0.1.79, whose Docker image could not be published because of a build-recipe defect fixed in this release. GitHub installers and the npm package of 0.1.79 remain available.

### Added
- Choose an Assistant provider, select a discovered or custom model and set reasoning effort where supported [#759]
- Switch between persistent agents in the Assistant side panel and browse regular sessions in full-screen chat [#754]
- Serve MCP protocol 2026-07-28 over HTTP and stdio with TypeScript SDK 2.5.0, preserving authentication, tool selection and project scope [#739]
- Run long MCP calls as durable background tasks with official Tasks schemas, executor PID tracking and cross-process cancellation [#739]
- Let Pi negotiate the MCP protocol, use the final task poll directly and answer task forms when interactive [#739]
- Route synchronous 2026 stdio forms through ORC human requests while keeping live 2025 stdio elicitation [#739]
- Let external MCP agents wake the Assistant with session_send and wait for the new reply with session_wait [#735]
- Deliver session questions to MCP clients as task input_required, live elicitation or pending_question, answerable with the new session_answer tool [#735]
- Hide automated flows, jobs, factory runs and knowledge digests from session history by default and mark them with a robot icon [#734]
- Preview saved task flows and local custom definitions in Flows → Saved with recent runs, exact graphs and ledgers [#724]
- Start the desktop API without waiting for the login shell by resolving PATH once in the background [#737]
- Stamp local CLI installs with the build tag so a same-version dev update replaces stale binaries [#737]
- Reuse parsed flow definitions within a dispatch sweep to cut runner CPU [#738]
- Skip Git startup work for missing worktrees and bound project and repository root caches [#740]
- Compact adjacent chat replay text for slow readers while keeping tool, approval and turn boundaries lossless [#740]
- Scope local session watcher refreshes to the changed provider instead of rescanning every adapter [#741]

### Changed
- Send messages into a running session by default when steering is permitted and supported. Use explicit queue mode to wait for the next safe point [#747]
- Remove Focus chat and the header chat shortcut. Open Chat from the navigation menu [#746]

### Fixed
- Restore the Docker image build by copying the pi and rule-client workspace manifests into the pruned build context [#762]
- Handle root-only API paths safely and reject ambiguous server addresses in connection settings [#742]
- Initialize the bundled MCP tool registry before handling stdio calls [#755]
- Correct the saved flow example so it validates and simulates with the current schema [#750]
- Isolate model catalog tests from local provider settings and stabilize job and terminal tests under load [#760]
- Wait for daemon readiness before rolling back a macOS desktop update, and report terminal startup errors to the helper [#723]
- Release closed chats on close while preserving unsent work, approvals and active streams [#732]
- Bound transcript parse caches, discard inactive transcript queries and expire idle warm Claude runtimes [#732]
- Queue and deduplicate model discovery so catalogs stay available through refreshes and transient failures [#724]
- Save model choices for the next turn and keep the selected model in the picker across reloads [#724]
- Apply host theme colors and SVG text defaults to sandboxed Html so inline SVG stays readable in dark chat [#724]
- Keep lifecycle-only native sessions out of the Done badge until they have durable history [#724]

Signed-off-by: release-bot
