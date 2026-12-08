# CHANGELOG

Follow the format of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Delete projects from the project editor and see running Workers and pending Inbox counts in the project switcher.
- Browse memory as chapters on a timeline, drill down to original turns, and search highlighted snippets with a shortcut to their context.
- Export and import configuration and inspect system diagnostics in General settings. View project token usage, estimated costs, and daily trends in Usage settings.
- Reconnect MCP servers and inspect their logs directly in Settings.
- Edit and save workspace text files, including Markdown, CSV, and HTML source, with conflict detection for changes made on disk. Workspace files and Notes use a searchable code editor.
- Markdown previews render math, summarize frontmatter, and display local workspace images. HTML previews load relative assets in a sandbox.
- Preview multiple sheets in Excel workbooks, and zoom and pan workspace images.
- Open Quick Open (`Cmd/Ctrl+P`) to fuzzy-search workspace files and Notes, and open the expanded Command Palette with `Cmd/Ctrl+Shift+P` (alongside `Cmd/Ctrl+K`).
- View Git status badges (`M`, `A`, `D`, `R`, `U`), folder change indicators, a Changed files filter, and inline unified diffs for Git workspaces in the Files panel.

### Changed

- Project lists no longer expose environment variable values; project detail still includes them.
- Browse workspace files in a collapsible directory tree or search them in a flat list.
- Router tools return compact summaries and can retrieve a single Worker's full report on demand. Memory recall uses one `memory` tool, and MCP discovery lists loaded tools without repeating their schemas.
- Dispatching a Worker on an existing Ticket includes the Ticket body in the initial briefing. Use `message_worker` (or the Worker messages endpoint) to resume a Worker; dispatch now starts new Workers only.
- Review requests automatically link to the Worker's report when available. Messaging or stopping a Worker dismisses its pending Inbox requests and cancels undelivered reports from its previous work.

### Removed

- Removed the Memory tab from the right-sidebar Inspector while keeping backend memory endpoints intact.

### Fixed

- The Memory Forest keeps showing the active view after new messages arrive and exposes source entry anchors for newly summarized nodes.
- Reassigning a Ticket prevents the previous Worker from overwriting its progress or delivering a report against the reassigned Ticket.
- Workbench panel errors no longer blank the app. Escape only dismisses the topmost open layer, and unavailable browser storage no longer blocks the workbench.

- Back up and upgrade both older Engine database layouts, refuse newer schemas, and skip unreadable project records without blocking healthy projects.
- Deleting and recreating a project no longer risks reusing its old session; interrupted deletions resume on startup.
- Recovered background shell tasks report an unknown outcome instead of assuming the process stopped.
