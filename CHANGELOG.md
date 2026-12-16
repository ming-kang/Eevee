# CHANGELOG

Follow the format of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- The Board groups work in progress, recent deliveries and earlier work. Go straight to a pending Inbox decision, open a delivery link or manage a running service.
- Several Workers can work on the same Ticket in parallel. The Ticket shows the Router’s checklist and each active Worker’s progress. Message the Router about the whole Ticket or open a Worker’s conversation. Drafts and attachments stay with each recipient, even if a report arrives before you send.
- Each Worker takes one assignment and can wait for the Router’s reply. Submitting a report ends that conversation. Start another Worker on the same Ticket for follow-up work.
- Reopen a completed or stopped Ticket as a draft before assigning more work. You can revise the requirements first. Previous decisions and reports stay available, but accepting the Ticket again requires a new delivery.
- Find reports by stable ID (e.g. `R-00003` for run 3) or description. Open a report to read the original and the execution record behind it, side by side with the Ticket on desktop. On mobile, go back without losing your place.
- Workers can search and read the original messages, tool calls and output behind a report, even after compaction. Independent reviewers can only look up their own records.
- Review affected Workers, background tasks and services before stopping one Worker or the entire Ticket. You can also stop a service separately. Marking a Ticket done no longer terminates active work.
- The Router reviews each report. Editing a description preserves the verdict and the original report. You and the Router can cite only approved reports when accepting a Ticket. Earlier requirements are flagged for rechecking. The Ticket shows the latest decision and keeps earlier decisions and their evidence in acceptance history. You can still close work manually if there’s no delivery.
- **Breaking:** Ticket details list `workers` in dispatch order instead of duplicating the latest `run` and `report`. Read the original report at `GET /projects/:projectId/tickets/:ticketId/results/:run`. Single and batched report notices both use `ticket_reports`.
- Filter project tasks by `ticketId` to list one Ticket’s work, including services still running after a Worker reported.
- **Breaking:** Setting `status: "done"` requires `expectedRevision` and, for delivered work, `acceptance.runs`. Recheck reports based on older requirements before setting `acceptance.rechecked: true`. List decisions with `GET /projects/:projectId/tickets/:ticketId/acceptances`, paged by revision.
- **Breaking:** Send `{ kind: "start", title }` with the first instruction in `content`, or `{ kind: "send", conversationId }` to an active Worker. A response with `reportId` means the Worker already reported and the message was not delivered. Set `target.history: "own"` for independent review without other Workers’ reports or progress. Ticket summaries now expose `workerProgress` instead of writable Ticket-wide `progress`. Use `GET /projects/:projectId/tickets/:ticketId/results?reportsOnly=true` to list reports without unsuccessful runs that produced none.
- **Breaking:** The Router creates a draft with `ticket create`, then assigns work with `worker start`. Review each report with `report approve/reject` by ID and accept the whole Ticket with `ticket accept`. Use `ticket reopen` (API: `{ status: "draft", expectedRevision }`) before assigning work on a closed Ticket. Workers use `ask_router` to wait for an answer and `ticket progress/outcome` to report progress or set a special outcome.
- **Breaking:** Today uses separate `add`, `edit` and `remove` actions. `ask_user` requires an explicit `kind`, structured questions with labelled choices, and `ticketId` plus `reportId` for report-specific reviews.
- **Breaking:** Worker history, streams, compaction and task routes use `/tickets/:ticketId/workers/:conversationId`. Each Worker exposes `status` instead of `outcome`. Stopping requires both `conversationId` and `run`, or `allWorkers: true`. This development storage format is not compatible with earlier projects.
- **Breaking:** Use `check` and `uncheck` with to-do IDs to update individual items. Replacing an existing to-do list now requires `expectedRevision`.
- Open a past run in a Ticket’s timeline to see its report and the files it edited, even after another run, compaction, or a restart. Router reports and Inbox reviews link back to the original result.
- Answer questions in the Router conversation, one at a time. Open Inbox with `Alt+2` to resume a draft or revisit an answer without replacing the conversation. Search and quoted replies take you to the matching question.
- Today opens as a notebook over the workbench without replacing your document or Board. Press `Alt+3` to write, `Enter` for the next item, `Shift+Enter` for a line break, and `@` to link a Ticket. Edits save automatically.
- Workers can choose direct tools or Code Mode without a mandatory discovery step. Tool guidance follows the enabled tools.
- With a 400K working context, Workers start background compaction at about 380K. They keep the latest message boundary and everything added while summarizing, without a separate retention setting.
- After context compaction, Workers retain their Ticket, recent instructions from you and the Router, and running tasks, even after a fallback summary. The handoff distinguishes completed work from pending checks.
- The Router remembers exchanges with you and Workers, including dispatches, questions, Inbox responses and reports. The optional Dreamer organizes them by topic. Key decisions take priority over routine updates as details fade. Search shows the matching passage, and the Router can still read the original exchanges.
- The Router refreshes history at the context limit or after a long pause with heavy tool output. At the default 400K limit, it targets 40K of history including recent messages, open Tickets, pending Inbox items and running tasks.

