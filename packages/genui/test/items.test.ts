import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CATALOG,
  check,
  compile,
  createStateStore,
  genuiFence,
  REPLACEMENTS,
  render,
  type ViewNode,
} from "../src/index.ts";

const catalog = CATALOG;
type Node = Exclude<ViewNode, string>;
const open = (source: string, ticket?: () => unknown, state = createStateStore()) => {
  const program = compile(source);
  const view = render(program, {
    state,
    catalog,
    host: { useTicket: () => ticket?.(), draft() {}, open() {}, copy() {} },
  });
  return {
    root: (view.tree as Node).children[0] as Node,
    messages: view.diagnostics.map(({ message }) => message),
  };
};

describe("items in props", () => {
  it("drops bad rows and options, and says which", () => {
    const { root, messages } = open(
      '<Select label="a" value="x" onChange={() => 1} options={["x", null, { value: "y" }, { value: "z", label: "Z" }, 3]}/>',
    );
    assert.deepEqual(root.props.options, [
      "x",
      Object.assign(Object.create(null), { value: "z", label: "Z" }),
      3,
    ]);
    assert.deepEqual(messages, [
      "options on <Select>: item 2 must be a record or text, not null (and 1 more).",
    ]);
  });

  it("checks only the fields a table or chart shows", () => {
    const tree = '[{ name: "a", size: 1, children: [{ name: "b" }] }]';
    const chart = open(`<Chart type="bar" title="t" data={${tree}} x="name" y="size"/>`);
    assert.deepEqual(
      [chart.messages, Object.keys((chart.root.props.data as object[])[0] as object)],
      [[], ["name", "size"]],
    );
    assert.deepEqual(open(`<Table columns={["name", "children"]} rows={${tree}}/>`).messages, [
      "rows on <Table>: item 1 children must be text, a number, or elements, not an array.",
    ]);
    const cells = open(
      '<Table columns={["name"]} rows={[{ name: <Badge>x</Badge> }, { name: ["a", "b"].map((x) => <Badge key={x}>{x}</Badge>) }]}/>',
    );
    assert.deepEqual(
      [cells.messages, ((cells.root.props.rows as { name: Node[] }[])[1]?.name ?? []).length],
      [[], 2],
    );
  });

  it("catches stale column names even when the rows are not selectable", () => {
    const data = '[{ date: "Mon", ms: 5 }, { date: "Tue", ms: 9 }]';
    const chart = (fields: string) =>
      open(`<Chart type="line" title="Latency" data={${data}} ${fields} />`).messages;
    assert.match(chart('x="day" y="ms"')[0] ?? "", /no row has the field "day"/);
    assert.match(chart('x="date" y="seconds"')[0] ?? "", /no row has the field "seconds"/);
    assert.match(chart('x="date" y={["ms",{ key:"avg" }]}')[0] ?? "", /no row has the field "avg"/);
    const table = open(`<Table columns={["date","time"]} rows={${data}} />`);
    assert.match(table.messages[0] ?? "", /no row has the field "time"/);
  });

  it("accepts sparse columns, explicit gaps and data that has not arrived", () => {
    for (const rows of ["[]", "[{ a: 1 }, { b: null }]", "[{ a: null, b: undefined }]"]) {
      assert.deepEqual(open(`<Table columns={["a", "b"]} rows={${rows}} />`).messages, []);
      assert.deepEqual(
        open(`<Chart type="line" title="Samples" data={${rows}} x="a" y="b" />`).messages,
        [],
      );
    }
    const source =
      'const t = useTicket("t-1")\n<Table columns={["a", "b"]} rows={[{ a: 1 }, t.status === "open" ? { b: 2 } : { a: 3 }]} />';
    assert.deepEqual(check(source, { catalog }).diagnostics, []);
  });

  it("ignores a bad optional field but keeps the item", () => {
    const { root, messages } = open(
      '<Timeline items={[{ label: "a", start: "2027-01-06", tone: "red" }]}/>',
    );
    assert.deepEqual(Object.keys((root.props.items as object[])[0] as object), ["label", "start"]);
    assert.match(messages[0] as string, /item 1 tone must be one of/);
  });

  it("shows an id written as an element, and asks for another only when rows are picked by id", () => {
    const rows = "rows={[{ id: <Code>465f7ad</Code>, note: 'docs' }]}";
    const table = (rest: string) => open(`<Table columns={["id", "note"]} ${rest}/>`);
    const shown = table(rows);
    const cell = (view: typeof shown) => (view.root.props.rows as { id: Node }[])[0]?.id;
    assert.deepEqual([shown.messages, cell(shown)?.tag], [[], "Code"]);

    const need =
      "<Table>: onSelect needs an id on each row it can pick, text or a number, and id: null on the others.";
    const picked = table(`${rows} selected="" onSelect={() => 1}`);
    assert.equal(cell(picked)?.tag, "Code");
    assert.deepEqual(picked.messages, [need]);
    assert.deepEqual(table("rows={[{ note: 'docs' }]} onSelect={() => 1}").messages, [need]);
    const some = table('rows={[{ id: "a", note: 1 }, { note: 2 }]} onSelect={() => 1}');
    assert.deepEqual([some.messages, typeof some.root.props.onSelect], [[], "function"]);
  });
});

