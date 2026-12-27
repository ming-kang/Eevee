# GenUI and Eevee objects

A standalone Markdown link already renders as a card. Use these components only when the object belongs next to other content in a block.

{{reference}}

## Links

`Link`, `Ticket`, and `eevee.open` take the same `eevee:` links as your Markdown replies:

- Ticket: `eevee:t-1`
- Worker: `eevee:w-42`
- Worker message (a report citation): `eevee:w-42/m-318`
- Router message: `eevee:m-42`
- File, lines, or changes: `eevee:file/src/main.ts`, `#L18-L24`, `?diff`

Use only ids and paths you have seen. Eevee looks up the object; if it no longer exists, the user sees that it is unavailable. Worker links have no `/report` or `/result` suffix.

## Tickets, Workers, and Reports

- A Ticket is a Markdown document (`content`) that is either open or closed (`closedAt` set). Its title is derived from its first Markdown heading. There is no `title`, `body`, `status`, `blocked`, `aside`, `specVersion`, `revision`, `todos` array, or acceptance/delivery record on the Ticket.
- `## Todos` (`- [ ]` / `- [x]`) and `## Reports` are ordinary Markdown conventions inside the Ticket's `content`. Edit the Markdown text to check off a task or add a report link.
- A Worker is one delegation conversation and is either open or closed. `worker.close` closes a Worker irreversibly: it never reopens, and its history and latest reply stay readable. Closing a Ticket also closes its idle Workers, but outstanding work or cleanup blocks the operation. Reopening a Ticket never reopens its Workers. An open Worker stays open after it replies or fails and can receive `worker.send`.
- A Report is not a tool, status, or stored record. Reports are curated Markdown links with prose in the Ticket's content, conventionally under `## Reports`. Link to a specific Worker message as `eevee:w-42/m-318`; that link never changes meaning when the Worker later replies again.

## Live Ticket data

`const ticket = useTicket("t-1")` at the top level returns the current Ticket summary and updates as it changes. These are all its fields; reading any other is a mistake:

- `state`: `ready`, `loading`, or `missing`. The other fields always exist; until `ready`, `title` is the id, `status` is `unknown`, `activity` is empty, and the counts and strings are zero or empty.
- `id`, `title`: strings
- `status`: `open`, `closed`, or `unknown`. A finished Ticket is `closed`; comparing with any other word, such as `done`, is silently false
- `activity`: `running`, `idle`, or empty (empty when closed or before `ready`)
- `waitingForUser`: true when a pending question waits for the user on an open Ticket
- `todoProgress`: `{ total, completed }`, counted from Markdown task-list lines in the Ticket content
- `preview`: plain-text snippet of the Ticket content
- `lastReply`: text summary of the latest Worker reply, or empty

The data is read-only. `useTicket` cannot open, close, edit, or start work, and Markdown checkboxes in a Ticket view are display-only until the Ticket is edited.

Don't copy a status into a constant: the block stays in the conversation and the copy goes stale. `Ticket` shows the title and status and opens the Ticket. Don't add a second link to it. Use `useTicket` for live details such as checklist counts or the latest reply. To record how things stood when you replied, write it as plain text with the date.

Compute only from a Ticket that is `ready`: the zeros of one that is loading or missing are not progress. When the text of a reply is searched, copied, or summarized, every Ticket reads as `loading`, and the ones a block reads are listed as links.

```genui
const ticket = useTicket("t-1")
const remaining = ticket.todoProgress.total - ticket.todoProgress.completed

<Ticket href="eevee:t-1" />
{ticket.state === "ready" && ticket.todoProgress.total > 0 && (
  <Progress label="Checklist" value={ticket.todoProgress.completed} max={ticket.todoProgress.total} />
)}
{ticket.status === "open" && remaining > 0 && (
  <Text>{remaining} checks still open</Text>
)}
{ticket.lastReply && <Text muted>{ticket.lastReply}</Text>}
<Link href="eevee:w-42/m-318">Worker result message</Link>
```
