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
  readableMarkdown,
  render,
  type ViewNode,
  viewMarkdown,
} from "../src/index.ts";

type Node = Exclude<ViewNode, string>;

function open(source: string) {
  const calls: string[] = [];
  const late: string[] = [];
  const refusals: Refusal[] = [];
  const state = createStateStore();
  const act = (text: string) => void calls.push(text);
  const draw = (text = source, partial = false) => {
    const view = render(compile(text, { partial }), {
      state,
      host: { useTicket: () => undefined, draft: act, open: act, copy: act },
      catalog: CATALOG,
      onDiagnostic: ({ message }) => late.push(message),
      onRefused: (by) => refusals.push(by),
    });
    const roots = (view.tree as Node).children as Node[];
    const tabs = roots.find(({ tag }) => tag === "Tabs");
    const panels = (tabs?.children ?? []).map((panel) => (panel as Node).props.value);
    return { ...view, tabs, panels, messages: view.diagnostics.map(({ message }) => message) };
  };
  const pick = (value: unknown) =>
    ((draw().tabs as Node).props.onChange as (value: unknown) => void)(value);
  return { calls, late, refusals, state, draw, pick };
}

const PLAN = `const [mode, setMode] = useState("annual")
<Tabs label="Billing" value={mode} onChange={setMode}>
  <Tabs.Panel value="monthly" label="By month"><Text>30 a month</Text><Input label="Card" value="m" onChange={() => {}} /></Tabs.Panel>
  <Tabs.Panel value="annual" label="By year"><Text>288 once</Text><Input label="Invoice" value="y" onChange={() => {}} /></Tabs.Panel>
</Tabs>
<Text>{mode === "annual" ? "Saves 72" : "Nothing up front"}</Text>`;

test("everything that depends on the view follows it", () => {
  const { draw, pick } = open(PLAN);
  const text = (month: string, year: string, after: string) =>
    [
      `**${month}By month**`,
      "30 a month",
      "Card: m",
      `**${year}By year**`,
      "288 once",
      "Invoice: y",
      after,
    ].join("\n\n");
  assert.equal(viewMarkdown(draw().tree), text("", "☑ ", "Saves 72"));
  assert.equal(genuiMarkdown(PLAN), viewMarkdown(draw().tree));
  assert.deepEqual(controlValues(draw().tree), ["Billing: By year", "Invoice: y"]);
  pick("monthly");
  assert.equal(viewMarkdown(draw().tree), text("☑ ", "", "Nothing up front"));
  assert.deepEqual(controlValues(draw().tree), ["Billing: By month", "Card: m"]);
  assert.equal(draw().shown, "whole");
});

test("tabs without a value claim no selection", () => {
  const source =
    '<Tabs label="Where"><Tabs.Panel label="Desk"><Text>a</Text></Tabs.Panel><Tabs.Panel label="Phone" value="p"><Text>b</Text></Tabs.Panel></Tabs>';
  const { tree, shown } = open(source).draw();
  assert.equal(shown, "whole");
  assert.equal(viewMarkdown(tree), "**Desk**\n\na\n\n**Phone**\n\nb");
  assert.deepEqual(controlValues(tree), []);
});

test("a selection without a label is quoted by the name of its panel", () => {
  const tabs = (value: string) =>
    controlValues(
      open(
        `<Tabs value="${value}" onChange={() => {}}><Tabs.Panel value="a" label="First">1</Tabs.Panel></Tabs>`,
      ).draw().tree,
    );
  assert.deepEqual([tabs("a"), tabs("gone")], [["First"], []]);
});

test("a panel that goes away keeps its place in the state", () => {
  const { draw, pick, state } = open(`const [mode, setMode] = useState("b")
const [list, setList] = useState(["a", "b", "c"])
<Tabs label="View" value={mode} onChange={setMode}>
  {list.map((id) => <Tabs.Panel key={id} value={id} label={"Panel " + id}><Text>{id}</Text></Tabs.Panel>)}
</Tabs>
<Text>{mode}</Text>`);
  const quote = (list: string[]) => {
    state.set("list", list);
    const { messages, shown, tree } = draw();
    assert.deepEqual([messages, shown, state.get("mode")], [[], "whole", "b"]);
    return controlValues(tree);
  };
  assert.deepEqual(quote(["c", "b", "a"]), ["View: Panel b"]);
  assert.deepEqual(quote(["a", "c"]), ["View: —"]);
  assert.deepEqual(quote([]), ["View: —"]);
  assert.deepEqual(quote(["b"]), ["View: Panel b"]);
  pick("c");
  assert.equal(state.get("mode"), "c");
});

