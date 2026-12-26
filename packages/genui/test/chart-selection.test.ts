import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG,
  check,
  compile,
  controlValues,
  createStateStore,
  genuiMarkdown,
  type Refusal,
  render,
  selectedRow,
  type ViewNode,
  viewMarkdown,
} from "../src/index.ts";

type Node = Exclude<ViewNode, string>;

function open(source: string, { partial = false }: { partial?: boolean } = {}) {
  const calls: string[] = [];
  const late: string[] = [];
  const refusals: Refusal[] = [];
  const state = createStateStore();
  const host = {
    useTicket: () => undefined,
    draft: (text: string) => calls.push(text),
    open: (text: string) => calls.push(text),
    copy: (text: string) => calls.push(text),
  };
  const draw = (text = source, unfinished = partial) => {
    const view = render(compile(text, { partial: unfinished }), {
      state,
      host,
      catalog: CATALOG,
      onDiagnostic: ({ message }) => late.push(message),
      onRefused: (by) => refusals.push(by),
    });
    const { children } = view.tree as Node;
    const chart = children.find((child) => typeof child === "object" && child.tag === "Chart");
    return { ...view, props: (chart as Node | undefined)?.props ?? {} };
  };
  const pick = (value: unknown) => (draw().props.onSelect as (value: unknown) => void)(value);
  return { calls, late, refusals, state, draw, pick };
}

const RUNS = `const RUNS = [{ date: "11-02", s: 1880 }, { date: "12-07", s: 1775 }, { date: "12-21", s: 1675 }]
const [day, setDay] = useState("12-21")
<Chart type="line" title="5 km" data={RUNS} x="date" y="s" unit="s" selected={day} onSelect={setDay} />
const run = RUNS.find((item) => item.date === day)
<Text>{RUNS[0].s - run.s} s faster</Text>`;

test("a selection is the x value itself, of the one row that has it", () => {
  const rows = [{ x: 0 }, { x: 2 }, { x: "2" }, { x: "a" }, { x: "a" }, { x: null }, "a"];
  const at = (selected: unknown) => selectedRow(rows, "x", selected);
  assert.deepEqual([at(0), at(2), at("2")], [0, 1, 2]);
  for (const none of ["0", "a", "b", 1, null, undefined, Number.NaN, true])
    assert.equal(at(none), undefined, String(none));
  assert.equal(selectedRow([...rows].reverse(), "x", 2), 5);
  assert.equal(selectedRow([], "x", 2), undefined);
  assert.equal(selectedRow([{}], "toString", "a"), undefined);
});

test("picking a point changes what depends on it, in the text as well", () => {
  const { draw, pick } = open(RUNS);
  const table = (chosen: string) =>
    [
      "|   |  | s (s) |",
      "| --- | --- | --- |",
      ...["11-02 | 1880", "12-07 | 1775", "12-21 | 1675"].map(
        (row) => `| ${row.startsWith(chosen) ? "☑" : "☐"} | ${row} |`,
      ),
    ].join("\n");
  assert.equal(viewMarkdown(draw().tree), `**5 km**\n\n${table("12-21")}\n\n205 s faster`);
  assert.equal(genuiMarkdown(RUNS), viewMarkdown(draw().tree));
  pick("12-07");
  assert.equal(viewMarkdown(draw().tree), `**5 km**\n\n${table("12-07")}\n\n105 s faster`);
  assert.deepEqual(controlValues(draw().tree), ["5 km: 12-07, 1775 s"]);
});

test("a quoted selection names each series, and says when a value is missing", () => {
  const { tree } =
    open(`<Chart type="bar" title="Tokens" data={[{ day: 0, a: 4, b: null }, { day: 1, a: 5, b: 6 }]}
    x="day" y={[{ key: "a", label: "Input" }, { key: "b", label: "Output" }]} unit="k" selected={0} onSelect={() => {}} />`).draw();
  assert.deepEqual(controlValues(tree), ["Tokens: 0, Input 4 k, Output —"]);
});

