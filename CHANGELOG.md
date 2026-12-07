# CHANGELOG

Follow the format of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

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

- Background task reminders survive failed requests after compaction; cached compaction retries transient failures, and Dreamer backs off longer on permanent provider errors.
- Project idle is confirmed after completion reports have been admitted to Router. Recent daemon crashes are shown once at startup or in `ev status`.