test("mistakes in who is who leave the panels to read, without the link", () => {
  const panels = (first: string, second: string) =>
    `<Tabs.Panel ${first} label="A"><Text>one</Text></Tabs.Panel><Tabs.Panel ${second} label="B"><Text>two</Text></Tabs.Panel>`;
  const good = panels('value="a"', 'value="b"');
  const link = 'value="a" onChange={() => {}}';
  for (const [props, content, expected] of [
    ['value="a"', good, /value and onChange go together/],
    ["onChange={() => {}}", good, /value and onChange go together/],
    ["value={null} onChange={() => {}}", good, /value and onChange go together/],
    ["value={2} onChange={() => {}}", good, /value on <Tabs> expects text/],
    ['value=" " onChange={() => {}}', good, /value on <Tabs> expects text/],
    [link, panels('value="a"', ""), /each Tabs.Panel needs its own value/],
    [link, panels('value="a"', "value={undefined}"), /each Tabs.Panel needs its own value/],
    [link, panels('value="a"', 'value=""'), /value on <Tabs.Panel> expects text/],
    [link, panels('value="a"', "value={null.x}"), /null/],
    [link, panels('value="a"', 'value="a"'), /two panels have the value "a"/],
    ["", panels('value="a"', 'value="a"'), /two panels have the value "a"/],
  ] as const) {
    const { messages, tabs, tree, shown } = open(`<Tabs ${props}>${content}</Tabs>`).draw();
    const name = `${props} ${content}`;
    assert.equal(messages.length, 1, `${name}: ${messages.join(" / ")}`);
    assert.match(messages[0] ?? "", expected, name);
    assert.deepEqual([tabs?.props.value, tabs?.props.onChange], [undefined, undefined], name);
    assert.equal(viewMarkdown(tree), "**A**\n\none\n\n**B**\n\ntwo", name);
    assert.equal(shown, "partly", name);
  }
});

test("a broken panel doesn't take the others with it", () => {
  const { tabs, panels } = open(
    '<Tabs value="b" onChange={() => {}}><Tabs.Panel value="a" label="A">{null.x}</Tabs.Panel>{null.y}<Tabs.Panel value="b" label="B">ok</Tabs.Panel></Tabs>',
  ).draw();
  assert.deepEqual([tabs?.props.value, panels], ["b", ["a", undefined, "b"]]);
});

const TICKET = `const t = useTicket("t-1")
const [m, setM] = useState("b")
function P({ when, label }) {
  if (!when) return null
  return <Tabs.Panel value="b" label={label}>{label}</Tabs.Panel>
}
`;
const checked = (body: string) =>
  check(TICKET + body, { catalog: CATALOG }).diagnostics.map(({ message }) => message);
const led = (content: string, value = "m") =>
  `<Tabs value={${value}} onChange={setM}>${content}</Tabs>`;
const panel = (value: string) => `<Tabs.Panel value={${value}} label="P">1</Tabs.Panel>`;
const B = panel('"b"');

test("what a Ticket decides is not a mistake", () => {
  for (const body of [
    led(`{t.waitingForUser && ${B}}{!t.waitingForUser && ${B}}`),
    led(panel("t.title") + panel("t.id")),
    led(B, "t.title"),
    `const attrs = t.status === "open" ? { value: "a", label: "A" } : { value: "c", label: "C" }\n${led(`<Tabs.Panel {...attrs}>X</Tabs.Panel>${B}`)}`,
    `const attrs = t.status === "open" ? { value: m, onChange: setM } : {}\n<Tabs {...attrs}>${B}</Tabs>`,
    led(
      '<P when={t.status === "open"} label="Open" /><P when={t.status !== "open"} label="Closed" />',
    ),
    `const one = t.status === "open" ? ["b"] : []\nconst two = t.status !== "open" ? ["b"] : []\n${led(`{one.map((v) => ${panel("v")})}{two.map((v) => ${panel("v")})}`)}`,
    `<Table columns={["id"]} rows={[...(t.waitingForUser ? [{ id: "r" }] : []), ...(!t.waitingForUser ? [{ id: "r" }] : [])]} onSelect={setM} />`,
  ])
    assert.deepEqual(checked(body), [], body);
});