test("a selection that matches nothing marks nothing and changes nothing", () => {
  const chart = (selected: string, data = "[{ x: 2, y: 1 }]") =>
    open(
      `<Chart type="bar" title="T" data={${data}} x="x" y="y" selected={${selected}} onSelect={() => {}} />`,
    ).draw();
  for (const selected of ['"2"', '"gone"', "9", "null", "undefined"]) {
    const { tree, shown } = chart(selected);
    assert.equal(shown, "whole", selected);
    assert.deepEqual(controlValues(tree), [], selected);
    assert.doesNotMatch(viewMarkdown(tree), /☐|☑/, selected);
  }
  const shuffled = chart("2", "[{ x: 3, y: 5 }, { x: 2, y: 1 }]");
  assert.deepEqual(controlValues(shuffled.tree), ["T: 2, 1"]);
});

test("rows that share an x value are a mistake only when one can be selected", () => {
  const chart = (data: string, rest = "") =>
    open(`<Chart type="line" title="T" data={${data}} x="x" y="y" ${rest} />`).draw();
  const twice = '[{ x: "Mon", y: 1 }, { x: "Mon", y: 2 }]';
  assert.equal(chart(twice).shown, "whole");
  for (const rest of ["onSelect={() => {}}", 'selected="Mon"']) {
    const { shown, diagnostics, props } = chart(twice, rest);
    assert.equal(shown, "partly", rest);
    assert.match(diagnostics[0]?.message ?? "", /"x" has "Mon" twice/, rest);
    assert.deepEqual([props.selected, props.onSelect], [undefined, undefined], rest);
  }
  assert.equal(chart('[{ x: 2, y: 1 }, { x: "2", y: 2 }]', "onSelect={() => {}}").shown, "whole");
  assert.match(
    chart("[{ x: 1, y: 1 }, { y: 2 }]", "onSelect={() => {}}").diagnostics[0]?.message ?? "",
    /item 2 needs text or a number in "x"/,
  );
  assert.match(
    chart("[{ x: 1, y: 1 }]", "selected={[1]}").diagnostics[0]?.message ?? "",
    /selected on <Chart> expects text or a number/,
  );
  const unknown =
    'const t = useTicket("t-1")\n<Chart type="bar" title="T" data={[{ x: t.title, y: 1 }, { x: t.id, y: 2 }]} x="x" y="y" onSelect={() => {}} />';
  assert.deepEqual(check(unknown, { catalog: CATALOG }).diagnostics, []);
});

