# Release v0.1.81

### Added
- Separate Assistant agent conversations from regular chat with a scoped session list, fresh sessions with persistent memory and a direct way back to chat [#766]
- Make project Learnings opt-in under Configuration; new digest schedules default to paused and pausing keeps documents [#766]
- Add web pages to knowledge bases by URL as immutable cited sources, with refetch, revisioning and stale flags on derived documents (`orc kb add --url`, `kb_add_url`, `orc kb refetch`) [#780]
- Govern project learning through the Assistant: capture corrections as cited KB and memory proposals with evidence, publication decisions and recovery, suggestion-only starter flows [#774]
- Session-to-session messaging: one result per delegated task, peer replies routed to the original requester, and reporting controls (`notify` auto/none/final, `reply_to`, `request_id` retries) [#779]
- Guide agents toward native light and dark HTML pads with kit guidance, theme tokens and a copyable starter [#773]

### Fixed
- Recover chat replies across background work, reconnects and restarts: seal Claude replies while background work continues, restore missing text from final frames, checkpoint streamed prose, reattach after network loss or wake, and keep drafts while retrying [#786]
- Route same-origin ORC links into the app instead of the unauthenticated preview browser [#778]
- Honor model and Plan selections in OpenCode 2 terminals with process-scoped configuration [#782]
- Allow SSH workspaces when no rule policies exist instead of failing before agent startup [#781]

Signed-off-by: release-bot
