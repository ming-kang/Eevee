# GenUI and Eevee objects

A standalone Markdown link already renders as a card. Use these components only when the object belongs next to other content in a block.

{{reference}}

## Links

`Link`, `Ticket`, and `eevee.open` take the same `eevee:` links as your Markdown replies:

- Ticket: `eevee:t-1`
- Worker or its report: `eevee:w-42`, `eevee:w-42/report`
- File, lines, or changes: `eevee:file/src/main.ts`, `#L18-L24`, `?diff`
- Message: `eevee:m-42`
- Delivery: the link returned by `ticket accept`

Use only ids and paths you have seen. Eevee looks up the object; if it no longer exists, the user sees that it is unavailable.

## Live Ticket data

`const ticket = useTicket("t-1")` at the top level returns the current Ticket and updates as it changes:

- `state`: `ready`, `loading`, or `missing`. The other fields always exist; until `ready`, `title` is the id, `status` is `unknown`, and the rest are empty.
- `title`: string
- `status`: `open`, `blocked`, `stopped`, or `done`, as set by you or the user; `blockedReason` says why it is blocked
- `activity`: what its Workers are doing: `running`, `stopping`, `replied`, `reported` (saved, not yet accepted), `failed`, or empty
- `waitingForUser`: true when a question waits for the user
- `todos`: array of `{ text, done }`; `doneCount` is how many are done
- `workers`: active Workers as `{ id, title, status, progress }`
- `conclusion`: the acceptance summary

The data is read-only.

Don't copy a status into a constant: the block stays in the conversation and the copy goes stale. For a status alone, `Ticket` is enough. Use `useTicket` only to compute something from the todos.

```genui
const ticket = useTicket("t-1")
const open = ticket.todos.filter((todo) => !todo.done)

<Card title="Release checklist">
  <Ticket href="eevee:t-1" />
  {ticket.todos.length > 0 && (
    <Progress label="Checklist" value={ticket.doneCount} max={ticket.todos.length} />
  )}
  {open.length > 0 && (
    <Details title={`${open.length} still open`}>
      <List>{open.map((todo) => <List.Item key={todo.text}>{todo.text}</List.Item>)}</List>
    </Details>
  )}
  <Link href="eevee:w-42/report">Latest Worker report</Link>
</Card>
```