test("a selection can't reach the host, and a pick that tries changes nothing", () => {
  for (const [component, handler] of [
    ["Chart", '(id) => { setN(id); eevee.draft("x") }'],
    ["Chart", "(id) => { setN(id); send(id) }"],
    ["Chart", "eevee.copy"],
  ]) {
    const { state, calls, late, refusals, pick } = open(
      `const [n, setN] = useState(1)\nconst send = (text) => eevee.open(text)\n<${component} type="bar" title="T" data={[{ x: 1, y: 1 }, { x: 2, y: 2 }]} x="x" y="y" selected={n} onSelect={${handler}} />`,
    );
    pick(2);
    assert.deepEqual([state.get("n"), calls, refusals], [1, [], []], handler);
    assert.match(late.join(), /only be called from a Button's onClick/, handler);
  }
});

test("a chart can be used as soon as it is written, and keeps the selection", () => {
  const session = open(RUNS);
  const first = RUNS.indexOf("const run");
  session.draw(RUNS.slice(0, first), true);
  (session.draw(RUNS.slice(0, first), true).props.onSelect as (value: string) => void)("12-07");
  for (let cut = first; cut <= RUNS.length; cut += 1) {
    const { props, diagnostics } = session.draw(RUNS.slice(0, cut), cut < RUNS.length);
    assert.deepEqual([props.selected, diagnostics], ["12-07", []], `${cut}`);
  }
  assert.match(viewMarkdown(session.draw().tree), /105 s faster$/);
});

test("a table tells a selection that is empty from none at all", () => {
  const table = (selected: string) =>
    draft(
      `const [id, setId] = useState(null)\n<Table columns={["a"]} rows={[{ id: "r", a: 1 }]} ${selected} onSelect={setId} />`,
    );
  const empty = table("selected={id}");
  assert.equal(empty.selected, null);
  assert.equal(Object.hasOwn(table(""), "selected"), false);
});

function draft(source: string) {
  const { tree, diagnostics } = render(compile(source), {
    state: createStateStore(),
    host: { useTicket: () => undefined, draft() {}, open() {}, copy() {} },
    catalog: CATALOG,
  });
  assert.deepEqual(diagnostics, []);
  return ((tree as Node).children[0] as Node).props;
}

test("rows without an id lead nowhere, on their own or among others", () => {
  for (const rows of [`[{ id: null, a: 1 }]`, `[{ id: "r", a: 1 }, { id: null, a: 2 }, { a: 3 }]`])
    assert.equal(
      typeof draft(`<Table columns={["a"]} rows={${rows}} onSelect={(id) => id} />`).onSelect,
      "function",
      rows,
    );
});

test("a chart tells an x value that is missing from one that isn't known yet", () => {
  const messages = (data: string, x: string) =>
    check(
      `const t = useTicket("t-1")\n<Chart type="line" title="T" data={${data}} ${x} y="y" onSelect={() => {}} />`,
      { catalog: CATALOG },
    ).diagnostics.map(({ message }) => message);
  assert.deepEqual(messages("[{ a: 1, y: 2 }].map((d) => ({ x: d.month, y: d.y }))", 'x="x"'), [
    '<Chart>: item 1 needs text or a number in "x" to be selected.',
  ]);
  const either = 'x={t.status === "open" ? "a" : "b"}';
  assert.deepEqual(messages('[{ a: "A", b: "X", y: 1 }, { a: "B", b: "Y", y: 2 }]', either), []);
  assert.deepEqual(messages("[{ x: t.title, y: 1 }, { x: 1, y: 2 }]", 'x="x"'), []);
  assert.deepEqual(messages("[{ x: 1, y: 1 }]", ""), ["<Chart> needs the x prop."]);
});

test("a row without an id is never marked or quoted as picked", () => {
  const { tree } = open(
    `<Table columns={["name"]} rows={[{ id: "a", name: "parent" }, { id: null, name: "leaf" }, { name: "bare" }]} selected={null} onSelect={() => {}} />`,
  ).draw();
  assert.deepEqual(controlValues(tree), ["name: —"]);
  assert.equal(
    viewMarkdown(tree),
    "|   | name |\n| --- | --- |\n| ☐ | parent |\n|   | leaf |\n|   | bare |",
  );
});

test("rows of a table that share an id are a mistake only when one can be picked", () => {
  const table = (rest: string) =>
    open(
      `<Table columns={["name"]} rows={[{ id: "same", name: "One" }, { id: "same", name: "Two" }]} ${rest} />`,
    ).draw();
  assert.deepEqual(table("").diagnostics, []);
  for (const rest of [
    'selected="same"',
    "onSelect={() => {}}",
    "selected={[]} onSelect={() => {}}",
  ]) {
    const { diagnostics, tree } = table(rest);
    assert.match(diagnostics[0]?.message ?? "", /two rows have the id "same"/, rest);
    const { props } = (tree as Node).children[0] as Node;
    assert.deepEqual([props.selected, props.onSelect], [undefined, undefined], rest);
  }
});

test("an id that comes out undefined is a mistake, unlike null", () => {
  const messages = (id: string) =>
    check(
      `const t = useTicket("t-1")\n<Table columns={["a"]} rows={[{ a: 1 }].map((row) => ({ id: ${id}, a: row.a }))} onSelect={() => {}} />`,
      { catalog: CATALOG },
    ).diagnostics.map(({ message }) => message);
  assert.deepEqual(messages("null"), []);
  assert.deepEqual(messages("t.title"), []);
  assert.match(messages("row.nme")[0] ?? "", /onSelect needs an id/);
});

test("only the series a chart draws are quoted", () => {
  const chart = (type: string) =>
    open(
      `<Chart type="${type}" title="T" data={[{ x: 1, a: 1, b: 2, c: 3, d: 4, e: 5 }]} x="x" y={["a", "b", "c", "d", "e"]} selected={1} onSelect={() => {}} />`,
    ).draw().tree;
  assert.deepEqual(controlValues(chart("line")), ["T: 1, a 1, b 2, c 3, d 4"]);
  assert.deepEqual(controlValues(chart("pie")), ["T: 1, 1"]);
});

const tableOf = (tree: ViewNode) =>
  (tree as Node).children.find(
    (child): child is Node => typeof child === "object" && child.tag === "Table",
  )?.props as Record<string, unknown>;

test("a row with a number for an id is marked, picked, read and quoted by that number", () => {
  const { draw, state } =
    open(`const R = [{ id: 1, name: "Alpha", d: "first" }, { id: 2, name: "Beta", d: "second" }]
const [sel, setSel] = useState(1)
<Table columns={["name"]} rows={R} selected={sel} onSelect={setSel} />
const r = R.find((x) => x.id === sel)
<Text>{r.d}</Text>`);
  const rows = (marks: string) =>
    `|   | name |\n| --- | --- |\n| ${marks[0]} | Alpha |\n| ${marks[1]} | Beta |`;
  const first = draw();
  assert.deepEqual([first.diagnostics, first.shown], [[], "whole"]);
  assert.equal(viewMarkdown(first.tree), `${rows("☑☐")}\n\nfirst`);
  assert.deepEqual(controlValues(first.tree), ["name: Alpha"]);

  const { rows: shown, onSelect } = tableOf(first.tree);
  const id = (shown as { id: unknown }[])[1]?.id;
  assert.equal(id, 2);
  (onSelect as (id: unknown) => void)(id);
  assert.equal(state.get("sel"), 2);
  assert.equal(viewMarkdown(draw().tree), `${rows("☐☑")}\n\nsecond`);
  assert.deepEqual(controlValues(draw().tree), ["name: Beta"]);
});

test('1 and "1" are different rows, alone and among several picked', () => {
  const table = (selected: string, rows = '{ id: 1, n: "number" }, { id: "1", n: "text" }') =>
    open(
      `<Table columns={["n"]} rows={[${rows}]} selected={${selected}} onSelect={() => {}} />`,
    ).draw();
  for (const [selected, expected] of [
    ["1", "n: number"],
    ['"1"', "n: text"],
    ["[1]", "n: number"],
    ['[1, "1"]', "n: number, text"],
    ["[]", "n: —"],
  ] as const) {
    const { tree, diagnostics } = table(selected);
    assert.deepEqual([diagnostics, controlValues(tree)], [[], [expected]], selected);
  }
  const twice = '{ id: 1, n: "a" }, { id: 1, n: "b" }';
  assert.match(table("1", twice).diagnostics[0]?.message ?? "", /two rows have the id 1,/);
});

test("a table marks nothing for a selection of another type, as a chart does", () => {
  for (const [ids, selected] of [
    ["1, 2", '"1"'],
    ['"1", "2"', "1"],
  ]) {
    const { tree, shown, diagnostics } = open(
      `<Table columns={["n"]} rows={[${ids}].map((id) => ({ id, n: "row" }))} selected={${selected}} onSelect={() => {}} />`,
    ).draw();
    assert.deepEqual([shown, diagnostics], ["whole", []]);
    assert.doesNotMatch(viewMarkdown(tree), /☑/);
  }
});