test("a Ticket elsewhere doesn't hide a mistake that is certain", () => {
  const twice = `const b = ${B}\nconst unused = t.waitingForUser && b\n`;
  for (const body of [
    `<Tabs>{b}{b}</Tabs>`,
    led("{b}{b}"),
    led(`{b}{b}{t.waitingForUser && ${panel('"a"')}}`),
  ])
    assert.match(checked(twice + body)[0] ?? "", /two panels have the value "b"/, body);
  assert.match(
    checked(led(`{t.waitingForUser && <Tabs.Panel label="A">1</Tabs.Panel>}${B}`))[0] ?? "",
    /needs its own value/,
  );
});

test("a clash that may never happen doesn't hide one that does", () => {
  const either = `{t.waitingForUser && ${panel('"a"')}}{!t.waitingForUser && ${panel('"a"')}}`;
  const row = (id: string) => `{ id: "${id}" }`;
  const rows = `...(t.waitingForUser ? [${row("a")}] : []), ...(!t.waitingForUser ? [${row("a")}] : [])`;
  const table = (list: string) => `<Table columns={["id"]} rows={[${list}]} onSelect={setM} />`;
  for (const [body, expected] of [
    [`<Tabs>${either}${B}${B}</Tabs>`, /two panels have the value "b"/],
    [`<Tabs>${B}${B}${either}</Tabs>`, /two panels have the value "b"/],
    [led(`${either}<Tabs.Panel label="C">3</Tabs.Panel>`), /needs its own value/],
    [table(`${rows}, ${row("b")}, ${row("b")}`), /two rows have the id "b"/],
    [table(`${row("b")}, ${row("b")}, ${rows}`), /two rows have the id "b"/],
  ] as const) {
    const messages = checked(body);
    assert.equal(messages.length, 1, `${body}: ${messages.join(" / ")}`);
    assert.match(messages[0] ?? "", expected, body);
  }
});

test("how many other problems a sample has decides nothing", () => {
  const number =
    '<Number label="n" value={t.status === "unknown" ? "none" : 1} onChange={() => {}} />\n';
  for (const count of [0, 19, 20, 40]) {
    const { shown, diagnostics } = check(`${TICKET}${number.repeat(count)}<Tabs>${B}${B}</Tabs>`, {
      catalog: CATALOG,
    });
    assert.equal(shown, "partly", `${count}`);
    assert.match(diagnostics[0]?.message ?? "", /two panels/, `${count}`);
  }
});

test("props that may hold anything don't make tabs follow a value", () => {
  const attrs = 'const attrs = t.status === "open" ? { label: "Open" } : { label: "Closed" }\n';
  const plain = '<Tabs.Panel label="A">1</Tabs.Panel>';
  assert.deepEqual(checked(`${attrs}<Tabs {...attrs}>${plain}</Tabs>`), []);
  assert.match(
    checked(`${attrs}<Tabs {...attrs} value={m}>${plain}</Tabs>`)[0] ?? "",
    /needs its own value/,
  );
});

test("something that isn't a panel costs only itself", () => {
  for (const stray of [
    "<Text>not a panel</Text>",
    '<Input label="X" value="a" onChange={() => {}} />',
    "loose text",
  ]) {
    const { draw, pick, state } = open(`const [m, setM] = useState("b")
<Tabs label="View" value={m} onChange={setM}>
  <Tabs.Panel value="a" label="Alpha"><Input label="A" value="alpha" onChange={() => {}} /></Tabs.Panel>
  ${stray}
  <Tabs.Panel value="b" label="Beta"><Input label="B" value="beta" onChange={() => {}} /></Tabs.Panel>
</Tabs>`);
    const { messages, shown, tree } = draw();
    assert.equal(messages.length, 1, messages.join(" / "));
    assert.match(messages[0] ?? "", /only takes <Tabs.Panel>/);
    assert.equal(shown, "partly");
    assert.deepEqual(controlValues(tree), ["View: Beta", "B: beta"]);
    pick("a");
    assert.equal(state.get("m"), "a");
    assert.deepEqual(controlValues(draw().tree), ["View: Alpha", "A: alpha"]);
  }
});

test("a panel needs a name that can be seen", () => {
  for (const label of ['""', '"   "']) {
    const { messages, tabs, panels, tree } = open(
      `<Tabs label="View" value="b" onChange={() => {}}><Tabs.Panel value="a" label="A">1</Tabs.Panel><Tabs.Panel value="b" label={${label}}>2</Tabs.Panel></Tabs>`,
    ).draw();
    assert.equal(messages.length, 1, messages.join(" / "));
    assert.match(messages[0] ?? "", /label on <Tabs.Panel> expects text/);
    assert.deepEqual([tabs?.props.value, panels], ["b", ["a", undefined]]);
    assert.deepEqual(controlValues(tree), ["View: —"]);
  }
});

