# CHANGELOG

Releases use `YY.MMDD.N` (UTC date and daily release number).

## [Unreleased]

**Before switching builds:** Stop the Engine and back up your data. Use a new `EEVEE_HOME` and fresh browser site data. This build does not migrate older development data.

### Added
- Interactive replies can include diagrams with draggable points, live formulas, step-by-step playback, calendars and time zone conversions.
- Switch a chart to a table to inspect exact values. Scatter plots let you pick points even when they share an x value.
- Compare two drafts, edit the revision in place and carry it into the composer. If a control breaks, you can expand the error and quote it in your next message.

### Changed
- Choose **Paper** or **Graphite** in **Settings → General**. Both have lighter dark backgrounds and softer controls. Slate and Lagoon are no longer available.
- The Router explores ideas with you in chat and delegates substantial work to Workers. Summaries of long discussions give more weight to your corrections, open questions and the order of options you might refer back to.
- Browse chat history by day, expand individual messages, or find images and tool calls in Filters. Step through matches in context and return to the same result without moving the active chat.
- Mark a message in Chat or History with one click. Add a searchable note, link related messages, or undo a removal without losing your note or links. Router notes stay separate.
- Adjust controls while a reply streams. New results use your current selection as they appear.
- Replies from a batch of assigned Workers now arrive together instead of waking the Router for each one, while a Worker asking for help gets the Router's attention sooner. Both sides can also end a turn quietly and let background work run.
- **Breaking:** Removed `worker` trace; use `read` on a Worker or message link to inspect status and replies (`worker.close` stays).
- Paste images or drop files to save the originals in the project (up to 500 MB per file). There’s no four-file limit. **+** opens local file picking directly, and **@** in the composer mentions workspace files and Tickets. Model previews depend on the model and the available space in its context.
- The file and workspace picker opens at your home folder by default. Filter the current folder, paste a path or select files across folders before confirming. Shortcuts follow your system’s folder locations.
- In **Settings**, select the project name on the right to edit its name, instructions and workspaces or check token usage and estimated costs. You can also check upload storage and download or delete unsent files. Files in the current or paused draft are protected in this window; check other windows before deleting.
- **Breaking:** Choose **Copy Eevee link** to share a file in the project. Links use a workspace ID (`?workspace=ws-…`), not a folder name or number. Links, **@** selections and discussions follow a workspace when you reorder or explicitly move it. Replacing or re-adding a folder invalidates old links instead of opening a same-named file. Saves from a previous location are refused.
- History keeps your original commands, annotations and file references separately from the previews and expanded instructions sent to the model. Imported originals can be downloaded from the conversation.
- **Settings → Maintenance** groups updates, diagnostics and configuration backups. Before importing, review what will be replaced or removed and which providers need sign-in. Backups don’t include separately stored accounts.
- The workbench keeps project files on the left, a pinned Board and work tabs in the middle, and the Router on the right. Resize or hide either side, reopen a closed tab, or switch projects and pick up where you left off. Tabs distinguish files with the same name. The project switcher flags questions and Router failures even when the side panes are hidden.
- The Board switches between open and closed Tickets. Each row shows when it changed and whether it needs an answer or has work in progress. Pin or reorder open Tickets with the mouse or Alt+↑/↓. Open pending questions from the Board and resume an unfinished answer after switching projects.
- Tickets keep **Overview / Implement** (**概览 / 执行**), the Ticket number, update time and Ticket actions in view while you read a Worker conversation. **Implement** lists Workers by their most recent exchange and shows who sent the latest message. Select **Implement** again to return to your place in the list.
- Select a passage in a Ticket, message, PDF or document, or a range of source or diff lines, to discuss it with the Router. Quotes show the same source in the preview, draft and sent message, including line ranges, PDF pages and the original side of a diff. Use **@** to mention an entire Ticket.
- The file tree, quick open, document header and quotes distinguish workspaces with the same name. Filter the tree to changed files, compare changes inline or side by side, and keep the selected working-copy lines when switching between source and diff.
- Choose **Show ignored folders** in the file tree to browse folders such as `dist` on demand without adding them to search. Click the eye to hide them again without closing files. Single-folder chains share a row, and you can jump back to the parent folder as you scroll.
- The Router can revise a Ticket and queue instructions for specific Workers together. Workers can open project attachments, Tickets, Worker replies and specific chat messages by reference. Their history searches still cover only their own conversation.
- The Router and Workers can follow line links, search and edit files in the selected workspace. A link to a Worker report opens the report itself instead of its delivery receipt.
- `read` previews imported text and images without making working copies. For external programs, `local_path` returns the live workspace path or an independent temporary copy of an imported file. The imported original stays unchanged.
- Closing a Ticket keeps unfinished items and withdraws pending questions. Reopening it doesn’t restart work. Only closed Tickets can be deleted. Older development projects with incompatible Ticket records need a separate home; this build doesn’t migrate them.
- Reading size now scales messages, Tickets, drafts, tool output and code together without resizing the menus, file tree or tabs. Dark diffs make changed lines and words easier to distinguish.
- Queued messages sit in a soft tray above the composer and share one expandable row. Edit one and send it again to return to your previous draft, even if you didn’t change the message. Removing the last returned item now clears the tray right away.
- History and the control to hide chat sit in the top right. The paper mascot shows the Router’s activity at the edge of the composer without taking up a line of chat. The composer expands as you type or attach files, keeping your cursor and draft intact.
- The primary button stays on **Stop** while the Router is working, even with a draft. Use your send shortcut to queue a message, or tap **Queue** on touchscreens. When idle, the button returns to **Send**. The separate send-after-turn action is gone. Hover over the button to see context usage.
- Keep writing during compaction. The context ring still shows usage, and you can retry a failed or unconfirmed `/compact` command without replacing your next message.
- **Settings → General** keeps reading size but drops the font picker and the switch for interactive replies, which are on by default. Turn off the network proxy and save to restore the Engine’s original proxy environment. The address stays available until you reload the page.
- In **Models**, connect a provider without losing unsaved role choices, then return to the role you were editing. For custom providers, preview the request URL, discover models or enter them manually. Save role assignments separately.
- Set each skill to **Auto**, **Manual** or **Off**. In **MCP**, fill in a form or paste JSON, review the servers and save without starting them or confirm activation. Choose which tools are always visible, available on demand or hidden.
- Router chat keeps replies, Worker exchanges, questions, answers and failures that need your attention in view. Open **Execution log** from the message actions to inspect tools, task results and diffs. Worker conversations still show their tool groups inline.
- Hover over a message or focus its controls to see its time and actions underneath. Touchscreens show the controls directly. Worker conversations label the two speakers **Router** and **Worker**.
- Expand a group of Worker exchanges to open a conversation or jump to the original reply. Failures that need attention stay visible when the group is collapsed.
- When a provider streams a verified public reasoning summary, Router chat shows the latest three lines with Markdown emphasis, lists and code. Scroll back without losing your place, or expand **Thoughts** to read it after the reply.
- Expand a CodeMode call to see which tools ran and which failed, even if the script finished successfully. Open its details to inspect the script, its output and the recorded calls.
- Ctrl+K or Ctrl+Shift+P searches commands, settings, messages, Tickets and files. Ctrl+P opens files by name and line number. Alt+3 focuses the composer.
- Ctrl+F in Router chat opens History in the middle pane. Search by text, date, source or marks, inspect surrounding messages and return without losing your reading position. Esc clears the query, then returns to the tab you searched from. From a document, Ctrl+F searches that document.
- Zoom and pan images in the lightbox, switch between fit and actual size, and use the arrow keys to browse images. Queued messages and failed attachments have their own controls, and dismissing a question keeps the draft answer.
- The Router is prompted to look up relevant earlier exchanges before guessing. Marks remain searchable instead of being copied into every handoff.
- Router summaries now focus on the conversation, decisions and unanswered questions instead of appending old messages and a work snapshot. Worker summaries keep the assignment, recent instructions and running tasks.
- History searches messages by default. Choose **Tool** to look up calls, or open a call directly from chat. Inspect its arguments, result and status together, then jump to the original conversation.
- Open **Tasks** in the workbench to see background commands from the Router and all Workers in the project, or open it in a Worker conversation to see just that Worker’s commands. Inspect output and stop a task from the popover, or expand it into the center pane without losing your place.
- **Running** shows active commands. Filter up to 100 recent **Finished** tasks by outcome, or enter an exact task ID to find an older one. Search, download or quote log output. Scrolling up pauses live following.
- Router and Worker conversations load earlier messages as you scroll. Longer ticks in Router chat indicate longer prompts. Scroll the outline to preview the message under your pointer and its neighbors without moving the conversation. Select a message to jump to it, or use the down arrow to follow the latest replies.
- In long Ticket overviews and Markdown files, the outline replaces the scrollbar. Preview a heading and its neighbors without moving the page, then click or press Enter to jump to it.
- Scrollbars appear only in the area you scroll or when you interact with a thumb.
- Typing is less prone to long pauses while the Router streams a long reply.
- Opening a project makes fewer requests. Long conversations do less work during tool calls, streaming and keyboard navigation.
- Large file trees refresh faster and use less memory. Unrelated activity no longer reloads the Ticket you’re reading or the Router’s task list.
- **Breaking:** Set project instructions once for the Router and all Workers. The separate Router instructions in Settings and project settings are gone. The API uses `sharedInstructions` on the project.
- CodeMode is on by default for the Router as well as Workers. Scripts can batch searches and filter results, but only direct calls can manage Tickets, delegate work, ask or withdraw questions, message the Router or end a turn.
- **Breaking:** Workers use three fixed presets: Quick, Balanced and Precise. Configure only the presets you need. The Router must choose one for each `worker.start`; Tickets no longer have a `profile`. Continuing a Worker keeps its original model and thinking effort. The API and config backups use `settings.models.workers` instead of a separate profile list.
- **Breaking:** The Router and Workers now start summarizing older messages in the background based on each model’s context window. The separate context limits are gone from Settings and the API. The conversation can continue while the summary is prepared, and new messages stay verbatim.
- Tickets, documents, chat, history and the message editor share one reading size. Eevee now bundles Inter and Noto Sans SC for the interface, LXGW WenKai Regular and Medium for prose and Maple Mono CN for code. No font installation or external font service is needed.
- Paper, Slate, Graphite and Lagoon each have light and dark palettes with a single theme-colored focus ring. Destructive confirmations start on Cancel.
- Long text pastes and text or code files attached to a message appear as compact summary cards (name, size or character/line count, and a first-line preview) instead of a wall of pasted text. Click a card to open a full-text reader with copy, download, Esc or backdrop close, and focus return to the card. Large file previews read only a bounded slice (8 KiB for card previews, 512 KiB for the full view with a truncation notice and original download), and the prompt sent to the model is unchanged.
- Failed attachments show a red border, short reason and their own remove button on each attachment chip (oversized files still offer **Reference instead**). Toasts dismiss after 3 seconds, or 5 seconds when they carry an action link.

