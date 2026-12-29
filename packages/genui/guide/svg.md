# Drawing in a reply

Use `Svg` for geometry, mechanisms, a floor plan, or a visual explanation that changes as the reader tries it. Prefer `Chart` for data, `Mock` for screen layouts and Mermaid for graphs.

## Pick a part of a drawing

`Svg.Region` groups the marks a reader can pick. Put dimensions on the shape inside it, not on the region. Close over the part’s key in `onSelect`.

```genui
const [side, setSide] = useState("East")
<Svg label="Choose a wing" viewBox="0 0 320 84">
  {["West", "East"].map((name, i) => (
    <Svg.Region key={name} label={name} selected={side === name} onSelect={() => setSide(name)}>
      <Svg.Rect x={8 + i * 158} y={8} width={146} height={68} rx={6} fill="accent" fillOpacity={side === name ? 0.15 : 0.04} />
      <Svg.Text x={81 + i * 158} y={46} textAnchor="middle">{name}</Svg.Text>
    </Svg.Region>
  ))}
</Svg>
<Text>{side === "East" ? "Morning sun" : "Afternoon sun"}</Text>
```

## Drag a control point

A handle emits one `{ x, y }` point, not two arguments or an event. Bind the handle, every moving mark and the readout to that same state. Here both tangent guides follow the control point.

```genui
const [p, setP] = useState({ x: 120, y: 24 })
<Svg label="Tangent guides meet at the control point" viewBox="0 0 320 160">
  <Svg.Polyline points={`20,140 ${p.x},${p.y} 300,140`} stroke="muted" dashed />
  <Svg.Path d={`M20 140 Q${p.x} ${p.y} 300 140`} stroke="accent" strokeWidth={3} />
  <Svg.Circle cx={20} cy={140} r={4} fill="ink" />
  <Svg.Circle cx={300} cy={140} r={4} fill="ink" />
  <Svg.Handle label="Control point" x={p.x} y={p.y} onChange={({ x, y }) =>
    setP({ x: Math.max(12, Math.min(308, x)), y: Math.max(12, Math.min(148, y)) })} />
</Svg>
<Text>The point halfway along the parameter is at ({80 + p.x / 2}, {70 + p.y / 2}).</Text>
```

## Coordinates and colors

- Write `Svg.*` inside `Svg`. Put marks in drawing order, back to front. Only the listed shapes and props work. No raw SVG, HTML, URLs, or styles.
- `label` explains the drawing for screen readers and text exports. Describe the relationship, including values that matter. Use `Svg.Text` for a few short labels. Leave space for them at the edges.
- Coordinates increase right and down. The viewBox scales to fit the conversation. Start near 320 units wide, with some padding. Keep text at least 12 units tall at that width.
- `fill` and `stroke` use theme colors: {{paints}}. For contrast, black follows ink and white follows the canvas in dark mode. Lines, polylines and paths default to an ink stroke. Other shapes default to an accent fill, or an empty interior when given a stroke. Set `opacity` or `fillOpacity` between 0 and 1 for shading.
- A `Group` or `Region` takes marks and groups. Put `Region` and `Handle` directly under `Svg`. Give each a meaningful label. Leave at least 24 units between handles and other targets. They can change local state only.
- When an exact RGB color matters, use `#RGB` or `#RRGGBB`. These colors stay fixed in dark mode. Prefer theme colors for text and ordinary lines. Center a label over a shape with `textAnchor="middle"`.
- When the user is changing a physical quantity, give the handle a `valueText` such as `valueText={radius + " cm"}` so a quote or screen reader can convey that quantity.

## Component reference

{{reference}}
