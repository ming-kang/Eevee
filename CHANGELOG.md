# CHANGELOG

Follow the format of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Worker details show background shell tasks with elapsed time, live output, and a Stop control.
- Browse and create folders when setting project workspaces, with recent paths and Git badges. Documents can switch between bound workspaces.

- Router and Worker transcripts show live thinking and generation speed, keep settled thoughts expandable, and show token speed beneath completed replies.
- Run failures show actionable details and live retry countdowns, and failed Router runs can be retried in one click.
- Quote selected transcript text, whole assistant replies, or Worker reports into your Router draft.
- Documents can render sandboxed HTML previews and switch to the source.
- Transcript compaction summaries are expandable, the Router warns near its context limit, and Worked sections remember their fold state.
- The Router links directly to pending Inbox items, and single-choice questions without notes can be answered in one click.

- The Router composer suggests slash commands for skills, conversation compaction, and Markdown prompt templates. Add templates to `EEVEE_HOME/prompts` or a workspace's `.eevee/prompts` or `.agents/prompts` directory.
- The Router shows pending messages while it works. Withdraw a message to edit it, or stop the run to return its pending messages to the draft.
- Inbox questions support options with descriptions and Markdown previews, and can allow choosing more than one option.

- MCP tools can be deferred: `tool_search` finds them with ranked multilingual search and loads matching tools for the current conversation. MCP Settings lets you choose the exposure, and the server index in the prompt is bounded.
- Sign in to protected HTTP MCP servers from Settings with OAuth 2.1 and PKCE. Credentials are stored locally and not included in configuration exports.
- Workers can batch structured tool calls in a QuickJS WASM sandbox with `codemode`, including file searches and MCP tools. Large results are saved to disk with a bounded preview.

### Changed

- Router uses an IM-style chat layout with a project contact header and live presence, grouped bubbles with timestamps, scroll-triggered floating date pills, hover reply/copy actions, jumpable reply quotes, inline pending message bubbles, unread jump counts, and hairline Worker update cards, while keeping Worker transcripts in compact log mode.
- Tool cards summarize common actions, and code execution groups its nested tool calls in one card.
- Workers must read an existing file in the current context before overwriting it with `write`.

- Projects run up to four Workers at once by default (`maxActiveWorkers`) and start queued work in order. Router receives nearby completions together, with a short list of the files Workers edited.
- Router's first user message each local day gets a date anchor, and new Workers get the local date at start. Folded Router memory includes a snapshot of active Workers and pending Inbox items.
- Local content and file searches use `rg` and `fd` when installed, with a JavaScript fallback.

- Settings opens on Appearance, groups default models and Worker profiles under Models, and keeps credentials and catalogs under Providers. Roles and profiles share the Router composer's searchable model and thinking-level picker. Ticket drafts can select a profile for Worker dispatch, and dispatched Workers show their profile or model in the detail header.
- The Web Board can create tickets inline and collapse completed tickets. Ticket details combine the ticket and its Worker, dock in the Inspector or expand into the center pane, and are directly accessible from the Router while work is active.
- MCP stdio servers now run once per project, with the project's primary workspace as cwd, all workspaces as roots, and `project.env` applied. Changing only additional workspaces updates roots without restarting the server.
- MCP HTTP servers with the same URL, headers, and referenced environment variables share one connection across global and project scopes, so one sign-in covers all of them.
- Changing an MCP server's `enabled`, `description`, `timeout`, `exposure`, `toolExposure`, or `roles` no longer reconnects it.
- Project MCP logs for stdio servers are written to the project's `logs/mcp.log`; HTTP servers log to the global `logs/mcp.log`.
- Updating a project's workspaces or `env` now returns only after the affected MCP servers have finished reconnecting.

### Fixed

- Unsupported, unreadable, or oversized image attachments become text notes instead of being sent to the model.

- Background task reminders survive failed requests after compaction; cached compaction retries transient failures, and Dreamer backs off longer on permanent provider errors.
- Project idle is confirmed after completion reports have been admitted to Router. Recent daemon crashes are shown once at startup or in `ev status`.