describe("failures leave a visible place", () => {
  it("marks a failed child, a missing required prop and a crashed component", () => {
    const { root, messages } = open(
      'const Bad = () => <Text>{null.x}</Text>\nconst Worse = () => null.x\n<Column><Text>a</Text>{null.x}<Stat label="b"/><Bad/><Worse/></Column>',
    );
    assert.deepEqual(
      root.children.map((child) => (child as Node).tag),
      ["Text", "#failed", "#failed", "Text", "#failed"],
    );
    assert.equal(messages.length, 4);
  });

  it("keeps the mark inside parents that only take certain children", () => {
    const { root } = open('<Tabs><Tabs.Panel label="a">1</Tabs.Panel>{null.x}</Tabs>');
    assert.deepEqual(
      root.children.map((child) => (child as Node).tag),
      ["Tabs.Panel", "#failed"],
    );
  });
});

describe("keys", () => {
  it("are unique for repeated keys and for elements in props", () => {
    const { root, messages } = open(
      '<Column>{[1, 1, 2].map((x) => <Text key={x}>{x}</Text>)}<Table columns={["a"]} rows={[{ a: [<Badge key="k">1</Badge>][0] }, { a: <Badge key="k">2</Badge> }]}/></Column>',
    );
    const keys = root.children.map((child) => (child as Node).key);
    assert.equal(new Set(keys).size, 4);
    const cells = ((root.children[3] as Node).props.rows as { a: Node }[]).map(({ a }) => a.key);
    assert.equal(new Set(cells).size, 2);
    assert.deepEqual(messages, [
      'Two elements in one list share the key "1". Give each its own key.',
    ]);
  });
});

describe("long keys", () => {
  const long = "k".repeat(150);
  const list = (keys: string[]) =>
    open(`<Column>{${JSON.stringify(keys)}.map((x) => <Text key={x}>a</Text>)}</Column>`);
  const keysOf = ({ root }: ReturnType<typeof list>) =>
    root.children.map((child) => (child as Node).key);

  it("differ wherever they differ, and stay with their element when others leave", () => {
    const keys = [`${long}1`, `${long}2`, `1${long}`, long, long.slice(0, 100)];
    const all = list(keys);
    assert.deepEqual(all.messages, []);
    assert.equal(new Set(keysOf(all)).size, keys.length);
    assert.deepEqual(keysOf(list(keys.toReversed())), keysOf(all).toReversed());
    assert.deepEqual(keysOf(list(keys.slice(1))), keysOf(all).slice(1));
  });

  it("are still a mistake when they are the same", () => {
    const { messages } = list([`${long}1`, `${long}2`, `${long}1`]);
    assert.deepEqual(messages, [
      `Two elements in one list share the key "${long.slice(0, 100)}…". Give each its own key.`,
    ]);
  });

  it("stay short however long they are written", () => {
    const [key = ""] = keysOf(list(["x".repeat(20_000)]));
    assert.ok(key.length < 200, `${key.length}`);
  });
});

describe("state that starts from live data", () => {
  it("follows it until the user changes it", () => {
    const source =
      'const t = useTicket("t-1")\nconst [n, setN] = useState(t.count)\n<Slider label="n" min={0} max={9} value={n} onChange={setN}/>';
    const state = createStateStore();
    let count = 0;
    const draw = () => open(source, () => ({ count }), state).root;
    assert.equal(draw().props.value, 0);
    count = 4;
    assert.equal(draw().props.value, 4);
    (draw().props.onChange as (value: number) => void)(7);
    count = 5;
    assert.equal(draw().props.value, 7);
  });
});

describe("wrong children", () => {
  it("keeps the words inside a text-only parent and marks the rest", () => {
    const { root, messages } = open(
      "<Column><Badge><Text>a<Badge>b</Badge></Text></Badge><List>x</List></Column>",
    );
    assert.deepEqual((root.children[0] as Node).children, ["ab"]);
    assert.deepEqual(((root.children[1] as Node).children[0] as Node).tag, "#failed");
    assert.equal(messages.length, 2);
  });

  it("says what to use instead of a tag that is deliberately missing", () => {
    const messages = check("<Column><Heading>a</Heading></Column>", {
      catalog,
      replacements: REPLACEMENTS,
    }).diagnostics.map(({ message }) => message);
    assert.deepEqual(messages, [`<Heading> does not exist. ${REPLACEMENTS.Heading}`]);
  });
});

describe("language", () => {
  it("formats dates and numbers for the host's locale", () => {
    const text = (locale: string) => {
      const view = render(
        compile(
          '<Text>{formatDate("2027-01-06")} {(0.5).toLocaleString(undefined, { style: "percent" })}</Text>',
        ),
        {
          state: createStateStore(),
          catalog,
          locale,
          host: { useTicket: () => undefined, draft() {}, open() {}, copy() {} },
        },
      );
      return ((view.tree as Node).children[0] as Node).children.join("");
    };
    assert.match(text("zh-CN"), /2027年1月6日/);
    assert.match(text("en-US"), /Jan 6, 2027/);
  });
});

describe("fences", () => {
  const token = (raw: string) => ({
    type: "code",
    raw,
    text: raw
      .split("\n")
      .slice(1)
      .filter((line) => !/^ *(`{3,}|~{3,})$/.test(line))
      .join("\n"),
  });
  it("reads genui fences only, and knows whether they are closed", () => {
    assert.deepEqual(genuiFence(token("```genui\n<A/>\n```")), {
      raw: "```genui\n<A/>\n```",
      code: "<A/>",
      info: "genui",
      closed: true,
    });
    assert.equal(genuiFence(token("```genui\n<A/>"))?.closed, false);
    for (const raw of ["```genui-example\n<A/>\n```", "```jsx\n<A/>\n```"])
      assert.equal(genuiFence(token(raw)), undefined);
    assert.equal(genuiFence({ type: "blockquote", raw: "> ```genui" }), undefined);
  });
});
