import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { compile, createCompiler, LIMITS } from "../src/index.ts";
import { elements, interact } from "./interaction.ts";
import { SAMPLES } from "./samples.ts";

function replay(source: string, step: number) {
  const next = createCompiler();
  const preview = createCompiler({ preview: true });
  for (let end = step; end < source.length; end += step) {
    const code = source.slice(0, end);
    const opts = { partial: true };
    const fresh = compile(code, opts);
    const shown = preview(code, opts);
    assert.deepEqual(next(code, opts), fresh, code);
    if (shown.source !== code) assert.ok(code.startsWith(shown.source));
    assert.deepEqual({ ...shown, source: code, pending: fresh.pending }, fresh, code);
  }
  const closed = compile(source);
  assert.deepEqual(next(source), closed, source);
  assert.deepEqual(preview(source), closed, source);
}

test("compiling every prefix agrees with a fresh parse, including lookahead and errors", () => {
  for (const code of [
    ...Object.values(SAMPLES),
    "const n = 2\n  <Text>{n + a}</Text>\nconst a = 3\n<Text>ok</Text>",
    "const n = 2\n(<Text>{n}</Text>)\n; const x = 1\n + 2\n <Text>{x}</Text>",
    "<Text>🧭 &amp; more</Text>\n/* </Text> */\n<Text>{p}</Text>\nconst p = 1.2e-6",
    "const F = () => <Text>ok</Text>\n<F />\nconst F = 0",
    "const n = 1\n// a\n <Card><Text>start</Text>{n}<Text>bad</Card>",
    "<Text>ok</Text>\nlet bad = 1;\n<Text>{bad}</Text>\nconst x = new Date()",
  ])
    replay(code, 1);
});

test("real replies agree across chunks and when the fence closes", () => {
  const dir = new URL("./corpus/", import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".genui")))
    replay(readFileSync(new URL(file, dir), "utf8"), 37);
});

test("only complete items are reused, and name resolution sees the rest of the stream", () => {
  const next = createCompiler();
  const start = "<Text>{today}</Text>\n<Text>one";
  const first = next(start, { partial: true });
  const more = next(`${start} more</Text>\nconst today = "now"`);
  assert.equal(first.view[0], more.view[0]);
  assert.notEqual(first.view[1], more.view[1]);
  assert.equal(first.names.missing.get("today"), "late");
  assert.equal(more.names.missing.has("today"), false);
  assert.deepEqual(more.diagnostics, []);
});

test("a correction, a shorter prefix or an oversized update cannot reuse stale source", () => {
  const next = createCompiler();
  for (const code of [
    "const a = 1\n<Text>{a}</Text>\n<Text>one",
    "const a = 2\n<Text>{a}</Text>\n<Text>two",
    "const a",
    "const a = 3\n<Text>{a}</Text>",
    "x".repeat(LIMITS.sourceChars + 1),
    "<Text>new</Text>",
  ]) {
    assert.deepEqual(next(code, { partial: true }), compile(code, { partial: true }));
  }
});

test("preview mode holds the displayed program while only an unfinished tail grows", () => {
  const next = createCompiler({ preview: true });
  const start = "<Text>Read now</Text>\nconst data = [";
  const first = next(start, { partial: true });
  assert.equal(first.view.length, 1);
  for (const extra of ["1,", "1,2,", "1,2,3"]) {
    const code = start + extra;
    const current = next(code, { partial: true });
    assert.equal(current, first);
    const fresh = compile(code, { partial: true });
    assert.deepEqual({ ...current, source: code, pending: fresh.pending }, fresh);
  }
  const added = next(`${start}1,2,3]\n<Text>Three`, { partial: true });
  assert.notEqual(added, first);
  assert.equal(added.view.length, 2);
  const whole = `${start}1,2,3]\n<Text>Three</Text>`;
  assert.deepEqual(next(whole), compile(whole));
});

test("a preview still reports a broken tail and forgets a superseded or closed stream", () => {
  const next = createCompiler({ preview: true });
  const prefix = "<Text>Start</Text>\nconst value = ";
  const first = next(prefix, { partial: true });
  const broken = next(`${prefix}) bad`, { partial: true });
  assert.equal(broken.ok, false);
  assert.notEqual(next(prefix.replace("Start", "Other"), { partial: true }), first);
  const complete = `${prefix}1`;
  assert.deepEqual(next(complete), compile(complete));
  assert.notEqual(next(prefix, { partial: true }), first);
});

