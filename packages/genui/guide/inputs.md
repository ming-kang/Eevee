# GenUI inputs

Add a control only if moving it changes something visible in the block or the text it drafts. Start from the value you recommend, so the block is useful before anyone touches it.

{{reference}}

## Rules

- Every control is controlled: pass `value` or `checked` from state, and a setter as `onChange`. It receives the new value, not an event.
- `label` is required. It also names the value when it comes back to you, so write "Monthly budget", not "Value".
- `Select` values keep their type. If `options` uses numbers, state holds a number.
- Use `Slider` to explore a range and `Number` for an exact figure. Set real limits.
- For several choices, give a `Table` an array as `selected`. Use one `Checkbox` per item when the items aren't rows.
- For long answers, let the user write in the composer.
- Use at most one `primary` button. Its label says what happens: "Draft the request", not "Submit" or "Apply".
- Don't save, confirm, or run anything from a button. Offer a draft.

## Filter a list

```genui
const CHECKS = [
  { id: "types", name: "Type check", result: "Passed", seconds: 12 },
  { id: "unit", name: "Unit tests", result: "Failed", seconds: 48 },
  { id: "lint", name: "Lint", result: "Passed", seconds: 6 },
]
const [query, setQuery] = useState("")
const [result, setResult] = useState("All")
const rows = CHECKS.filter(
  (check) =>
    (result === "All" || check.result === result) &&
    check.name.toLowerCase().includes(query.toLowerCase()),
)

<Card title="Checks">
  <Row>
    <Input label="Name" value={query} onChange={setQuery} />
    <Select label="Result" value={result} onChange={setResult} options={["All", "Passed", "Failed"]} />
  </Row>
  {rows.length === 0 ? (
    <Text muted>No checks match.</Text>
  ) : (
    <Table sortable columns={["name", "result", { key: "seconds", label: "Time", unit: "s" }]} rows={rows} />
  )}
</Card>
```

A list this short needs no filter in practice. Add one when the user can't scan the rows at a glance.