### Removed
- **Breaking:** Removed the Memory page, the old `/memory/*` recall endpoints and the `memory.updated` event. The Router's `memory` tool now uses `search` and `read` instead of the binary tree. Saved conversations and user-maintained project memory are unchanged.

### Fixed
- Moving a Today note to another day now checks its parent and position on the destination page and keeps its children attached.
- Report cards and Inbox replies no longer depend on the wording or separators in the Router’s prompt.
- Small context windows no longer start background compaction after nearly every file read.
- Whole-file writes now reject stale reads instead of silently replacing another Worker's changes. Targeted edits can still merge independent changes.
- Code Mode file changes now appear in Worker reports and handoffs. The Router also remembers messages dispatched through Code Mode.

## [0.0.4] - 2026-12-13

### Added
- Send screenshots, reference workspace files with `@`, and use Skills, prompt templates and `/compact` in a Worker's conversation. While an agent is busy, choose the clock or press `Alt+Enter` to send after the current turn.
- Workers can report a running service or a blocker without waiting for background processes to exit. The task stays available in the Ticket.
- Workers can ask the Router a question or share a finding while they keep working. Worker messages link back to their Ticket and wait for a break in the current chat.
- The send button explains what needs attention, such as an attachment still uploading or a model that cannot read images. Long pastes appear as attachments.
- Choose `Enter` or `Mod+Enter` to send in Settings → General. `Mod+Shift+Backspace` stops the active Router or Worker conversation.
- Tool rows now name their operand (file basename, search pattern, MCP server/tool), show per-step duration for slower calls, and groups containing waiting or failed steps reopen automatically.
- Live phase labels flicker less, and the Worked pane keeps your place when you scroll up to inspect earlier steps.
- Buttons and pickers stay highlighted while their popup is open, including on touch screens.
- Attention badge in the tab title counts pending Inbox items across projects, with opt-in browser notifications (Settings → General) when Inbox needs attention or a Ticket finishes or fails while the tab is hidden.
- Known provider hosts in the Custom provider form now auto-fill display name, provider ID, and API type from presets (OpenAI, Anthropic, Google AI, DeepSeek, Moonshot, and more), with manual edits respected.
- Queued Router messages now live in a foldable tray above the composer: edit one in place (your draft is stashed and restored on send), remove it, or cancel an edit back to a detached row you can re-send. Message meta rows also show total tokens.
- Manual Board order: drag tickets to reorder, pin important ones to the top, or reset the order. Ticket progress updates no longer reshuffle cards, and a failed run marks its ticket card.
- Full pi-ai model settings in Provider model editor: per-model API type and base URL overrides, five-part cost (including `cost.imageOutput` for image models), custom headers, `promptCache`, `inputLimits`, `samplingParams`, and `samplingParamsByThinkingLevel`, with built-in match auto-fill now covering every comparable field.
- Structured `compat` option editing for providers and models: catalog-driven controls (toggles, dropdowns, `key=value` maps, JSON) with dimmed provider-inherited rows and add/remove, replacing the raw JSON textarea.
- Thinking level chips in the model editor: all seven levels stay on one row, disabled levels are struck through, and clicking a level enables it and opens inline effort mapping.
- Board tickets can be reordered from the keyboard with `Alt`+`↑`/`↓` on the drag grip (persisted like dragging; pinned tickets stay on top), the right pane collapses by dragging its sash past the threshold and `Esc` during a sash drag restores the starting widths, and the composer footer compresses in tiers as the conversation pane narrows.
- Diff views show `+n −n` counts with a copy-whole-patch button, and the read-only code view gains copy and line-wrap controls. Image previews clamp panning at the edges and toggle zoom on double-click.
- Open a Ticket's timeline to see messages, to-do updates, background tasks and reports grouped by run. A service that ends later stays with the run that started it.
- Today lines can be quoted into the Router's composer with their date and id, without sending or changing anything. Ctrl/⌘+Enter on a line cycles plain → to-do → done → plain, the row's checkbox icon adds or removes the to-do state, and the add field's plus icon toggles add-as-to-do. A single resolved `@tk-…` line shows as its Ticket chip, with a pencil to edit the text. If the Router edits a line you are typing in, you can keep yours or take the Router's.
- Worker reports shown to the Router now name the remaining unchecked to-dos (and the blocker for blocked runs) instead of only the final reply.
- The Router's background tasks appear in a strip above the composer, and task notices in the transcript link to their task.
- Network proxy in Settings → General: an HTTP or HTTPS proxy URL plus bypass hosts, applied immediately to the Engine's own requests (models, provider login, MCP over HTTP) and to everything it starts (Worker and Router commands, stdio MCP servers). Loopback addresses are always bypassed, and config exports redact proxy credentials unless secrets are included.
- `ev logs` shows daemon events as local time, event name and fields; `--raw` prints the log as written.
- Code mode scripts can call the tools of an MCP server that is still connecting: the call waits up to a minute for the server instead of failing because the tool does not exist yet.