### Fixed
- Saving checks the file’s contents even if another app preserved its size and timestamp. If it changes again after you open the comparison, Eevee keeps your draft and asks you to review the new version before overwriting it.
- Ctrl+F after quick open searches the document instead of the previous chat. Markdown search finds phrases across inline formatting, and quotes can distinguish repeated formatted paragraphs.
- Entering an exact local file path and pressing Enter no longer adds an unrelated file from the first page of results.
- PDF search jumps to the first matching page and highlights the first match on each page you visit. The page counter now reaches the last page in narrow views. Quote previews follow selection changes in PDFs, documents and tables.
- Scrolling through a long stretch of tool calls no longer reloads the same pages, skips replies or collapses the group you’re reading.
- Background task notifications and routine end-of-turn messages no longer split a long run of work into separate groups. Group summaries flag errors and interruptions. Select a task to open its log.
- In narrow conversations, group summaries wrap and long commands no longer push tool names out of view.
- While suggestions are loading and none are selected, Tab leaves the message editor. Pressing Enter to send dismisses the suggestions first, without sending an unfinished reference.
- Assistant messages that precede a tool call now appear directly in the conversation in reading order instead of being folded into the thinking or work group.
- After you type in an interactive block, later changes in that block stay in memory until you reset it. This keeps copies of your text out of browser session storage.
- Collapsing and reopening the Router keeps your place in a long conversation, including when reduced motion is on.
- Mermaid diagrams in Firefox now render when you open the WebUI directly from the Engine.
- The chat input’s border no longer fades on one side when resizing the chat pane in Firefox.
- Long tab titles no longer leave a wide gap before the next tab or the tab menu in the center pane.
- Withdrawing a queued message or stopping a turn keeps unsent messages available after a disconnect or restart. Editing a returned message preserves your current draft.
- Long messages no longer disconnect the live conversation at 4 MiB. The Router can look up the full text when only an excerpt fits.
- Ambiguous file links no longer silently select the first workspace. Moving the data directory no longer sends task log lookups back to its old location.
- The Engine stops with a recovery message if it can’t read any existing project records. If only some records are unreadable, the others still open and the app warns you instead of reporting a deletion.
- Startup cleanup leaves unrelated files in the trash directory alone, and rebuilding history after a reset preserves newer marks.
- File sizes now use the same decimal MB as the upload limit. Uploads report insufficient space or a locked file instead of a generic failure.
- A late summary no longer resumes a stopped or failed conversation or sends its queued messages. Manual compaction reports success only after the summary is applied.
- Handoffs keep both ends of long instructions and point back to the original messages when available.
- History previews distinguish your words, quoted passages, marks and attached images. Searching no longer pairs hits from different turns as a question and answer.
- The Board no longer flags Tickets for nonzero command exits. Exit codes and logs remain available in background task details.
- Action menus fit their contents and stay inside the window near screen edges.
- Automatic model retries share one countdown in the Router header instead of filling the conversation with errors. Recovered attempts disappear from the transcript. A final failure offers actions and expandable details in one place.
- Failed or unmatched edits no longer count as applied changes. Writing a file no longer counts every line as new, and sending a command to the background no longer implies it finished. Tool steps omit model-facing paging notes and repeated errors.
- Ctrl+K ranks matches across groups. Suggestions respect send and newline shortcuts, and moving between keyboard and mouse leaves only one menu item highlighted.
- Active tabs and their close buttons stay in view when narrowing the workspace. Markdown checklists no longer show duplicate bullets, and copying a table doesn’t cover its last heading.
- Confirmations prevent duplicate submissions and stay open on failure so you can retry.
- Loading earlier messages preserves your reading position, expanded work and turn previews even when a tool group spans multiple pages. Clicking a tick highlights the turn you chose.
- Conversations just over the stream size limit open with a smaller batch of recent messages instead of reporting that the conversation is too large.
- Searching large projects keeps the file tree mounted and preserves keyboard navigation as results arrive.
- Quoted code blocks now get syntax highlighting. Shell variables in code no longer trigger a math renderer download.
- Reaching the shared ChatGPT subscription limit no longer looks like a sign-in failure, even when the provider suggests using an API key.

