# GenUI images and figures

One image that already exists needs no block: `![what it shows](eevee:work/shots/home.png)` in Markdown. Use `Image` when it sits next to data or another image, or follows a choice. Use `Figure` when what is shown needs a remark: what changed, or what to look at.

{{reference}}

## Rules

- Show only files you have seen: made or listed in this conversation, or named in a report. Never guess a path, or describe an image you haven't looked at.
- `alt` says what is in the image. `caption` says why it matters. If they would say the same, leave out the Figure.
- Links lead to image files in a workspace. Use `eevee:work/...` for project files, `eevee:ws-2/...` with the actual numeric workspace key for an external workspace, or `eevee:p-7k3m9x2d6r/ws-2/...` when project scope is needed. Encode special characters, such as `%20` for a space.
- `src` has no `?diff` or `#L...` view and cannot use `eevee:a-7`, an imported original. Link to a view with `Link` instead.
- A block can choose between links that are written out in it, but can't build one: `eevee:work/shots/${name}.png` is refused.
- Eevee sets the size, and opens the file on a click.

## Compare two images

Side by side, each with its own remark. The fix keeps the button in view.

```genui
<Grid cols={2}>
  <Figure caption="Before: half of the button can't be reached.">
    <Image src="eevee:work/shots/before.png" alt="Checkout page with the navigation bar over the Pay button" />
  </Figure>
  <Figure caption="After: the button stays above the bar.">
    <Image src="eevee:p-7k3m9x2d6r/work/shots/after.png" alt="Checkout page with the Pay button above the navigation bar" />
  </Figure>
</Grid>
```

## Follow a choice

Keep the link with the data it belongs to. The candidate loads faster and looks the same.

```genui
const BUILDS = [
  { id: "current", build: "Current", ms: 840, shot: "eevee:work/shots/current.png" },
  { id: "candidate", build: "Candidate", ms: 610, shot: "eevee:ws-2/shots/candidate.png" },
]
const [id, setId] = useState("candidate")

<Table
  columns={["build", { key: "ms", label: "First paint", unit: "ms" }]}
  rows={BUILDS}
  selected={id}
  onSelect={setId}
/>

const build = BUILDS.find((item) => item.id === id)
<Image src={build.shot} alt={`Home page of the ${build.build} build`} />
```

A Figure also goes around a `Chart` or `Mock` when the reader could miss the point:

```genui
<Figure caption="From the third retry on, waiting takes longer than the request.">
  <Chart
    type="bar"
    title="Wait before each retry"
    data={[{ retry: 1, seconds: 1 }, { retry: 2, seconds: 2 }, { retry: 3, seconds: 4 }]}
    x="retry"
    y="seconds"
    unit="s"
  />
</Figure>
```