### Changed
- **Breaking:** Router memory is redesigned and rebuilt from the Router's history the first time a project opens; the old `memory.sqlite` contents are discarded. Memory keeps what was said (your messages, the Router's replies, Inbox answers and Worker reports), not tool calls or file contents. When the Router compacts, it now reads a `<memory>` timeline covering the whole history in aligned ranges (`0+8`, `8+2`, …) and an `<opening>` list of open Tickets and pending Inbox items instead of a summary, and falls back to a summary only while nothing worth remembering precedes the kept messages. The Router's `memory` tool searches by keywords, source, Ticket and date, and zooms into a range or reads one entry page by page. With a Dreamer model set, the Dreamer summarizes only entries and ranges too long to keep word for word, retrying failures with backoff; its usage counts in Usage and its status appears in diagnostics. The Memory page (`Alt+3`) shows the timeline, search with highlighted matches, an entry with its neighbours (a report can be read as delivered, open the Worker's original reply, or open its current Ticket), the view injected by the last compaction, and the Dreamer's progress. `GET /projects/:projectId/memory/overview` and `/memory/zoom` replace `/memory/forest` and `/memory/spans/:span`, `/memory/search` takes the new filters, `/memory/leaves/:leafId/reply` returns the Worker reply behind a report, and `/events` sends a throttled `memory.updated` frame instead of `memory`. The `routerMemoryViewRatio` setting is gone: the view takes at most a tenth of the Router's usable context.
- When you dismiss an Inbox item, the Router's notice repeats the dismissed questions, review summary or failure, so it knows what went unanswered.
- The Web UI drops taglines, helper text and secondary labels. Settings runs its sidebar full height and titles each section beside the close button; Settings → General is a flat list of rows, with themes previewed as miniature windows in the current light or dark scheme and export/import as rows with an Include secrets switch; model roles, provider badges, credential sources, Board and Today empty-state hints, and Inbox kind labels are gone. Skill modes read Auto, Manual and Off. Thinking levels appear only when reasoning is on, run errors keep only actionable hints, keyboard shortcuts show `⌘`/`⌥`/`⇧` on Apple devices and `Ctrl` elsewhere, and the command palette shows each group once.
- The Board is a flat list: each ticket shows a status icon, its title and a short age (`5m`, `3h`), with a colored status such as Ready for review and a plain-text preview underneath; closed tickets collapse under Closed · N, while token usage and to-do counts stay in the ticket detail. Ticket statuses read the same on the Board, ticket detail, Today and worker reports; ticket to-dos are round checks joined as steps, Today to-dos show a round check in place of the bullet and its add field matches the Board's new-ticket row, checkboxes and radio buttons share one style, and on/off options in forms are switches.
- Settings → Providers and Settings → MCP share one list-and-detail layout with hairline-separated sections instead of nested cards. An MCP server's page shows its status, every tool with its own Always, On demand or Hidden choice plus a server default, Router and Worker switches, the connection (stdio takes one command line, quoted like a shell) and its logs; removing a server asks first. New servers can also be pasted as JSON in the `mcpServers` (Claude Desktop, Cursor) or `servers` (VS Code) shape. Settings → Skills and Settings → Usage drop their cards as well. Project settings is titled as such and keeps its character picker behind the button beside the project name; New project starts in the name field, and a lone workspace directory has no remove button. Settings opens with focus on the current section, form dropdowns keep their label at the left and the chevron at the right, text typed into form fields is no longer bold, and every delete or remove button in Settings is red.
- Token counts read like `383K` and costs like `$0.0059` in every language, on the Board, ticket detail, context meter and Usage.
- Transcripts have one outline: the turn rail on the left, now also on ticket runs and in narrower center panes, where the transcript makes room for it. The outline button at the top right is gone, the rail keeps the current turn in view in long conversations, and previews keep identifiers such as `ask_user` intact while a leading heading reads as a lead-in. Headings inside worker reports and ticket context read at body size. Board cards and ticket context show descriptions as plain text instead of raw Markdown.
- **Breaking:** the Router uses `ticket`, `today`, `ask_user`, `read` and memory recall by default. Other built-in execution and search tools are opt-in via `tools.router`. The `ticket` tool replaces `dispatch_worker`, `message_worker`, `list_workers` and `stop_worker`. Use `update` to draft or revise a Ticket and `send` to start, steer or resume its Worker. The first message includes the Ticket brief and your instructions; follow-ups go to the same independent session. The Worker's own `ticket` tool needs no Ticket ID. Worker HTTP routes moved under `/tickets/:ticketId` (`/send`, `/run/entries`, `/run/stream`, `/run/tasks`), and Router tasks under `/router/tasks`.
- **Breaking:** a failed Worker run no longer creates an Inbox failure item; the Router gets a one-line failure notice and decides whether to retry, rewrite the Ticket or ask the user.
- **Breaking:** titled Markdown Notes are replaced by Today, one outline page per day with nested lines and to-dos that the Router reads and edits with `today`. Existing Notes are not migrated.
- **Breaking:** project updates arrive as an event stream. `GET /projects/:projectId/events` (resumable with `Last-Event-ID` or `?after=`) replaces `/state/stream` and `/tasks/stream`; `ProjectState` carries `seq` instead of `version`, lists Ticket summaries, and drops `quiescent`. New routes: `GET /tickets/:ticketId/events` and `POST /tickets/:ticketId/seen`.
- The Board is labelled 黑板 in Chinese. When the project reaches its background task limit, the error identifies which Tickets or Router tasks are using the slots.
- A pending Router question now appears as a card directly above the composer, so single questions can be answered without leaving the conversation; the full Inbox pane stays one click away for everything else.
- Replaced the raw JSON textarea in MCP settings with a structured server form (transport, command/args/env/cwd or URL/headers, exposure, description, enabled); unrecognized advanced fields are preserved on save.
- Polished Tickets creation with an always-ready quick-add input, expandable description and Worker profile selector, `Enter` continuous entry, `Mod+Enter` create-and-open, and `Esc` cancel.
- Refreshed the Web UI look across all four theme presets: hairline borders with soft layered shadows, larger rounded corners, a floating rounded composer, translucent blurred menus and pickers, borderless Markdown tables, sticky code block headers, and system fonts for UI chrome. The reading font size setting now scales only message text.
- Assistant narration between tool calls now stays in the conversation flow instead of being folded into the Worked group; only thinking and tool steps fold.
- Worked groups summarize what happened ("Ran 2 commands, read 3 files · 2s") instead of a step count, show the running step while live, and flag failed steps. Steps are one-line rows that expand on click, so file reads and command output no longer fill the transcript.
- Worker reports in the Router conversation read as cards: the Ticket title and status lead, the raw report heading is gone, and edited files appear as chips that open the file.
- Long code blocks collapse after 20 lines with a "Show N more lines" control.
- Ticket details show status, to-do progress, usage and model together under the title, with copy and reply actions on reports.
- Settings → General separates section labels from rows and uses a switch for system notifications; role rows in Settings → Models put the role name first.
- On touch devices, message actions (copy, reply, retry) stay visible below each message instead of waiting for hover.
- Inbox questions show options as selectable cards with the Router's recommendation marked, and the free-text field reads "Other…". Your answers appear in the conversation as a question-and-answer card instead of the raw notice text, and the Inbox pane matches the chat width.
- Settings → Providers keeps a single primary action per view, with lighter header actions; Settings → Skills shows each skill's description and explains the Auto / Manual / Off modes on hover; Settings → MCP shows the server form only when adding or editing a server.
- The composer is one row: attach, message, send. The model picker moved out of it (pick the Router model in Settings → Models) and the hint line below it is gone. The Ticket composer uses the same style.
- The context ring in the composer opens a small read-out: tokens used against the auto-compact threshold over a thin bar. The model window line and the Memory shortcut are gone.
- What the model reads is plainer: Inbox notices and the `ask_user` result no longer carry internal Inbox ids, compaction inputs show tool calls as readable text instead of JSON, and `ask_user`'s code mode result drops the full Inbox item.
- CLI: `ev -v` prints the version (replacing `-V`). A mistyped command such as `ev statu` is reported as unknown with a suggestion instead of being passed to `start`. Invalid `--port`, `--lines` and `EEVEE_PORT` values name the option or variable, and every error starts with `error:`. `ev start` says when the Engine was already running, and the background daemon no longer writes a duplicate "running at" line to its log.
- Chinese UI copy is shorter and more consistent: "Changes" and "Diff" replace 已变更 and 差异, token counts read "2.7万 token", Compact stays in English, and Today shows "12月12日周六" instead of an ISO date.

