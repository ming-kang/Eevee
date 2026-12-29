import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG,
  check,
  controlValues,
  genuiMarkdown,
  replyProblems,
  viewMarkdown,
} from "../src/index.ts";
import { elements, interact } from "./interaction.ts";

const START = `const [p, setP] = useState({ x: 80, y: 20 })
<Svg label="Bend the curve" viewBox="0 0 240 120">
  <Svg.Path d={\`M20 100Q\${p.x},\${p.y} 220 100\`} stroke="accent" />
  <Svg.Handle label="Control point" x={p.x} y={p.y} onChange={setP} />`;
const CURVE = `${START}
  <Svg.Text x={p.x} y={p.y - 10} textAnchor="middle">P</Svg.Text>
</Svg>
<Text>Height {100 - p.y}</Text>`;
const wrap = (marks: string) => `<Svg label="Position">${marks}</Svg>`;

test("a handle already moves during streaming and updates geometry and prose together", () => {
  const { draw, fire } = interact(CURVE);
  const first = draw(START, true);
  assert.deepEqual(first.diagnostics, []);
  assert.equal(first.shown, "whole");
  fire(first.tree, "Svg.Handle", "onChange", { x: 64, y: 37 });
  const next = draw();
  assert.equal(next.shown, "whole");
  assert.deepEqual(next.diagnostics, []);
  assert.equal(elements(next.tree, "Svg.Path")[0]?.props.d, "M20 100Q64,37 220 100");
  assert.equal(
    elements(next.tree, "Svg.Handle")[0]?.key,
    elements(first.tree, "Svg.Handle")[0]?.key,
  );
  assert.equal(elements(next.tree, "Svg.Text")[0]?.props.x, 64);
  assert.deepEqual(controlValues(next.tree), ["Control point: 64, 37"]);
  assert.match(viewMarkdown(next.tree), /Height 63/);
  assert.equal(genuiMarkdown(CURVE), "Bend the curve\n\nP\n\nControl point: 80, 20\n\nHeight 80");
});

test("groups, repeated shapes and selectable regions share program state", () => {
  const source = `const [picked, setPicked] = useState(false)
  <Svg label="A plan">
    <Svg.Group x={4} y={3} rotate={15}>
      {[1, 2].map(n => <Svg.Circle key={n} cx={n * 20} cy={30} r={8} />)}
      <Svg.Line x1={0} y1={0} x2={48} y2={65} dashed arrow />
      <Svg.Ellipse cx={0} cy={0} rx={8} ry={2} />
      <Svg.Polygon points="0 0 4 0 4 4" />
      <Svg.Polyline points="0,0 3,3" />
    </Svg.Group>
    <Svg.Region label="South wing" selected={picked} onSelect={() => setPicked(!picked)}>
      <Svg.Rect x={0} y={60} width={100} height={40} rx={4} fill={picked ? "green" : "muted"} />
    </Svg.Region>
  </Svg>
  {picked && <Text>6 seats</Text>}`;
  const { draw, fire } = interact(source);
  const { tree, diagnostics } = draw();
  assert.deepEqual(diagnostics, []);
  assert.equal(elements(tree, "Svg.Circle").length, 2);
  assert.deepEqual(controlValues(tree), []);
  fire(tree, "Svg.Region", "onSelect");
  const next = draw();
  assert.deepEqual(next.diagnostics, []);
  assert.equal(elements(next.tree, "Svg.Rect")[0]?.props.fill, "green");
  assert.deepEqual(controlValues(next.tree), ["A plan: South wing"]);
  assert.match(viewMarkdown(next.tree), /☑ South wing[\s\S]*6 seats/);
});

test("a drawing accepts only its shapes, and a shape needs a drawing", () => {
  for (const [bad, why] of [
    ["<Svg.Circle cx={4} cy={4} r={2} />", /inside <Svg>/],
    [wrap("<Text>text</Text>"), /Use <Svg.Text>/],
    [wrap("<Svg.Group><Button onClick={() => {}}>Hi</Button></Svg.Group>"), /only takes/],
    [
      wrap('<Svg.Group><Svg.Handle label="point" x={1} y={2} onChange={() => {}} /></Svg.Group>'),
      /only takes|inside <Svg>/,
    ],
    ['<Svg label=" "><Svg.Path d="M 0 1 L 2 3" /></Svg>', /blank/],
    ['<Svg label="Empty" />', /needs something/],
    ['<Svg label="long" viewBox="0 0 -1 200"><Svg.Circle cx={1} cy={2} r={2} /></Svg>', /viewBox/],
    [wrap("<Svg.Rect width={-2} height={3} />"), /width/],
    [wrap('<Svg.Handle label="A" x={1} y={1} step={0} onChange={() => {}} />'), /step/],
    [wrap('<Svg.Polygon points="1 2 3 4 5" />'), /points/],
    [wrap('<Svg.Polyline points="0 0 0 NaN" />'), /points/],
    [wrap('<Svg.Polyline points={"0 0\\u00a05 5"} />'), /points/],
    [wrap('<Svg.Path d="M10 30 L 40" />'), /d on/],
    [wrap('<Svg.Path d="M0 0 ſ1 2 3 4" />'), /d on/],
    [wrap('<Svg.Path d={"M0 0\\u00a0L5 5"} />'), /d on/],
    [wrap('<Svg.Path d="M10 30 A1 2 3 4 5 6 7" />'), /d on/],
    [wrap('<Svg.Path d={"M0 0" + "L1 1".repeat(3000)} />'), /d on/],
  ] as const) {
    const source = `<Text>Kept</Text>\n${bad}`;
    const view = interact(source).draw();
    assert.equal(view.shown, "partly", source);
    assert.match(view.diagnostics.map((d) => d.message).join(), why, source);
    assert.match(viewMarkdown(view.tree), /Kept/);
    assert.ok(replyProblems(`\`\`\`genui\n${source}\n\`\`\``).length);
  }
});