## [26.1227.1] - 2026-12-27

**Upgrading from npm?** Stop the old Engine and uninstall the npm package before using the [standalone installer](README.md#getting-started). Back up your data and start with a new `EEVEE_HOME` and fresh browser site data. This release does not migrate older installations.

### Changed
- Eevee now installs from signed GitHub Releases with its own Node.js runtime. Compatible updates download only changed layers without interrupting the running Engine. Use `ev restart` when ready or set `EEVEE_NO_AUTO_UPDATE=1` to opt out.
- In setup and Settings, choose **OpenAI → Sign in with ChatGPT** to use a ChatGPT subscription, or enter an API key. The provider picker now shows sign-in options directly, labels OpenAI Codex as legacy, and only lists available integrations.
- Worker messages, replies and failures reach the Router alongside your guidance and task results after a tool round. “Send after this turn” still waits. Sending a message never interrupts the Router; use **Stop** for that.
- Message marks are stored in a single project document with atomic updates instead of mark entries in the conversation history and a separate search-table mirror; resetting the conversation clears marks explicitly.
- Router history ranges and Worker history search/continuation use native entry ranges and cursors, so branch-visible messages stay complete and continuation semantics are consistent.
- Worker trace pages back through earlier turns without the fixed scan window, shows live tool states, and includes tool durations.
- Daily usage is tracked incrementally in the background, so reading usage reports no longer scans history or writes to the database.
- Tool usage guidance is carried in each tool's own description instead of a separate dynamic tool list and merged rules section in the system prompt.
- **Breaking:** Bash and PowerShell use `async: true` instead of `background: true` to return a task ID immediately. All commands share the same execution limits. Move a waiting command to the background from its tool card, or let Eevee do it after 30 seconds by default, even while queued. The command keeps its place, output and execution timeout. Code Mode waits for the result unless the script explicitly requests an async task.
- Only commands started in or moved to the background appear in Tasks. Completed tasks stay in history, and live logs and `tasks read` use the same byte offsets for searching and resuming output.
- Engine startup no longer reports a temporary "restoring projects" unavailable state or polls readiness while recovering; projects open on demand, while unfinished work (running tasks, scheduled model retries, queued Workers and undelivered results) resumes automatically in the background.
- Project session ownership and initialization are verified from the session database itself instead of `.owner` files.
- Worker replies include the files changed during the work. A reply or failure that is ready when Eevee shuts down is delivered on restart.
- Idle projects stay closed at startup, even with open Tickets and Workers.
- A Worker that failed or was stopped shows as idle, not queued, while it keeps guidance for its next run, and no longer keeps its project open. That guidance still comes before your next instruction.
- MCP settings connection status streams live updates over WebSocket instead of polling every 1.5 seconds while a server is connecting.
- Listing and inspecting providers skips duplicate auth checks, and testing a draft provider connection reuses built-in auth definitions.
- Skill and context file discovery is cached briefly across tool rounds in a turn instead of rescanning workspace directories on every tool call.
- **Breaking:** Project event streams now send full `ProjectState` snapshots with the `snapshot` event (`{ state }`) and a `removed` event before closing when a project is deleted, instead of `change` patches with `seq`/`previousSeq`. `ProjectChange` and `applyProjectChange` are removed from `@eevee/protocol`.
- **Breaking:** Project event streams now start with a snapshot and send one `change` per visible commit. Reconnect for a fresh snapshot instead of replaying with `after`.
- **Breaking:** Use `/api` without protocol-version negotiation; `/api/v2` is not retained. Start with a new `EEVEE_HOME` and fresh browser site data. If an initialized project loses its session database, the Engine reports the problem instead of starting over at `t-1`.
- Projects now open on demand, recover selectively on startup, and release idle runtimes automatically.
- **Breaking:** API errors carry a specific `code` with `params` instead of `retryable`. An unknown workspace returns 404 and an unusable project directory 422.
- **Breaking:** `GET /projects/:projectId/tickets` searches all Tickets with `q`. Project snapshots include every open Ticket and pending question, so `history` pages only closed Tickets. Counts report `openTickets`, `runningTickets` and `pendingQuestions`, without blocked or failed count fields.
- **Breaking:** Tickets are Markdown documents with open/closed state (`closedAt`) and no separate `blocked`, `aside`, `done` or `stopped` statuses, structured to-do objects, `specVersion` rounds, or acceptance records. Workers have `closedAt` and a derived `activity` (`queued`, `running`, `idle` or `closed`); they stay open after replies or failures so the Router can follow up or retry with `worker send` in the same conversation. Closing a Worker with `worker close` is permanent and cannot be reopened.
- **Breaking:** Removed the `workerKeepRecentRatio` setting.
- Configuration imports preserve the previous model file if saving settings fails. After an interruption, the Engine finishes saving the settings on startup only if `models.json` still matches the import. If an open project cannot apply saved settings, the import reports the error without undoing the save.
- A crashed Engine no longer blocks immediate edits to model and sign-in files. Long-running updates keep their lock while the process is alive.
- Open projects retry failed settings updates automatically. Settings → Diagnostics shows projects whose saved changes have not taken effect.
- **Breaking:** Project snapshots return recent rows and totals instead of all history. Follow `history` cursors with `GET /projects/:projectId/history`. Ticket rows are short summaries with derived title, preview and `todoProgress`; read a Ticket by ID for its full Markdown `content` and Workers. Questions always arrive complete.
- Projects have permanent IDs independent of their titles. Recreating a project cannot reconnect an old tab or reuse its draft. Copy a link to a Ticket, Worker, specific Worker message (`eevee:w-3/m-42`), Router message, or file to open it in its original project.
- **Breaking:** Use short IDs within a project: `t-17` for a Ticket, `q-6` for a question and `m-42` for a message. Background tasks require the exact `task-N` ID; partial IDs no longer match.
- Settings → Providers saves new custom providers and their models together, keeping API keys in `auth.json` instead of `models.json`. Removing a custom provider also clears its saved credentials. Reverting a built-in provider's overrides keeps its login.
- Model discovery follows Google catalog pages, skips non-chat Google models, and uses the same endpoint for discovery and import. Choose the API when a provider uses several.
- Built-in providers you’re signed in to get new models and updated limits and prices from Pi’s online catalog (pi.dev) without waiting for an Eevee release. Eevee checks when it starts, after you sign in or save a key, and hourly, and keeps the last catalog for offline use. Your own model settings still take precedence. **Refresh models** checks right away. Set `PI_OFFLINE=1` to turn off the automatic checks.
- The Router composer explains what blocks a message and opens the relevant model or provider settings. Closing settings returns to the draft and cursor. If delivery is uncertain, retry the same message without sending it twice.
- Jump from a quote, Ticket or pending question to its original conversation without loading every message in between. Router and Worker conversations remember your reading position after a reload. The marks beside a conversation that jump between turns are easier to click. The composer only reminds you about questions outside the visible conversation.
- Find messages from the conversation header. The composer is a single line: **+** attaches files, mentions files or Tickets, opens slash commands and shows the Router’s model, and the context ring is always visible. The Board shows open Ticket counts, to-do progress and actions separately from summaries, and search now matches pending questions.
- Talk to the Router throughout a project. It can now read and change files and run commands itself, bring in Workers when that helps, and deliver results in the conversation. Internal coordination stays out of the chat, and the conversation loads earlier history until your latest visible messages appear. Expand the work summary on your own turns to see tool calls.
- Router messages render workspace files, line ranges, Git diffs, workspace images, Tickets and preview links as native cards and inline chips. File links and images keep their original folder when you reorder workspaces during a reply or open a copied link in a new tab. Images stay visible if you stop the reply. If you remove the folder, Eevee won’t open a same-named file from another one. With several workspaces, an image’s caption names its folder.
- The Router can compose replies from more than text: charts, timelines, wireframes, side-by-side comparisons, sortable tables, live Tickets, and controls that recalculate the text and numbers around them. They sit in the reply like any other paragraph, and their text follows your reading font and size. They can’t send messages or change your data; their buttons fill in a draft, copy text or open something in Eevee. Values you adjust survive a reload of the same tab. Search, copy and export use the initial values; **Quote current values** captures your changes. Pick a point in a chart to see what it means, or open a table row to go a level deeper, with the mouse, touch or keyboard. Switch a tab and the text and numbers that depend on it follow. Images from your workspaces can stand side by side with a caption, or change with what you pick; click one to open its file. You can read and adjust each part while the rest is still being written, and keep what is there if you stop the reply. Below a block with live Tickets you can see whether they changed since the reply, are still loading or no longer exist; copied and searched text links to them. If part of one can’t be shown, the rest stays and you can view its source, and the Router learns about it with your next message. Turn them off with **Interactive blocks in replies** in Settings → General.
- Select text in a document, diff, Ticket or conversation to preview a quote in the Router composer. Click the input or press `Mod+I` to use it. **Add to draft** collects several passages. If chat is closed, **Ask Router** opens it without replacing what you’re reading.
- Draft passages stay underlined. Sent passages stay highlighted, with a marker to jump to the exchange or ask a follow-up. Click a quote in chat to return to its source. The file toolbar and `Mod+I` without a selection let you ask about the whole file. **Breaking:** `GET /projects/:projectId/router/threads` lists the exchanges about a file.
- Answer questions where the Router asked them. Choose an option and add a note, write your own answer under **Other…**, or come back later. Enter moves to the next question. Pending questions link back to the same place, with your choices and current step saved. Withdrawn questions are not recorded as decisions.
- The Board keeps the Ticket list beside the selected Ticket. Its detail has two centered tabs, Overview and Workers: Overview is read-only Markdown maintained by the Router (select text to quote it and tell the Router what to change), and Workers shows Worker status and opens the selected Worker’s background tasks and continuous transcript in the same pane. Closing a Ticket closes its idle Workers together and preserves their history. Closing a Worker asks for confirmation and offers to stop active background tasks when they block closing. Stop a Ticket’s background tasks before deleting it.
- Users no longer edit Ticket Markdown directly. User reopens, closes and deletions on the Board and user closes of Workers are written into the Router’s context without starting extra model runs; when the Router is busy they are placed at the next natural boundary in their original order. Worker messages and replies go straight to the Router, and every finished Worker answer is reported instead of dropping earlier replies when newer input arrives.
- Asynchronous results return to the Router or Worker that started the task, even after it replies. An idle creator wakes; one whose last run failed sees the result with the next instruction instead of retrying automatically. User stops notify the creator; agent stops stay silent. Shutdown prevents queued or newly requested commands from starting and reports background cancellations on reopen. After a crash, queued tasks can resume, but a command that may have already started is reported as `interrupted` instead of being run again.
- **Breaking:** `ticket close` and the Board refuse to close a Ticket with running or queued work, undelivered results, active tasks or unfinished cleanup, and name the Workers and reasons. Before closing, the Board lists the idle Workers that close with it. Reopening a Ticket never reopens its Workers. To permanently stop one Worker, use `worker close { workerId }`. If background tasks are active, the response is `closed: false` with `reason: background_tasks_active` and the task list. `stopTasks: true` also cancels those tasks without sending completion notices. Cleanup survives restarts.
- Public knowledge on a Ticket lives in its Markdown: to-dos under `## Todos` as `- [ ]` checkboxes and curated Worker replies under `## Reports` as links with short notes. Workers read linked replies directly by `eevee:w-N/m-M` address and can search only their own history. Delivering to the user means explaining the result in the Router conversation and closing the Ticket. User answers to questions and user close actions survive compaction verbatim, and recently closed Tickets appear in the Router’s opening.
- Failed runs say when an account is out of quota, instead of reporting a rate limit, and link to the provider settings.
- Back returns to where you were reading, including scroll position and focus. If you open something else while a source is still loading, your latest choice wins.
- Choose **Continue this work** to reference a Ticket in your draft. Nothing is reopened or assigned until you send a message and the Router acts on it.
- Workers can search and read their own history and open linked `eevee:` message addresses even after compaction, with paged results.
- **Breaking:** Ticket lifecycle and Worker closing on the HTTP API use `POST /projects/:projectId/tickets/:ticketId/open`, `/close` and `POST .../workers/:workerId/close` for closing a specific Worker. User `/edit` is removed; only the Router edits Ticket Markdown with `ticket edit`. The `/stop` and `/aside` endpoints and ticket `DELETE` revision bodies are removed.
- **Breaking:** Use a Worker ID such as `w-42` instead of a conversation or run number. Under `/projects/:projectId`, look up the owning Ticket at `/workers/:workerId` and read `entries`, `stream`, `tasks` or `result` under `/tickets/:ticketId/workers/:workerId`. A Ticket includes each Worker’s latest `reply`; `result` returns the full text of a reply and the files the Worker edited.
- **Breaking:** The Router manages Tickets with `ticket` (`open`, `edit`, `close`, `list`) and Workers with `worker` (`start`, `send`, `close`, `trace`). Use `read` with `eevee:t-N`, `eevee:w-N` or a message link to inspect them. Workers can send a nonblocking `message_router` while continuing other work. When blocked, they can finish their turn with a question and resume in the same conversation when the Router replies.
- **Breaking:** `ask_user` takes structured questions and an optional Ticket reference. Answer with `POST /projects/:projectId/questions/:questionId/answer`. The Router can withdraw obsolete questions with `withdraw_question`.
- Resolve a file or directory reference exactly with `GET /projects/:projectId/files/resolve`, which returns `file` or `directory`. Annotations and message links open that target or report it as unavailable, never one with a similar name.
- **Breaking:** `GET /projects/:projectId/usage` now returns totals, `byRole` and `daily` together. The separate `/usage/daily` endpoint has been removed.
- Press `Alt+3` to browse the history tree. Search messages and marks by one or more words, or by an exact phrase in quotes, filter by date, switch between dialogue, your messages, marked messages and all activity, and jump to the original without changing the Router’s work.
- You and the Router can each mark the same message, optionally adding an explanation and links to related messages. The Router uses `history` to find or change its marks, and still sees the latest ones after its conversation is compacted. Reading a message still returns the original.
- Workers can choose direct tools or Code Mode without a mandatory discovery step. Tool guidance follows the enabled tools.
- With a 400K working context, Workers start background compaction at about 380K. They keep the latest message boundary and everything added while summarizing, without a separate retention setting.
- Workers see their Ticket Markdown and the curated Report links in their opening context, with linked replies read on demand.
- After compaction, Workers retain their Ticket, original assignment, recent Router guidance and running tasks, even after a fallback summary. The handoff links back to the source entries, distinguishes completed work from pending checks and lists recent files, prioritizing modifications.
- **Breaking:** The Router now uses `history` instead of `memory`. Browse exchanges by year, month and day, filter by speaker or Ticket, and search and read originals even after compaction. Workers use the same tool name for their own records and permitted reports. Compaction no longer inserts a memory timeline.
- The Router can read individual past messages or a range of them, and cite them with links such as `[original request](eevee:m-27)`. In the Web app these links jump to the message in the current project's conversation.
- Router compaction preserves the thread of your discussion, distinguishing your decisions from proposals. The handoff includes recent directions with original message links, open Tickets, pending questions and running tasks, even after a fallback summary.
- Custom Router instructions, from the project or Settings, now add to Eevee's built-in Router guidance instead of replacing it. Remove any copied default guidance from your instructions.
- The Router can inspect a Worker’s recent turns, tool calls and errors without interrupting it, and checks why a Worker failed before deciding whether to retry it or start another Worker.

- Questions show what each option means before you choose, and link to their Ticket.
- If projects fail to load, retry from the welcome screen instead of reloading the page.
- First-time setup goes one step at a time: connect a provider, choose the Router model, set up Worker profiles and pick a project. A live preview shows what each choice affects, **Back** revisits a step, and setup resumes where you left off. New projects take their name from the directory.
- Switch projects and browse files on the left, open the Board and documents in the center, and talk to the Router on the right. Resize or collapse either side independently. Eevee remembers both; double-click a divider to reset its width. On narrower desktops the sidebar becomes a drawer before chat does.
- Switch projects from the top of the sidebar. The menu lists what needs you first: pending questions, then active work and new replies. A dot marks a new reply or running work. Each project reopens with the Board or documents you left. On phones, a bottom bar switches between the conversation, Board, documents and projects.
- Selecting a Ticket in the Board’s left list shows its detail on the right with two centered tabs: Overview (the Router’s read-only Markdown) and Workers (Worker status, background tasks and the continuous transcript in the same pane).
- Router replies prompted by a Worker name the Ticket they came from. The Router writes Ticket Markdown, Report link notes and delivery explanations in your language.
- The Board shows every open Ticket and every Ticket with a pending question, however old.
- Search on the Board and in the command palette covers Tickets in the project, including requirements, to-dos, pending questions and Workers. Each result shows the sentence that matched and opens that Ticket in the Board. API clients find matches under `matches`.
- The browser’s Back and Forward buttons, the phone’s back gesture and Eevee’s own Back share one history. Back closes an open dialog or menu first.
- Every project, Ticket, Worker, Worker message, Router message and file has its own address. Reload it, bookmark it or open it in a new tab. Links copied from Eevee are web addresses, and pasting one into a message turns it into a reference. The page title names what you are looking at.
- Relative links in replies and Markdown documents, such as `docs/guide.md` or `src/main.ts:12`, open the file. Links to a heading scroll to it, in the same file or another one, and links to a directory show it among the project files. The address of a file keeps the lines or heading.
- Error messages say what happened and what to do next in your language, beside the field they concern, with the original text under Technical details.
- If the Engine stops, Eevee says so once, reconnects when it is back and keeps your drafts. If it comes back as a newer version, Eevee asks you to reload the page. If a project is deleted elsewhere, Eevee tells you and moves on.
- A provider’s page lists its models first and keeps connection options under **Connection**.
- Signing in to a provider is in your language from start to finish. The verification page opens with the device code filled in when the provider supports it. You can still copy the code. After you sign in to a provider or an MCP server, the page your browser lands on says what to do next in Chinese and English.
- Settings → MCP can sign you out of a server, and its status updates by itself while the server connects. **Breaking:** MCP server status reports `signedIn` instead of `authRequired`.
- Status labels, links, errors and code are easier to read in all four themes, light and dark. Code uses the theme’s own colors in files, diffs, messages and the editor, and stays readable on changed and selected lines.
- When a background task ends, the Worker’s conversation shows the command, how it ended and a link to its output, instead of the text written for the model.
- Documents use one toolbar for every file type. Files that cannot be shown explain why and what to do next.
- In the document editor, line numbers no longer cover the code when you scroll sideways, and the find panel fits a narrow pane.
- Tab reaches every area that scrolls, such as code, tables and logs, so the arrow keys can scroll it, in Safari too. Screen readers say who wrote each message and can jump between messages by heading. On an iPhone, tapping a text field no longer zooms the page.
- Font size is now **Reading size**, with a sample beside it. It covers the conversation, questions, Ticket Markdown and Worker transcripts, documents and code. Your current setting carries over. The rest of the interface follows the browser’s zoom and default font size.
- Unsaved document edits survive switching projects, and Eevee asks before discarding them.
- Forms show each error beside its field. If no model is ready, the composer says so before you type.
- Queued messages show when they will be delivered and how many files they carry. Read one, send it now, or withdraw it to edit the draft. Removing a message or draft can be undone.
- A file you mention with `@` stays in the sentence as its path. `@` finds files by any part of the name and also finds closed Tickets once you type. Full-width `＠`, `／` and `、` open the menus too, and both menus work with screen readers.
- Drop files anywhere on the Router, or drag a Ticket there to mention it. When some files don’t fit, Eevee attaches the rest and names the ones it left out. Photos over 4 MiB are made smaller instead of refused.
- Pasted long text can be edited or put back in the message, and no longer counts toward the four files. Attached images zoom, and the arrow keys move between them.
- While the Router is working, the send button says the message will steer the current work.
- Press ↑ in an empty composer to bring back a message you sent.
- Tool steps show the whole command, open the file, Ticket or Worker they name, and have copy buttons. Command output starts at the end, where errors are. When a command has been silent for two minutes, its step says for how long.
- Find searches the words you see instead of the Markdown behind them, marks every match and opens the thinking that contains one.
- Long messages you sent fold to eight lines. A reply cut off by the length limit offers **Continue writing**. **Copy conversation as Markdown** is in the command palette.
- Copy a table as a real table, a formula as LaTeX or an error with one click, and click an image in a reply to enlarge it.
- The marks beside a conversation take one Tab stop and move with the arrow keys. The jump-to-latest button shows when work is still going on below. On touch screens, only the last message keeps its actions in view; tap another message to show its own.
- Icon buttons explain themselves on keyboard focus as well as on hover, and every button shows when it is pressed. Unselected checkboxes, radio buttons and switches are easier to see.
- On touch screens, buttons are at least 40 px, colors no longer stick after a tap, and the actions for selected text sit at the bottom, clear of the system menu.
- Times read the same way everywhere, and pointing at one shows the full date. The Workers tab says when a running Worker started.
- Come back to where you left off. Replies you haven’t seen are marked on the project and on the chat button, even after a reload, and a **New messages** line shows where they start. Finished Tickets keep a dot until you open them.
- System notifications name the project and quote the question or reply, and clicking one opens it. Eevee offers to turn them on once, when work first starts. If another project has a question or its Router fails while you are using Eevee, a notice in the page takes you there. The tab icon shows when a question is waiting.
- **Needs attention** also lists questions the Router asks outside any Ticket. Tickets say how many of their background tasks failed until you open them, and opening one no longer hides those failures from the Router.
- Each Ticket on the Board has a menu to pin it, move it up or down, ask the Router about it, copy its link or set it aside, on touch screens too. Resetting the order can be undone, and group headings stay in view while you scroll.
- An open Ticket shows when it last changed, its to-do progress and, once finished, how long it took. Queued work no longer spins as if it were running.
- The tab menu lists every open document and can close the others or reopen the ones you closed. Tabs with the same file name also show their directory.
- Press `Mod+.` to hide both side panels and read, and again to bring them back. `Alt+2` opens the Board.
- The command palette starts with what you used last, lists Tickets that need you first and can search the conversation history for what you typed. The project menu can be filtered once you have more than eight projects.
- Settings, project and MCP forms mark unsaved changes and ask before you leave them, whether you switch sections, close the dialog, go back or close the page.
- Settings → General is grouped by topic, and the command palette finds each group, such as the network proxy. It now holds the Router instructions for every project. A project’s settings can replace them for that project.
- Settings lists what needs attention, such as a missing directory or a provider without a key, with a button to where you fix it. API clients find the project of a workspace issue under `projectId`.
- Settings → Usage breaks use down by model, adds up all projects, shows 14, 30 or 90 days and says when a model without a price is missing from the cost. The daily chart works with the keyboard and touch.
- Copy diagnostics with the version, status and recent log in one click. If part of the page crashes, you can copy the error or reload the page.
- Paste a whole `.env` file to add its variables. Values stay hidden until you select them. Eevee points out when a project directory is your whole home folder or drive.
- Before importing a config, see what it replaces and export the current one. Deleting a project or a saved key says what will be lost.
- MCP servers with a problem say what it is in the list and open their log. If adding several servers fails partway, the ones left stay in the box. Adding a server starts with common ones, such as Playwright, Context7 and Notion, that fill in the form, and **Reset** undoes unsaved changes.
- Skills can be searched and show where they come from. The welcome page can change the language and theme.
- Open files keep up with changes on disk. When a run ends, or you return to the window or the tab, the document, its diff and the file list show the latest version. If you have selected text or are watching media, Eevee tells you instead of reloading. Documents reopen where you stopped reading.
- Preview more files: files without an extension, dotfiles and unfamiliar types that contain text, audio and video, and text in GBK, Big5, Shift JIS and other encodings, which is read-only. Text files over 1 MB open in parts, and you can jump straight to the end.
- Long Markdown files have an outline. Markdown, CSV and SVG can switch to their source, tables number their rows and load past the first 250, and images show their dimensions, zoom to actual size and can be copied. Line wrapping is remembered.
- Press `Mod+F` to find text in the document or diff you are reading, including folded and off-screen lines. With the Router beside a document, it searches the side you are using.
- Review changes one after another: step to the previous or next changed file from the diff, see how many lines each changed file changed, and compare the old and new version of an image. Opening a changed file from the changed files list goes straight to its diff.
- When a file changes on disk while you edit it, compare both versions before you overwrite one. A side-by-side diff becomes a single column where it would not fit.
- Quick open goes to a line with `main.ts:42`, opens files in ignored directories by their full path and can retry after an error. The file list names the directories it leaves out. API clients find them under `hidden` in the file tree, and line counts under `additions` and `deletions` in the Git status.
- Open a document, picture or recording in its default app, or show any file in its folder, from the document menu or when Eevee can’t preview it. Scripts, programs and web pages can only be shown in their folder. API clients use `POST /projects/:projectId/files/open`.
- Background task output is taller, says when it only shows the end, and has links you can click. Copy it, or open the full output, which follows a running task and can be downloaded. API clients read the raw log at `/tasks/:taskId/log`.
- Settings → Diagnostics can check for a new version. When there is one, it gives you the command to install it and a link to what changed. API clients use `GET /system/update`.
- First-time setup lets you sign in to a provider or enter its key without leaving the page, and test the chosen model before you start.
- Images that a tool reads or returns appear under its step in the conversation. Select one to enlarge it.
- When choosing a model, type part of its name and press Enter to take the first match. Confirming text in an input method no longer picks an option in searchable lists.
- Right-click a tab or a project file, or press the menu key, to close tabs, copy the path, view the diff, or show the file in its folder.
- The list of keyboard shortcuts is complete, including `Alt+2` for the Board. On layouts such as Dvorak, shortcuts follow the letter you type instead of the position of the key.
- Mark up an attached picture before sending it: open it and choose “Mark up” to add boxes, arrows and numbers. Until you reload the page, the marks can still be changed.
- PDFs open in Eevee’s own viewer. Select text to ask about it, search every page, jump to a page and zoom; quotes keep their page number and lead back to the passage. Files it can’t open fall back to the browser’s viewer.
- Word documents open in the document panel with their headings, tables, links and pictures. Select text to ask about it, search it or use the outline.
- Mermaid code blocks in replies and documents are drawn as diagrams that follow the theme. Click one to enlarge or download it, or switch back to its source.
- Sent messages and replies stay in history. Send a new message to change direction or continue a stopped or truncated reply. Retry is available only after a failed turn and continues from the recorded work, including tool results.
- The Board labels unfinished work as open Tickets, separate from the count in progress. Tooltips show keyboard shortcuts, and history previews no longer show Markdown syntax.
- Screens carry less text: explanations, repeated titles and notices that only confirmed what you could already see are gone, and each action has one name throughout.
- Settings → General can reset the reading size. The **Chat width** setting is gone, since the chat now has its own resizable pane.
- Typing `、` at the start of a message no longer opens the slash command menu.
- Settings → Models lists every Worker profile with its description. The Router sees and uses only the profiles you choose a model for, and picks up changes on its next request. First-time setup suggests the Router model for **Balanced**.
- Context Size and the network proxy in Settings save when you leave the field or press Enter. Collapsing, revealing and refreshing project files are in the file list’s menu. **Ask Router** is in an open Ticket’s toolbar.

### Removed
- **Breaking:** Removed `GET /projects/:projectId/tasks` and `listProjectTasks`. List background tasks for the Router or a specific Worker instead.
- **Breaking:** Removed the `recovery_pending` and `recovery_failed` API error codes.
- **Breaking:** Removed the default Worker model (`settings.models.worker`). Every Worker now starts from a profile, and the Router can no longer name a model directly. Choose a model for at least one profile, or no Worker can start.
- **Breaking:** Removed Today and its tools and API.
- **Breaking:** Removed the Dreamer role and its model slot in Settings → Models. Settings, config imports and provider affected-role reports no longer accept or report `settings.models.dreamer`, and Usage no longer shows a Dreamer breakdown.
- **Breaking:** Removed Inbox, its shortcut, dedicated review and failure forms, and the old Inbox API. Questions and answers stay in the Router conversation.
- **Breaking:** Removed the Memory page, `/memory` endpoints and the `memory.updated` event. Use the project API to set `sharedInstructions` for both roles and `routerInstructions` for the Router alone, replacing `memory` and `instructions` respectively.

### Fixed
- Files always come from the folder you picked, even after a project’s folders are reordered, added or removed elsewhere. This covers quick open, the file tree, changes, attachments, saving and going back. Open pages now pick up such changes at once, and a file with unsaved edits stays open when its folder leaves the project. **Breaking:** file endpoints name a workspace by a key such as `ws-34nnav47af7a5` instead of its position.
- Replaying an answer to a Worker question after a restart no longer starts another turn. When several Workers receive answers at once, they resume within the project's concurrency limit.
- Deleting or opening a project while the Engine is still checking it for unfinished work at startup no longer fails or opens its session twice, and shutdown waits for that check to finish.
- Reading a background task right after it starts no longer reports its log as unavailable.
- Router instructions to a Worker appear exactly as written, even when they contain text such as `</ticket>` or `[Assignment]`.
- A conversation whose newest message is too large to show now says so instead of reconnecting endlessly.
- A queued Worker sees its assignment and all waiting guidance in order before it first acts, even after a restart.
- A command that fails after moving to the background stays in Tasks and counts as failed on the Board, even if the runtime could not record a shell result.
- Messages steered into a busy Worker or delivered when a background task finishes are reported to the Router even when they start a separate turn, and retried or replayed `worker start`/`worker send` tool calls no longer deliver duplicate instructions to a Worker, even beyond 200 earlier dispatches.
- Saving an empty provider API key no longer writes an empty credential, and saving unchanged model settings no longer rewrites the config file or reloads models.
- `find` supports brace and character-class globs (such as `*.{ts,tsx}` and `[ab].ts`), keeps respecting `.gitignore`, and stops early once the limit is reached. `grep` with a `glob` filter also respects `.gitignore` again.
- The file write guard now tracks `edit` changes, so editing a file and then writing it is no longer rejected as externally modified, and read versions survive an Engine restart within the same context.
- MCP `tool_search` uses Pi's built-in deferred-tool search, the MCP extension tool list stays stable while servers connect or disconnect, and `read_mcp_resource` uses upstream content conversion with raw MCP `contents` in `structuredOutput`.
- Older conversation history pages and gaps between loaded ranges are paged through Pi's native transcript paging instead of failing when an entry is hidden.
- Tool diagnostic messages render as separate severity badges instead of leaving `[warn]` text in tool output. Tool durations use native measured durations, completed tool calls read their committed result, and nested Code Mode steps show full arguments while running and final call details when settled. Context token usage estimation uses Pi's native estimator.
- Git status and diff processes stop promptly when the browser disconnects. Committed file previews read raw bytes without corrupting binary files through text decoding.
- Rolling back project settings changes no longer emits change notifications for reverted writes, and stored settings reads do not reuse a cache entry validated against a different schema.
- MCP server `protocol` and `oauth` settings and per-request `timeout` are now saved and applied instead of being rejected by validation or silently ignored. `oauth.clientSecret` is redacted in API responses and kept when saving an untouched form.
- Large, oversized or non-PNG/JPEG image attachments (such as BMP) are decoded, resized and converted to fit the model's image limits before sending. Tool-produced images from MCP servers and Code Mode are also fitted before entering the conversation, and images that cannot be prepared are explained in text instead of breaking later requests.
- Model-level `headers` settings are applied to model requests through `Model.headers`, and custom model `compat` fields are validated instead of accepting invalid types or values silently.
- Code Mode's default 30-second timeout is now a persistent deadline that does not restart after a script pauses, and the tool description documents it.
- `grep` searches directly with ripgrep and stops once the requested match limit is reached.
- Background task logs stream new output live instead of polling every two seconds. File thread views refresh when new messages arrive.
- Slow conversation tabs apply backpressure instead of being disconnected once 4 MiB of frames queue up, and reconnecting a conversation stream resumes right after the latest received entry. Invalid live-state data no longer makes a running session look idle.
- Sign-in failure pages keep the specific failure reason, and signing in to a provider uses the standard browser landing page while the in-app panel tracks progress.
- Compaction lets the provider size the summary request instead of cutting it off at 16,384 tokens, which could leave no room for the summary after a long reasoning step.
- Compaction summaries no longer run an extra default summary request after a failed custom summary, and summary calls are persisted per attempt so an Engine restart does not bill the same attempt twice.
- Provider and MCP server pages in Settings no longer scroll sideways, and narrow windows switch to the stacked Settings layout sooner.
- File links in Code Mode steps still work after a conversation reloads, even when the arguments are too long to show.
- A custom Radius gateway now handles both sign-in and model refresh. Refresh models after upgrading if your cached catalog has no gateway recorded.
- Stopping the Router restores messages queued just before it stops, including their original text and attachments.
- The file tools preserve a leading `@` and Unicode spaces in file names.
- Usage by day and by role says when models have no price instead of showing `$0`.
- Every copy button says when copying fails.
- `ev status` and `ev doctor` report the version of the running Engine instead of the installed one, and `ev doctor` says when a restart is needed.
- A custom provider at an IP address or an `api.` host gets an ID that identifies it, such as `127-0-0-1`, instead of `127` or `api`.
- A conversation stays at the latest message while images load, both after you send one and when you open it.
- On Windows, a diff no longer marks every line as changed when Git converts line endings.
- Cancelling the file picker in Settings no longer closes Settings, and the notification switch follows the browser’s permission.
- Selecting a Ticket in the composer inserts its exact ID, such as `@t-17`. Ticket and Worker references no longer attach same-named files, and file mentions preserve leading dots.
- Adding an MCP server under an existing name no longer overwrites the existing server.
- Typing right after opening the command palette no longer loses the first letters.
- Scroll bars appear again when you point at an area that scrolls.
- Selecting text in a reply survives while the reply is still being written and when it finishes.
- Bold text next to Chinese characters and punctuation no longer shows its asterisks.
- High contrast mode shows switches, selected options and field borders. With reduced motion, signs of ongoing work fade gently instead of freezing.
- The actions for selected text stay inside narrow windows, appear once you release the mouse and close with Esc.
- “Loading…” no longer flashes when something opens quickly, and the browser’s own toolbar follows the theme.
- Long runs show minutes and hours instead of only seconds, and change counts include files a Worker wrote from scratch.
- Pasting from Word or Excel keeps the text instead of attaching a picture of it, and pasting a file such as a PDF or a log attaches it.
- Sending a message while you are reading further up scrolls to it.
- Errors stay on screen longer than other notices, and notices wait while you point at them.
- Manual compaction reports whether it ran or why it was skipped, both from the command palette and from `/compact`. A summary that fails is reported as a failure, not as a conversation too short to compact.
- Links on tool steps that read a message open that message.
- Stopping the Router or a Worker while it runs a command shows **Stopped** in the conversation until the next run.
- When your message and Worker messages are handled together, the conversation shows all the work and names the Tickets the reply answers.
- Usage reports now accept models that report image output tokens.
- A Worker sign-in issue no longer blocks Router messages. The Engine rejects images before queuing them for a text-only Router model.
- Reopened projects can go idle and release resources even if a connection to the old session is still open.
- Stopping a Ticket now honors `If-Match`. Revision conflicts return the same Ticket as a normal read, without internal storage fields.
- Stopping a background task while its log closes no longer overwrites the command’s result with “cancelled”. Queued tasks also preserve errors thrown during launch.
- Waiting for a project’s MCP server to connect no longer blocks saving another project or exporting settings.
- Open projects now update Router and active Worker context budgets when a model definition changes, including catalog refreshes that keep the same model ID. The context meter respects per-model overrides that turn off automatic compaction.
- Router messages, pauses, restores and manual compaction now respect the order in which the Engine receives them, even when a template or attachment is slow to load.
- Deleting a Ticket no longer removes its Workers’ usage from project history or changes daily totals based on when you opened Usage.
- Temporary failures saving Board summaries no longer interrupt live project updates. Summaries catch up automatically when storage recovers.
- Editing or withdrawing a queued message keeps its annotations, original attachments and template text separate from your existing draft.
- Small context windows no longer start background compaction after nearly every file read.
- Whole-file writes now reject stale reads instead of silently replacing another Worker's changes. Targeted edits can still merge independent changes.
- Code Mode file changes now appear in Worker reports and handoffs. The Router also remembers messages dispatched through Code Mode.
- Embedded workspace images and previews now resolve to the same file across multiple workspaces without prefix guessing or flashing back to loading when a reply finishes streaming.
- File line links now scroll to and highlight exact physical lines in Markdown, CSV/TSV and Git diffs; explicit links switch cleanly between source and Diff without discarding unsaved edits, resetting background Diff tabs or firing duplicate aborted requests.
- Small text meets a 4.5:1 contrast ratio on the page and panels in every theme, and radio buttons, switches and status dots are now true circles.
- The remaining English labels in tool activity and document previews are now translated.
- Ticket related conversations now index long project histories beyond 2,000 entries, ignore links inside code blocks, and refresh live on new Router turns without interrupting earlier pages.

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