### Fixed
- Eevee retries an empty or prematurely cut-off answer once. Incomplete replies no longer reach the Router as finished work.
- Queued Workers now receive the latest Ticket brief on first start, even after a stop and resume, and can distinguish your messages from the Router's guidance.
- On Windows, stopping a shell command also stops child processes left behind by a launcher that already exited.
- On Windows, long and multiline Git Bash commands now run in full, and file tools recognize WSL and Cygwin drive paths alongside Git Bash paths.
- On Windows, stdio MCP servers started through a wrapper (`cmd /c x.bat`, a `.cmd` shim) no longer keep running after the Engine exits, and stopping a stdio MCP server whose launcher leaves the server running no longer hangs.
- MCP servers see Eevee's actual version when it connects, instead of a stale `0.0.2`.
- On Windows, opening the diff of a very large change no longer leaves a `git` process running that keeps the file locked, which could make the next write to it fail with "unknown error". Git calls that hit the output cap or time out now end the whole process tree before returning.
- Ticket reports that arrive together in one Router notice now show as separate cards instead of raw text; report notices also carry the Ticket title and edited files, so the cards no longer depend on parsing the notice text.
- Avoided Node.js `DEP0190` deprecation warning in `ev update` on Windows by invoking `ComSpec` (`cmd.exe /d /c`) directly instead of `spawnSync(..., { shell: true })`.
- Corrected the Chinese localization of the `Lagoon` theme preset to `潟湖`.
- Deleting a project also forgets its manual Board order in the browser.
- Streaming output no longer pulls the conversation back to the bottom as you start scrolling up, and in Safari the Enter that confirms an IME composition no longer sends the message.

