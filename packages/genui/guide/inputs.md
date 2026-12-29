# GenUI inputs

Add a control only if moving it changes something visible in the block or the text it drafts. Start from the value you recommend, so the block is useful before anyone touches it.

## Convert a time between cities

Use the offset at the source. Tokyo stays on +09:00. New York changes offset during the year.

```genui
const [day, setDay] = useState("2027-03-01")
const [time, setTime] = useState("10:00")
<DatePicker label="Day in Tokyo" value={day} onChange={setDay} />
<TimePicker label="Time in Tokyo" value={time} onChange={setTime} />
const ny = inTimeZone(day + "T" + time + "+09:00", "America/New_York")
<Text>{time} in Tokyo is {ny.time} on {ny.date} in New York.</Text>
```

## Inspect a short date range

```genui
const start = "2028-12-30"
const [day, pick] = useState(start)
<Calendar title="Trial" start={start} duration={5} selected={day} onSelect={pick} />
<Text>{formatDate(day)}. {daysBetween(day, addDays(start, 5))} days left.</Text>
```

## Walk through a plan

Assume three rounds of practice, on days 1, 2 and 5.

```genui
const [start, setStart] = useState("2028-02-28")
const [i, setI] = useState(0)
<DatePicker label="First session" value={start} onChange={setStart} />
<Steps label="Practice session" index={i} count={3} onChange={setI} />

const day = addDays(start, [0, 1, 4][i])
<Text strong>{formatDate(day)}</Text>
<Text>{["Try a worked example.", "Solve it from memory.", "Try a new problem."][i]}</Text>
```

## Rules

- Pass `value`, `checked` or `index` from state, and a setter as `onChange`. It receives the new value, not an event. Use `checked` for a Checkbox and `index` for Steps. Calendar instead uses `selected` and `onSelect`.
- `label` is required. It also names the value when it comes back to you, so write "Monthly budget", not "Value".
- `Select` values keep their type. If `options` uses numbers, state holds a number.
- Use `Slider` to explore a range and `Number` for an exact figure. Set real limits. Use a positive `step` (default 1). A slider's initial value must be reachable in whole steps from `min`. For a fraction from 0 to 1, try `step={0.01}`.
- Use `Steps` to walk through a process, a proof or a set of practice questions. Its index starts at 0. Show the current step's content once and derive what changes in the illustration from the same index.
- For motion or timing, set `interval={750}` to offer playback. Leave it out when each step needs time to read or a choice to make.
- Use `DatePicker` for a calendar day. The value, min and max are real dates in `YYYY-MM-DD`. Use `addDays` to shift dates, even across months.
- Use `Calendar` for the weeks of a short schedule. Give it the start date and elapsed whole days (1–31). Both endpoints are visible: duration 5 spans six dates. A selected date must be within this span. For longer plans use `Timeline`.
- For a particular time, use `TimePicker` with 24-hour `HH:mm` text such as `"09:30"`. State the time zone in the label if needed. Both limits are on the same day.
- For a whole number of days keep the time unchanged. For hours or minutes crossing midnight, use `addHours(day + "T" + time, 1.5)` or `addMinutes(day + "T" + time, 90)`. The result has the same shape and includes the new day. Applying either function to a time alone wraps at midnight.
- `formatTime("09:30")` shows a clock reading in the reader’s locale. For elapsed time use `formatDuration(3661, "m:ss")` (61:01). `addHours` and `addMinutes` preserve a dated instant’s `Z` or numeric offset. For daylight saving changes, convert the shifted instant to the city’s time: `inTimeZone(addHours("2026-12-31T16:30Z", hours), "America/New_York")`.
- To compare cities, start with a known instant such as `"2027-07-15T08:30Z"` or `"2027-07-15T16:30+08:00"`. Convert it with `const local = inTimeZone(instant, "Europe/London")`. Show both `local.date` and `local.time` when the day may change. `local.offsetMinutes` is positive east of UTC. Use an IANA zone or `"UTC"`, never an abbreviation like `"CST"`. Convert each endpoint separately. Offsets can change within a day. Don't assume a fixed offset for a city with daylight saving time.
- For several choices, give a `Table` an array as `selected`. Use one `Checkbox` per item when the items aren't rows.
- For a short note, use `<Input rows={3} ... />`. For an editable revision, see `Diff` in `eevee:guide/genui`.
- For long answers, let the user write in the composer.
- Use at most one `primary` button. Its label says what happens: "Draft the request", not "Submit" or "Apply".
- Don't save, confirm, or run anything from a button. Only an explicit Button click can call `eevee.draft(text)` to prepare a message for the reader to send.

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

<Row>
  <Input label="Name" value={query} onChange={setQuery} />
  <Select label="Result" value={result} onChange={setResult} options={["All", "Passed", "Failed"]} />
</Row>
{rows.length === 0 ? (
  <Text muted>No checks match.</Text>
) : (
  <Table sortable columns={["name", "result", { key: "seconds", label: "Time", unit: "s" }]} rows={rows} />
)}
```

A list this short needs no filter in practice. Add one when the user can't scan the rows at a glance.

## Component reference

{{reference}}
