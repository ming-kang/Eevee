import type { Catalog } from "../src/catalog.ts";

export const SAMPLES: Record<string, string> = {
  plan: `const PLANS = [{ id: "a", label: "A", cost: 24 }, { id: "b", label: "B", cost: 68 }]
const [plan, setPlan] = useState("a")
const active = PLANS.find((p) => p.id === plan)
function Line({ item }) { return <Text>{item.label}</Text> }

<Card title="方案">
  <Select label="方案" value={plan} onChange={setPlan} options={PLANS.map((p) => ({ value: p.id, label: p.label }))} />
  {PLANS.map((p) => <Line key={p.id} item={p} />)}
  <Button onClick={() => eevee.draft(\`采用 \${active.label}\`)}>填入输入框</Button>
</Card>
`,
  text: `// Don't stop at quotes: "
const n = 3 /* it's */
const note = n > 2 ? 'it\\'s' : "no"
<Card>
  <Text>Don't panic &amp; carry on -> {n} items, {note}</Text>
  {n > 1 && <Text>It's https://example.com {"{ok}"} \`tick</Text>}
  <List>
    <List.Item>one</List.Item>
    <List.Item>two {/* comment */} more</List.Item>
  </List>
</Card>
<Alert tone="warning">second root</Alert>
`,
  logic: `const rows = [["x", 3], ["y", 1], ["z", 2]]
const [min, setMin] = useState(1)
const byKey = rows.reduce((all, [k, v]) => ({ ...all, [k]: v }), {})
function summary(list) {
  let total = 0
  const seen = []
  for (const [name, value] of list) {
    if (value < min) continue
    total += value
    seen.push(name)
  }
  if (total === 0) { return "none" } else { return \`\${seen.join("/")}: \${total}\` }
}

<Column>
  <Slider label="min" value={min} min={0} max={5} onChange={(v) => setMin(v)} />
  <Text>{summary(rows)} {byKey?.x ?? "?"} {byKey.q?.r.s}</Text>
  <Table columns={["k", "v"]} rows={rows.toSorted((a, b) => b[1] - a[1])} />
</Column>
`,
};

const any = { type: "any" } as const;
const text = { type: "string" } as const;
const fn = { type: "function" } as const;
export const CATALOG: Catalog = {
  Card: { props: { title: text }, children: "any" },
  Column: { props: {}, children: "any" },
  Row: { props: {}, children: "any" },
  Text: {
    props: {
      tone: { type: "enum", values: ["neutral", "accent", "success", "warning", "danger"] },
    },
    children: "any",
  },
  Badge: {
    props: {
      tone: { type: "enum", values: ["neutral", "accent", "success", "warning", "danger"] },
    },
    children: "text",
  },
  Alert: {
    props: { tone: { type: "enum", values: ["neutral", "warning"] }, title: text },
    children: "any",
  },
  List: { props: {}, children: ["List.Item"] },
  "List.Item": { props: {}, children: "any" },
  Table: {
    props: { columns: { type: "array", required: true }, rows: { type: "array", required: true } },
    children: "none",
  },
  Stat: {
    props: { label: { ...text, required: true }, value: { ...any, required: true } },
    children: "none",
  },
  Button: { props: { onClick: fn }, children: "any" },
  Select: {
    props: { label: text, value: any, onChange: fn, options: { type: "array", required: true } },
    children: "none",
  },
  Slider: {
    props: {
      label: text,
      value: { type: "number" },
      min: { type: "number" },
      max: { type: "number" },
      onChange: fn,
    },
    children: "none",
  },
};