## [0.0.3] - 2026-12-09

### Added
- Font size preset selector (`Small` / `Standard` / `Large` / `Extra large`) in General Appearance settings, scaling both UI and code typography immediately and across reloads.
- VS Code-style keyboard shortcuts: `Mod+,` (global Settings), `Mod+Shift+,` (Project Settings), `Mod+Shift+E` (Documents), `Mod+Shift+B` (Board), `Alt+1/2/3` (Router / Inbox / Memory), and `Mod+I` (focus Router composer).

### Changed
- Changed the default Engine port from `4173` to `13300` to avoid colliding with Vite preview servers.
- Moved Memory from a modal dialog into the center pane alongside Router and Inbox, with container-responsive layout.
- Replaced the Skills mode dropdown in Settings with a 3-way segmented control (`Model | User | Disable`) and localized theme preset names (`纸笺` / `岩灰` / `石墨` / `泻湖`) in Chinese.

### Fixed
- Deduplicated stream connection error banners so network disconnects render once in the active center pane instead of repeating in both the left sidebar and Router.
- Top-left project switcher menu now closes automatically when clicking outside or pressing `Escape`.

## [0.0.2] - 2026-12-09

### Added
- Independent wide-screen Memory modal accessible from the sidebar, Command Palette, and Composer context popover, with collapsible Memory Forest chapters, `activeView` highlighting and filtering, ranked search, span drill-down, Dreamer status, and manual compaction feedback.
- Retry/Regenerate support on completed, truncated, and stopped Router turns, along with explicit stopped, truncated (`finish=length`), and empty-response markers.
- Built-in `Quick`, `Balanced`, and `Precise` Worker model profiles on fresh installations once a default model is configured.
- Structured single-line operational logs in `daemon.log` for engine lifecycle, HTTP 5xx, redacted provider errors, Worker runs, compaction, and Dreamer activity.

### Fixed
- `ev doctor` now exits with status `1` when checks fail, and `ev start` warns on stderr when running below Node.js 26.
- Memory compaction now works for small-context models (`<= 16k` tokens) and returns clear feedback when `/compact` has nothing to compact.
- Memory search ranks historical matches above the latest query echo.
- `PATCH /api/projects/:id` with `merge: true` now shallow-merges `env` keys.
- Hidden raw `<file>` / `<ticket>` XML envelopes in transcripts, improved `@` mention chips and titles, removed duplicate Worker completion text in Router transcripts, and formatted provider JSON errors cleanly.
- Eliminated malformed `...` image/blob requests, transient `/files/tree` 404 races on project deletion, Unified Diff `No newline at end of file` misrendering, and UTF-8 BOM Markdown heading failures.
- Improved 1024×768 Project Settings scrolling, active document tab visibility, narrow inspector horizontal scroll affordances, sticky date pill overlap, tiny image lightbox framing, `env` delete accessibility labels, and localized MCP form validation.