test("tabs in a cell or a list item keep their names and the choice", () => {
  const tabs = (props: string) =>
    `<Tabs ${props}><Tabs.Panel value="a" label="By|month">30</Tabs.Panel><Tabs.Panel value="b" label="By year"><Text>288</Text><Text>once</Text></Tabs.Panel></Tabs>`;
  const link = 'value="b" onChange={() => {}}';
  const table = (props: string) =>
    `<Table columns={["prices"]} rows={[{ prices: ${tabs(props)} }]} />`;
  const head = "| prices |\n| --- |\n";
  for (const [source, expected] of [
    [table(link), `${head}| By\\|month: 30; ☑ By year: 288 once |`],
    [table(""), `${head}| By\\|month: 30; By year: 288 once |`],
    [`<List><List.Item>${tabs(link)}</List.Item></List>`, "- By|month: 30; ☑ By year: 288 once"],
  ] as const) {
    assert.equal(viewMarkdown(open(source).draw().tree), expected);
    assert.equal(genuiMarkdown(source), expected);
    assert.equal(readableMarkdown(`\`\`\`genui\n${source}\n\`\`\``).trim(), expected);
  }
});

test("while a reply is written, the tabs never open a view nobody chose", () => {
  const session = open(PLAN);
  const end = PLAN.length;
  let first = 0;
  for (let cut = 0; cut <= end; cut += 1) {
    const { tabs, messages, panels } = session.draw(PLAN.slice(0, cut), cut < end);
    assert.deepEqual(messages, [], `${cut}`);
    if (!tabs) continue;
    if (panels.length > 0) first ||= cut;
    assert.equal(tabs.props.value, "annual", `${cut}`);
    assert.equal(typeof tabs.props.onChange, "function", `${cut}`);
  }
  assert.ok(first > 0 && first < PLAN.indexOf('value="annual"'), `${first}`);
  assert.equal(session.state.touched().length, 0);
});

test("a view picked early stays picked as more is written", () => {
  const session = open(PLAN);
  const cut = PLAN.indexOf('  <Tabs.Panel value="annual"');
  const { tabs } = session.draw(PLAN.slice(0, cut), true);
  (tabs as Node & { props: { onChange: (value: string) => void } }).props.onChange("monthly");
  for (let at = cut; at <= PLAN.length; at += 1)
    assert.equal(session.draw(PLAN.slice(0, at), at < PLAN.length).tabs?.props.value, "monthly");
  assert.match(viewMarkdown(session.draw().tree), /Nothing up front$/);
});

test("tabs wait for what says which one is open, and nothing else does", () => {
  const late = (tabs: string) =>
    open(`<Text>before</Text>\n${tabs}\n<Text>after</Text>\n`).draw(undefined, true);
  const panel = '<Tabs.Panel value="a" label="A">1</Tabs.Panel>';
  for (const props of ["value={mode} onChange={() => {}}", 'value="a" onChange={pick}']) {
    const { tabs, messages, tree } = late(`<Tabs ${props}>${panel}</Tabs>`);
    assert.deepEqual([tabs, messages], [undefined, []], props);
    assert.equal(viewMarkdown(tree), "before\n\nafter", props);
  }
  const { panels, messages } = late(
    `<Tabs value="a" onChange={() => {}}><Tabs.Panel value={later} label="L">0</Tabs.Panel>${panel}</Tabs>`,
  );
  assert.deepEqual([panels, messages], [["a"], []]);
});

test("picking a tab can't reach the host, and a pick that fails changes nothing", () => {
  for (const [handler, reason] of [
    ["(next) => { setMode(next); eevee.draft(next) }", /only be called from a Button's onClick/],
    ["(next) => { setMode(next); send(next) }", /only be called from a Button's onClick/],
    ["(next) => { setMode(next); null.x }", /null/],
  ] as const) {
    const { draw, pick, state, calls, late, refusals } = open(
      `const send = (text) => eevee.copy(text)\n${PLAN.replace("onChange={setMode}", `onChange={${handler}}`)}`,
    );
    const before = viewMarkdown(draw().tree);
    pick("monthly");
    assert.deepEqual([state.get("mode"), calls, refusals], ["annual", [], []], handler);
    assert.equal(viewMarkdown(draw().tree), before, handler);
    assert.match(late.join(), reason, handler);
  }
});
