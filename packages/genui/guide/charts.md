# GenUI charts and timelines

Use a chart when the shape of the data is the point: a trend, a gap, an outlier. For two or three numbers, write a sentence. For exact lookup, use a table.

## Select a point

Use `scatter` to show how two measurements relate. Every row needs a numeric x. Label the axes and keep units out of the numbers. Missing y values can be `null`. Avoid implying a trend by joining the observations.

Most charts only need to be read. To let the reader pick a row, choose a field whose values are unique. `onSelect` receives one key, never the row, an index or an event. Store that key in `selected`. It is the value of the field named by `selectBy`, or by `x` if omitted. A number like `2` differs from `"2"`. Find the source row by the same field. Here two homes have the same commute, so picking Park yields `"Park"`, not `25`.

```genui
const homes = [
  { name: "Hill", min: 15, rent: 1200 },
  { name: "Park", min: 25, rent: 1070 },
  { name: "Lake", min: 25, rent: 900 },
]
const [name, pick] = useState("Park")
<Chart type="scatter" title="Apartments" data={homes} x="min" xLabel="Commute (min)" y="rent" yLabel="Rent" unit="€" selectBy="name" selected={name} onSelect={pick} />
const home = homes.find(h => h.name === name)
<Text>{name} takes {home.min} minutes and costs €{home.rent} per month.</Text>
```

## Sparkline

Use a small trend inside a table row or beside a reading. Include the actual number. Use the same min and max when comparing heights across rows, and leave gaps as null. Use a line chart when the reader needs dates, axes or individual points.

```genui
const JOBS = [
  { job: "Build", minutes: [5, 6, 8, 7, 5] },
  { job: "Tests", minutes: [7, 9, null, 11, 14] },
]
<Table columns={["Job", "History", { key: "Last", unit: "min" }]}
  rows={JOBS.map(({job, minutes}) => ({
    Job: job,
    History: <Sparkline label={job} values={minutes} min={0} max={15} unit="min" />,
    Last: minutes[4],
  }))} />
```

## Chart

- `data` is an array of flat records. `x` and `y` are keys in those records, not values.
- The reader can switch to a table and pick a row there. Use readable field names or supply `xLabel` and `yLabel` in the language of the answer. Don't repeat the data in another table.
- Use numbers for `y` values. Write `1200` and put the currency symbol in `unit`. Eevee shows it next to the title, so leave it out of the title. Use `null` for a missing point.
- All series share one axis and one unit. Use two charts for dollars and milliseconds.
- For elapsed time set `format="duration"`. Pass seconds (1675) or the original `"27:55"` without converting it. Times can be `m:ss` or `h:mm:ss` with up to three fractional digits. A value like `"09:30"` needs the format to distinguish it from a time of day. By default hours appear only after 60 minutes.
- To keep durations in total minutes, use `unit="m:ss"`. For example, 3661 seconds then reads as 61:01. Use `unit="hh:mm:ss"` to always show hours with two or more digits. Use `formatDuration(3661, "m:ss")` for the same reading in a Stat or Text.
- `line` is for ordered points such as days. `bar` compares categories. `pie` splits one whole into at most 5 parts. Missing or negative parts and a zero total have no meaningful shares, so Eevee shows bars instead.
- For irregular samples in a line chart, use increasing or decreasing numbers, `YYYY-MM-DD` dates, `HH:mm` times or ISO timestamps like `2028-05-07T09:00Z`. Use one format and time zone. Eevee spaces the points by distance and keeps full keys for selection. Short dates, mixed formats and repeated keys are evenly spaced categories. Bar lengths always start at zero.
- Sort bars by value unless the categories have their own order.
- Eevee supplies point values, colors, axes, legend, and bar direction. Omit `tooltip`. For extra details, look up the selected record and put a `Text` beside the chart.

For unique dates, use the date directly.

```genui
const RUNS = [
  { date: "2026-11-02", seconds: 1880, note: "First run after the break" },
  { date: "2026-11-23", seconds: 1775, note: "Even pace throughout" },
  { date: "2026-12-21", seconds: 1675, note: "Best time so far" },
]
const [date, setDate] = useState("2026-12-21")
<Chart type="line" title="5 km time" data={RUNS} x="date" y="seconds" format="duration" selected={date} onSelect={setDate} />

const run = RUNS.find((item) => item.date === date)
const gain = RUNS[0].seconds - run.seconds
<Text>{run.date}: {run.note}{gain !== 0 && `, ${Math.abs(gain)} s ${gain > 0 ? "faster" : "slower"} than the first run`}.</Text>
```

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

## Component reference

{{reference}}