test("a slider changed mid-stream feeds later expressions through the closing fence", () => {
  const start = `const [n, set] = useState(2)
<Card><Slider label="Count" value={n} onChange={set} />`;
  const block = () => interact(start, createCompiler({ preview: true }));
  const first = block();
  const second = block();
  second.draw(start, true);
  first.fire(first.draw(start, true).tree, "Slider", "onChange", 7);
  const tail = "<Text>{n * 3}</Text></Card>";
  for (let i = 0; i <= tail.length; i++) {
    const { tree } = first.draw(start + tail.slice(0, i), true);
    assert.equal(elements(tree, "Slider")[0]?.props.value, 7);
  }
  assert.deepEqual(elements(first.draw(start + tail).tree, "Text")[0]?.children, ["21"]);
  assert.deepEqual(elements(second.draw(start + tail).tree, "Text")[0]?.children, ["6"]);
});

test("a streaming drawing stays still until the next mark can be drawn", () => {
  const preview = createCompiler({ preview: true });
  const start = `const x = 20
  <Card title="Curve">
    <Svg label="Position"><Svg.Circle cx={20} cy={30} r={4} />
      <Svg.Path d="M`;
  const first = preview(start, { partial: true });
  assert.ok(first.tags.has("Svg"));
  assert.equal(first.pending, '<Svg.Path d="M');
  const path = "20 30 Q60 0 100 30";
  for (let i = 1; i <= path.length; i++) {
    const part = start + path.slice(0, i);
    assert.equal(preview(part, { partial: true }), first);
  }
  const more = `${start}${path}"/></Svg><Text>Drag `;
  const text = preview(more, { partial: true });
  assert.notEqual(text, first);
  assert.ok(text.tags.has("Text"));
  const closed = `${more}{x} points</Text></Card>`;
  assert.deepEqual(preview(closed), compile(closed));
  replay(closed, 1);
});

test("an open drawing reuses closed siblings while trailing text and JSX keep growing", () => {
  const start = `<Card><Text>Guide</Text><Svg label="Distance">
    <Svg.Circle cx={1} cy={2} r={3} /><Svg.Text x={2} y={0}>A &am`;
  const next = createCompiler();
  const early = next(start, { partial: true });
  const extended = `${start}p; B</Svg.Text>`;
  const more = next(extended, { partial: true });
  assert.deepEqual(more, compile(extended, { partial: true }));
  const root = early.view[0]?.children;
  const later = more.view[0]?.children;
  assert.equal(root[0], later[0]);
  assert.equal(root[1].children[1], later[1].children[1]);
  assert.notEqual(root[1].children[2], later[1].children[2]);
  const closed = `${extended}</Svg></Card>`;
  const final = next(closed);
  assert.deepEqual(final, compile(closed));
  assert.equal(later[1].children[2], final.view[0]?.children[1].children[2]);
  const corrected = closed.replace("cx={1}", "cx={8}");
  assert.deepEqual(next(corrected), compile(corrected));
});

test("closed JSX at EOF stays settled without swallowing later tokens", () => {
  const next = createCompiler({ preview: true });
  const card = "<Card><Text>A</Text></Card>";
  const ready = next(card, { partial: true });
  assert.equal(next(`${card}\nconst values = [`, { partial: true }), ready);
  for (const source of [
    `${card}{values.map(x => <Text key={x}>{x}</Text>)}\nconst values = [1,2]`,
    "<><Card><Text>A</Text>{/* gap */} more {1+2}<Text>&amp; B</Text><Text></><Text>",
    "<Card><Text>{1}</Text><><Text>a</Text></><Text>{2}</Text>{3}{4} is \\n done.</Card>",
    '<Svg label="line"><Svg.Group><Svg.Circle r={4} cx={1} cy={2}/><Svg.Text x={0} y={2}>😀</Svg.Text></Svg.Group></Svg>',
  ])
    replay(source, 1);
});

test("a preview rechecks text at an unfinished entity, trailing space and expression boundary", () => {
  for (const source of [
    "<Card><Text>orange &amp; green   <Code>x</Code>  {7}</Text></Card>",
    "<Text><Badge>Just in</Badge> &amp; {5 + 1}</Text>",
    "<Card><Row><Text>1</Text>{[2,3].map(i => <Text>{i}</Text>)}</Row></Card>",
    '<Svg label="a"><Svg.Path d="M0 0 L1 2" />{x && <Svg.Circle r={3} />}</Svg>',
  ])
    replay(source, 1);
});
