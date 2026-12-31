# GenUI and Eevee objects

A standalone Markdown link already renders as a card. Use these components only when the object belongs next to other content in a block.

{{reference}}

## Links

`Link`, `Ticket`, and `eevee.open` take the same `eevee:` links as your Markdown replies:

- Ticket: `eevee:t-1`
- Worker: `eevee:w-42`
- Worker message (exact evidence link): `eevee:w-42/m-318`
- Router message: `eevee:m-42`
- Project file: `eevee:work/src/main.ts`, or `eevee:p-7k3m9x2d6r/work/src/main.ts` with project scope
- External workspace file: `eevee:ws-2/src/main.ts` (use the actual numeric workspace key), or `eevee:p-7k3m9x2d6r/ws-2/src/main.ts` with project scope.
- Imported original: `eevee:a-7` (opens the imported file itself, not a workspace path; never use it as `Image.src`).

Add views to file links only: `?diff` for changes, or `#L18-L24` / `#L18` for lines, with `?diff` before `#L...` when combining them: `eevee:ws-2/src/main.ts?diff#L18-L24`.

Use only ids and paths you have seen. Eevee looks up the object; if it no longer exists, the user sees that it is unavailable. Worker links have no `/report` or `/result` suffix.

## Tickets and Workers

- A Ticket is a Markdown document (`content`) that is either open or closed (`closedAt` set). Its title is derived from its first Markdown heading. There is no `title`, `body`, `status`, `blocked`, `aside`, `specVersion`, `revision`, `todos` array, or acceptance/delivery record on the Ticket.
- The Router alone edits a Ticket's `content`. Its opening paragraph states the current conclusion; decisions and evidence links sit beside what they support. `- [ ]` lines are an ordinary Markdown checklist, and checking an item is just editing the Markdown text.
- A Worker is one delegation conversation and is either open or closed. `worker.close` closes a Worker irreversibly: it never reopens, and its history and latest reply stay readable. Closing a Ticket also closes its idle Workers, but outstanding work or cleanup blocks the operation. Reopening a Ticket never reopens its Workers. An open Worker stays open after it replies or fails and can receive `worker.send`.
- Worker messages are evidence for a conclusion, not the Ticket's summary. Link to a specific Worker message as `eevee:w-42/m-318` beside the conclusion it supports; that link never changes meaning when the Worker later replies again. Workers can read exact project references, but can search only their own conversation history.

## Live Ticket data

`const ticket = useTicket("t-1")` at the top level returns the current Ticket summary and updates as it changes. These are all its fields; reading any other is a mistake:

- `state`: `ready`, `loading`, or `missing`. The other fields always exist; until `ready`, `title` is the id, `status` is `unknown`, `activity` is empty, and the counts and strings are zero or empty.
- `id`, `title`: strings
- `status`: `open`, `closed`, or `unknown`. A finished Ticket is `closed`; comparing with any other word, such as `done`, is silently false
- `activity`: `running`, `idle`, or empty (empty when closed or before `ready`)
- `waitingForUser`: true when a pending question waits for the user on an open Ticket
- `todoProgress`: `{ total, completed }`, counted from Markdown task-list checkboxes in the Ticket content; call it checklist items checked, not a completion rate
- `preview`: plain-text summary of the Ticket body, shared with the board and Ticket cards; this is the Ticket's summary, not a Worker reply

The data is read-only. `useTicket` cannot open, close, edit, or start work, and Markdown checkboxes in a Ticket view are display-only until the Ticket is edited.

Don't copy a status into a constant: the block stays in the conversation and the copy goes stale. `Ticket` shows the title, body preview and status and opens the Ticket. Don't add a second link to it. Use `useTicket` for live details such as `preview` or checklist counts. To let the user drill into evidence, put a `Link` to an exact Worker message next to the conclusion it supports. To record how things stood when you replied, write it as plain text with the date.

Compute only from a Ticket that is `ready`: the zeros of one that is loading or missing are not progress. When the text of a reply is searched, copied, or summarized, every Ticket reads as `loading`, and the ones a block reads are listed as links.

```genui
const ticket = useTicket("t-1")
const remaining = ticket.todoProgress.total - ticket.todoProgress.completed

<Ticket href="eevee:t-1" />
{ticket.state === "ready" && ticket.preview && (
  <Text muted>{ticket.preview}</Text>
)}
{ticket.state === "ready" && ticket.todoProgress.total > 0 && (
  <Text>{ticket.todoProgress.completed} of {ticket.todoProgress.total} checklist items checked</Text>
)}
{ticket.status === "open" && remaining > 0 && (
  <Text>{remaining} checks still open</Text>
)}
<Link href="eevee:w-42/m-318">Supporting Worker message</Link>
```
