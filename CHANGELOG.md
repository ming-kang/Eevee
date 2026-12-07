# CHANGELOG

Follow the format of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Delete projects from the project editor and see running Workers and pending Inbox counts in the project switcher.
- Browse memory as chapters on a timeline, drill down to original turns, and search highlighted snippets with a shortcut to their context.
- Export and import configuration and inspect system diagnostics in General settings. View project token usage, estimated costs, and daily trends in Usage settings.
- Reconnect MCP servers and inspect their logs directly in Settings.

### Changed

- Browse workspace files in a collapsible directory tree or search them in a flat list.
- Router tools return compact summaries and can retrieve a single Worker's full report on demand. Memory recall uses one `memory` tool, and MCP discovery lists loaded tools without repeating their schemas.
- Dispatching a Worker on an existing Ticket includes the Ticket body in the initial briefing. Use `message_worker` (or the Worker messages endpoint) to resume a Worker; dispatch now starts new Workers only.
- Review requests automatically link to the Worker's report when available. Messaging or stopping a Worker dismisses its pending Inbox requests and cancels undelivered reports from its previous work.