test("a broken axis or viewBox must not broaden the drag area", () => {
  for (const source of [
    CURVE.replace("x={p.x} y={p.y} onChange", "axis={oops} x={p.x} y={p.y} onChange"),
    CURVE.replace('viewBox="0 0 240 120"', "viewBox={oops}"),
  ]) {
    const { tree, diagnostics } = interact(source).draw();
    assert.ok(diagnostics.length);
    assert.equal(elements(tree, "Svg.Handle").length, 0, source);
  }
  const wrong = interact(CURVE.replace("onChange=", 'axis="free" onChange=')).draw();
  assert.equal(wrong.diagnostics[0]?.phase, "catalog");
});

test("checking the unseen branch of a live drawing validates marks in context", () => {
  const code = `const task = useTicket("t-1")
    <Svg label="Progress">
      {task.status === "closed" ? <Svg.Circle cx={10} cy={10} r={6} /> : <Svg.Rect width={12} height={8} />}
    </Svg>`;
  assert.deepEqual(check(code, { catalog: CATALOG }).diagnostics, []);
  const bad = check(code.replace("width={12}", "width={-1}"), { catalog: CATALOG });
  assert.ok(bad.diagnostics.some(({ message }) => message.includes("width")));
});

test("valid SVG path commands include arcs, multiple subpaths and compact coordinates", () => {
  for (const d of [
    "M 2,3 4,4z M2-6.5h.5v1e-2",
    "m10 10 a 30 30 45 1 0 90 20 Z",
    "M0 0 C0 1 2 3 4 5 S6 7 8 9 Q2 3 4 5 T1 1",
  ])
    assert.deepEqual(check(wrap(`<Svg.Path d="${d}" />`), { catalog: CATALOG }).diagnostics, []);
});

test("common drawing colors go through the theme palette without dropping the outline", () => {
  for (const color of ["black", "white", "gray", "lightblue", "transparent"]) {
    const { tree, diagnostics } = interact(
      wrap(`<Svg.Rect width={20} height={10} fill="${color}" stroke="black"/>`),
    ).draw();
    assert.deepEqual(diagnostics, []);
    const props = elements(tree, "Svg.Rect")[0]?.props;
    assert.equal(props?.fill, color);
    assert.equal(props?.stroke, "black");
  }
});

test("hex colors are restricted to solid RGB, and a room label can be centered over a painted shape", () => {
  const room = `<Svg.Region label="Office" onSelect={()=>{}}>
    <Svg.Rect x={4} y={4} width={80} height={40} stroke="#123" fill="#4CAF50" />
    <Svg.Text x={44} y={24} align="center">Office</Svg.Text>
  </Svg.Region>`;
  const { tree, diagnostics } = interact(wrap(room)).draw();
  assert.deepEqual(diagnostics, []);
  const rect = elements(tree, "Svg.Rect")[0]?.props;
  assert.equal(rect?.fill, "#4CAF50");
  assert.equal(rect?.stroke, "#123");
  assert.equal(elements(tree, "Svg.Text")[0]?.props.align, "center");
  for (const color of [
    "#fff url(x)",
    "#12",
    "#12345",
    "#44zz88",
    "#00000000",
    "url(#abcdef)",
    " #123",
    "#123\\n",
  ]) {
    const result = interact(wrap(room.replace("#4CAF50", color))).draw();
    assert.equal(elements(result.tree, "Svg.Rect")[0]?.props.fill, undefined, color);
    assert.ok(result.diagnostics.length, color);
  }
});

test("paint and geometry never allow resource references, DOM props or host actions", () => {
  const bad =
    wrap(`<Svg.Circle cx={20} cy={20} r={10} fill="url(https://example.org)" stroke="var(--a)"
    style={{opacity:0}} onClick={() => eevee.open("eevee:t-1")} href="https://example.org" />`);
  const { tree, diagnostics } = interact(bad).draw();
  assert.ok(diagnostics.length);
  assert.deepEqual(Object.keys(elements(tree, "Svg.Circle")[0]?.props ?? {}), ["cx", "cy", "r"]);
  const change = '() => { setN(2); eevee.copy("no") }';
  const { draw, fire, calls, errors, state } = interact(`const [n, setN] = useState(1)
    <Svg label="No host">
      <Svg.Handle label="A" x={n} y={2} onChange={${change}} />
      <Svg.Region label="B" onSelect={${change}}><Svg.Path d="M 1 2 l 1 2" /></Svg.Region>
    </Svg>`);
  fire(draw().tree, "Svg.Handle", "onChange", { x: 2, y: 3 });
  fire(draw().tree, "Svg.Region", "onSelect");
  assert.deepEqual(calls, []);
  assert.equal(state.get("n"), 1);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((message) => message.includes("Button's onClick")));
});
