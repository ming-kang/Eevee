export interface Case {
  source: string;
  clicks?: number;
  persist?: boolean;
}

const fill = (body: string, count = 9_999) => `Array.from({ length: ${count} }, (_, i) => ${body})`;
const pad = (unit: string, chars: number) => unit.repeat(Math.floor(chars / unit.length));
const LONG = 'const h = "a".repeat(100000)\n';
const endless =
  "function f(n) { let s = 0; for (const x of Array(9999)) for (const y of Array(9999)) s += 1; return s }";
const hidden = (body: string) => `${fill(body, 3000)}.length`;

export const CASES: Record<string, Case> = {
  nanBudget: { source: `const z = "".repeat(Infinity)\n${endless}\n<Text>{f(0)}</Text>` },
  negativePad: { source: `const z = "a".padStart(-1e12)\n${endless}\n<Text>{f(0)}</Text>` },
  nanBudgetInEvent: {
    source: `${endless}\n<Button onClick={() => { "".repeat(Infinity); f(0) }}>x</Button>`,
    clicks: 1,
  },
  sharedNulls: {
    source: "const a = Array(9999).fill(null)\nconst b = Array(9999).fill(a)\n<Text>{b}</Text>",
  },
  sharedNullsDeep: {
    source:
      "const a = Array(9999).fill(null)\nconst b = Array(9999).fill(a)\nconst c = Array(9999).fill(b)\n<Text>{c}</Text>",
  },
  sharedFunctions: {
    source:
      "const a = Array(9999).fill(() => 1)\nconst b = Array(9999).fill(a)\n<Stat label='x' value={b}/>",
  },
  sharedBadProps: {
    source: `const p = Object.fromEntries(${fill("['tona' + i, i]", 5000)})\nconst e = <Text {...p}/>\n<Row>{Array(9999).fill(e)}</Row>`,
  },
  sharedNullProps: {
    source: `const p = Object.fromEntries(${fill("['tona' + i, null]", 5000)})\nconst e = <Text {...p}/>\n<Row>{Array(9999).fill(e)}</Row>`,
  },
  badProps: {
    source: `const p = Object.fromEntries(${fill("['tona' + i, i]", 900)})\n<Row>{${fill("<Slider {...p}/>", 90)}}</Row>`,
  },
  unknownTags: { source: `<Row>{${fill("<Collumns/>", 2900)}}</Row>` },
  sharedElements: {
    source: "const e = <Badge>a</Badge>\n<Row>{Array(9999).fill(e)}{Array(9999).fill(e)}</Row>",
  },
  sharedElementsBare: {
    source:
      "const d = Array.from({ length: 14 }).reduce((t) => <Row>{t}{t}</Row>, <Row/>)\n<Row>{d}</Row>",
  },
  nestedInProps: {
    source: `const d = Array.from({ length: 1500 }).reduce((t) => <Stat label="x" value={t}/>, 1)\n<Row>{d}</Row>`,
  },
  stateBomb: {
    source:
      "const [s, set] = useState([1])\n<Button onClick={() => { for (const i of Array(40)) set((p) => [p, p]) }}>x</Button>",
    clicks: 1,
    persist: true,
  },
  stateBombSlow: {
    source: "const [s, set] = useState([1])\n<Button onClick={() => set([s, s])}>x</Button>",
    clicks: 40,
    persist: true,
  },
  stateText: {
    source: `const [s, set] = useState([])\n<Button onClick={() => { const h = "a".repeat(100000); set(Array(9999).fill(h)) }}>x</Button>`,
    clicks: 1,
    persist: true,
  },
  equalText: {
    source: `${LONG}const k = "a".repeat(100000)\nconst z = Array(9000).fill(h)\n<Text>{${hidden("h === k")}}{z.indexOf(k + '') + ''}</Text>`,
  },
  indexOfText: {
    source: `const h = "a".repeat(99999) + "b"\nconst k = "a".repeat(99999) + "c"\nconst z = Array(9000).fill(h)\n<Text>{${fill("z.indexOf(k)", 60)}.length}</Text>`,
  },
  includesText: {
    source: `const h = "a".repeat(99999) + "b"\nconst k = "a".repeat(99999) + "c"\nconst z = Array(9000).fill(h)\n<Text>{${fill("z.includes(k)", 60)}.length}</Text>`,
  },
  sortEqualText: {
    source: `const h = "a".repeat(100000)\nconst k = "a".repeat(100000)\nconst z = [...Array(4999).fill(h), ...Array(4999).fill(k)]\n<Text>{z.toSorted().length}</Text>`,
  },
  trimBlank: { source: `const h = " ".repeat(100000)\n<Text>{${fill("h.trim()")}.length}</Text>` },
  digitKey: {
    source: `const h = "1".repeat(100000)\nconst e = []\n<Text>{${fill("e[h]")}.length}</Text>`,
  },
  longLocale: {
    source: `${LONG}<Row>{${fill("<Text>{i.toLocaleString(h)}{i.toLocaleString(h)}{i.toLocaleString(h)}</Text>", 2900)}}</Row>`,
  },
  longOption: {
    source: `${LONG}<Row>{${fill("<Text>{i.toLocaleString('en', { currency: h })}{i.toLocaleString('en', { unit: h })}</Text>", 2900)}}</Row>`,
  },
  manyFormats: {
    source: `<Text>{${fill("i.toLocaleString('en', { minimumFractionDigits: i % 97, maximumFractionDigits: 97 })", 9000)}.length}</Text>`,
  },
  manyLocales: {
    source: `const L = ["ar","fa","hi","th","zh","ja","ko","de"]\n<Text>{${fill("'a'.localeCompare('b', L[i % 8] + '-u-co-x' + i)", 9000)}.length}</Text>`,
  },
  tinyNumberText: {
    source: `<Text>{${fill("(5e-324).toString(2)")}.length}{${fill("(5e-324).toString(3)", 5000)}.length}</Text>`,
  },
  tinyNumberFormat: {
    source: `<Text>{${fill("(1.7e308).toLocaleString('en', { maximumFractionDigits: 100 })", 5000)}.length}</Text>`,
  },
  toSpliced: {
    source: `const a = Array(9999).fill(1)\n<Text>{${fill("a.toSpliced(0)")}.length}</Text>`,
  },
  holeyPattern: {
    source: `function f([${pad(",", 31_000)}]) { return 1 }\n<Text>{${fill("f([])")}.length}</Text>`,
  },
  deadStatements: {
    source: `function f() { return 1${pad(";", 31_000)} }\n<Text>{${fill("f()")}.length}</Text>`,
  },
  deadFunctions: {
    source: `function f() { return 1; ${Array.from({ length: 1700 }, (_, i) => `function a${i}(){}`).join("")} }\n<Text>{${fill("f()")}.length}</Text>`,
  },
  failures: { source: `<Row>{${fill(`<Row>${pad("{null.x}", 160)}</Row>`, 2900)}}</Row>` },
  failuresChain: {
    source: `<Text>{${fill("null?.x")}.length}{${fill("[null?.x,null?.x,null?.x]")}.length}</Text>`,
  },
  longKeyError: {
    source: `const h = "a".repeat(99000)\n<Row>{${fill("<Row>{null[h + i]}{null[h]}{null[h]}{null[h]}</Row>", 2900)}}</Row>`,
  },
  longKeyMessage: {
    source: `${LONG}<Row>{${fill("<Row>{null[i + h.slice(9)]}</Row>", 25)}}</Row>`,
  },
  snippets: {
    source: `<Row>{${fill(`<Row>${`{(null && [${pad("0,\n", 9_000)}0]).x()}`.repeat(3)}</Row>`, 2900)}}</Row>`,
  },
  deepScope: {
    source: `const G = 1\nfunction f() { ${"{".repeat(100)} for (const x of Array(9999)) { G; G; G; G; G; G; G; G } ${"}".repeat(100)} }\n<Text>{f()}</Text>`,
  },
  longKeys: {
    source: `const h = "a".repeat(9000)\nconst d = Array.from({ length: 50 }).reduce((t, _, i) => <Row key={h + i}>{t}</Row>, <Row/>)\n<Row>{d}</Row>`,
  },
  sharedRows: {
    source: `const r = Array(9999).fill({ a: 1, b: { c: 1 } })\n<Row>{${fill('<Table columns={["a", "b"]} rows={r}/>', 2900)}}</Row>`,
  },
  sharedColumns: {
    source: `const c = Array(9999).fill("a")\n<Row>{${fill("<Table columns={c} rows={[{ a: 1 }]}/>", 2900)}}</Row>`,
  },
  nestedColumns: {
    source: `const a = Array(9999).fill("x")\nconst b = Array(9999).fill(a)\n<Chart type="bar" title="t" x="x" y={Array(9999).fill(b)} data={[{ x: 1 }]}/>`,
  },
  badOptions: {
    source: `const o = Array(9999).fill({ value: { a: 1 }, label: 1 })\n<Row>{${fill('<Select label="a" value="x" onChange={() => 1} options={o}/>', 2900)}}</Row>`,
  },
  sameKeys: { source: `<Row>{${fill('<Text key="k">x</Text>', 2900)}}</Row>` },
  closures: { source: `<Text>{${fill("[() => 1, () => 2, () => 3]")}.length}</Text>` },
  records: { source: `<Text>{${fill("({ a: i, b: i, c: i })")}.length}</Text>` },
  dates: {
    source: `<Text>{${fill("formatDate(addDays('2027-01-06', i))")}.length}{${fill("daysBetween('2027-01-06', '2028-01-06')")}.length}</Text>`,
  },
  badDates: {
    source: `${LONG}<Row>{${fill("<Text>{addDays(h, 1)}{addDays('2027-01-06', 1e308)}{formatDate({})}</Text>", 2900)}}</Row>`,
  },
  heavyEvent: {
    source: `const [s, set] = useState([])\n<Button onClick={() => { const a = Array(9999).fill("abc"); set(a); for (const i of a) set((p) => p.toSorted()) }}>x</Button>`,
    clicks: 1,
    persist: true,
  },
  largeStates: {
    source: `${Array.from({ length: 20 }, (_, i) => `const [s${i}, set${i}] = useState(() => Array(9000).fill(1))`).join("\n")}\n<Text>{s1.length}</Text>`,
  },
  wideStrings: { source: `<Text>{${fill('"x".repeat(100000 - i)', 60)}.length}</Text>` },
  parseDeclarations: {
    source: `function f() { let ${Array.from({ length: 4600 }, (_, i) => `v${i}`).join()} }\n<Text/>`,
  },
  parseContainers: { source: pad("{1}", 32_000) },
  parseConsts: {
    source: `${Array.from({ length: 2200 }, (_, i) => `const v${i}=1`).join("\n")}\n<Text/>`,
  },
  parseRegex: { source: `const a = /${"(".repeat(8000)}${")".repeat(8000)}/\n<Text/>` },
  parseTemplates: { source: `const a = ${"`${".repeat(5000)}1${"}`".repeat(5000)}\n<Text/>` },
  parseComments: { source: `${pad("/* a */ ", 32_000)}<Text/>` },
  parseOpenComment: { source: pad("/*", 32_000) },
  parseArrows: { source: `const a = ${"(a=(".repeat(7000)}` },
  parseTags: { source: `<Row>${pad("<Row/>", 32_000)}</Row>` },
  parseEntities: { source: `<Text>${pad("&", 32_000)}</Text>` },
};
