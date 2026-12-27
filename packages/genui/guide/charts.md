# GenUI charts and timelines

Use a chart when the shape of the data is the point: a trend, a gap, an outlier. For two or three numbers, write a sentence. For exact lookup, use a table.

{{reference}}

## Chart

- `data` is an array of flat records. `x` and `y` are keys in those records, not values.
- Every `y` value is a number. Write `1200`, not `"1,200"` or `"$1200"`; put the symbol in `unit`. Eevee shows it next to the title, so leave it out of the title. Use `null` for a missing point, never `0`.
- All series share one axis and one unit. Use two charts for dollars and milliseconds.
- `line` is for ordered points such as days. `bar` compares categories. `pie` splits one whole into at most 5 parts.
- Sort bars by value unless the categories have their own order.
- Eevee picks colors, axes, legend, and bar direction. Don't describe them in props.

```genui
const DAYS = [
  { day: "Mon", input: 420, output: 96 },
  { day: "Tue", input: 510, output: 120 },
  { day: "Wed", input: 460, output: null },
]

<Chart
  type="line"
  title="Tokens per day"
  data={DAYS}
  x="day"
  y={[{ key: "input", label: "Input" }, { key: "output", label: "Output" }]}
  unit="k"
/>
```

One series takes the key alone:

```genui
<Chart
  type="bar"
  title="Median response time"
  data={[{ route: "/history", ms: 340 }, { route: "/board", ms: 85 }]}
  x="route"
  y="ms"
  unit="ms"
/>
```

Most charts only need to be read. When each point has more to say, let the user pick one: `selected` and `onSelect` use the row's own `x` value, with its type, so `2` and `"2"` differ. Every `x` must then be unique. Look the row up by that value and show what it means next to the chart:

```genui
const RUNS = [
  { date: "11-02", seconds: 1880, note: "First run after the break" },
  { date: "11-23", seconds: 1775, note: "Even pace throughout" },
  { date: "12-21", seconds: 1675, note: "Best time so far" },
]
const [date, setDate] = useState("12-21")
<Chart type="line" title="5 km time" data={RUNS} x="date" y="seconds" unit="s" selected={date} onSelect={setDate} />

const run = RUNS.find((item) => item.date === date)
const gain = RUNS[0].seconds - run.seconds
<Text>{run.date}: {run.note}{gain !== 0 && `, ${Math.abs(gain)} s ${gain > 0 ? "faster" : "slower"} than the first run`}.</Text>
```

## Timeline

Use it when durations or overlaps matter. A plain sequence of events is a Markdown list; dependencies between steps are Mermaid.

- Every `start` and `end` uses the same form: dates (`"2026-03-02"`), local times (`"2026-03-02T14:30"`), or numbers with a `unit`.
- Use numbers when you know only the order and length. Don't invent dates.
- Omit `end` for a milestone.
- Give `tone="accent"` to the item under discussion and leave the rest neutral.

```genui
<Timeline
  unit="week"
  items={[
    { label: "Build the parser", start: 0, end: 2 },
    { label: "Build the renderer", start: 1, end: 3 },
    { label: "Release", start: 4, tone: "accent" },
  ]}
/>
```
