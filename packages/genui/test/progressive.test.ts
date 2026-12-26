import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CATALOG,
  check,
  compile,
  controlValues,
  createStateStore,
  genuiMarkdown,
  type Host,
  type Refusal,
  render,
  replyProblems,
  type ViewNode,
  viewMarkdown,
} from "../src/index.ts";
import { LIMITS } from "../src/limits.ts";

type Node = Exclude<ViewNode, string>;

function session({ accepting = true }: { accepting?: boolean } = {}) {
  const calls: string[] = [];
  const refusals: Refusal[] = [];
  const late: string[] = [];
  const state = createStateStore();
  const host: Host & { accepting: boolean } = {
    accepting,
    useTicket: () => undefined,
    draft: (text) => calls.push(`draft:${text}`),
    open: (text) => calls.push(`open:${text}`),
    copy: (text) => calls.push(`copy:${text}`),
    accepts: () => host.accepting,
  };
  const draw = (source: string, partial = false) =>
    render(compile(source, { partial }), {
      state,
      host,
      catalog: CATALOG,
      onDiagnostic: ({ message }) => late.push(message),
      onRefused: (by) => refusals.push(by),
    });
  return { calls, refusals, late, state, host, draw };
}

function nodes(tree: ViewNode, tag: string): Node[] {
  if (typeof tree === "string") return [];
  return [...(tree.tag === tag ? [tree] : []), ...tree.children.flatMap((c) => nodes(c, tag))];
}
function send(tree: ViewNode, tag: string, name: string, ...args: unknown[]) {
  const handler = nodes(tree, tag)[0]?.props[name];
  assert.ok(typeof handler === "function", `${tag} has no ${name}`);
  handler(...args);
}
const read = (tree: ViewNode) => viewMarkdown(tree);
const messages = ({ diagnostics }: { diagnostics: readonly { message: string }[] }) =>
  diagnostics.map(({ message }) => message);

const RETRY = `const CAP_MS = 30000
const [initial, setInitial] = useState(1000)

<Slider label="初始间隔" value={initial} onChange={setInitial} min={100} max={5000} step={100} unit="ms" />

const [factor, setFactor] = useState(2)
<Slider label="倍数" value={factor} onChange={setFactor} min={1} max={4} step={0.5} />

const [count, setCount] = useState(5)
<Slider label="重试次数" value={count} onChange={setCount} min={1} max={10} />

const waits = Array.from({ length: count }, (_, i) => {
  const raw = initial * factor ** i
  return { name: \`第 \${i + 1} 次\`, ms: Math.min(raw, CAP_MS), capped: raw > CAP_MS }
})
const total = Math.round(waits.reduce((sum, wait) => sum + wait.ms, 0) / 100) / 10

const CURRENT_SECONDS = 31
const diff = Math.round((total - CURRENT_SECONDS) * 10) / 10
const comparison =
  diff === 0 ? "与当前设置相同" : diff < 0 ? \`比当前少 \${-diff} 秒\` : \`比当前多 \${diff} 秒\`
<Stat label="最长总等待" value={total} unit="秒" note={comparison} />

<Chart
  type="bar"
  title="每次重试前的等待"
  data={waits.map((wait) => ({ name: wait.name, seconds: Math.round(wait.ms / 10) / 100 }))}
  x="name"
  y={[{ key: "seconds", label: "等待" }]}
  unit="秒"
/>

const cappedCount = waits.filter((wait) => wait.capped).length
{cappedCount > 0 && <Text muted>有 {cappedCount} 次达到单次 30 秒上限，按 30 秒计算。</Text>}

<Button
  variant="primary"
  onClick={() =>
    eevee.draft(
      \`把 packages/sync/src/retry.ts 的重试设置改为：初始间隔 \${initial} ms，倍数 \${factor}，重试 \${count} 次，单次上限保持 30000 ms（最长总等待约 \${total} 秒）。\`,
    )
  }
>
  写成修改请求
</Button>
`;

describe("declarations between elements", () => {
  it("share one scope, whatever their order, and leave the elements in source order", () => {
    const { draw } = session();
    const { tree, shown } = draw(
      '<Text>{label(total)}</Text>\nconst parts = [1, 2]\n<Text>{parts.length} parts</Text>\nconst total = parts.reduce((a, b) => a + b, 0)\nfunction label(n) { return "Sum " + n }',
    );
    assert.equal(shown, "whole");
    assert.equal(read(tree), "Sum 3\n\n2 parts");
  });

  it("need no semicolons, and words inside an element stay words", () => {
    for (const gap of ["\n", "\r\n", ";\n", "\n\n// note\n"]) {
      const { tree, diagnostics } = session().draw(
        [
          "<Text>const x = 1</Text>",
          "const x = 2",
          "const y = 3 < x",
          "<Text>{x}{String(y)}</Text>",
        ].join(gap),
      );
      assert.deepEqual(messages({ diagnostics }), [], JSON.stringify(gap));
      assert.equal(read(tree), "const x = 1\n\n2false");
    }
  });
});

describe("a reply that is still being written", () => {
  it("shows at every cut only what the finished block shows, and never takes a control away", () => {
    const { draw } = session();
    let controls = 0;
    const whole = session().draw(RETRY);
    const final = read(whole.tree).split("\n\n");
    for (let cut = 0; cut <= RETRY.length; cut += 1) {
      const { tree, diagnostics } = draw(RETRY.slice(0, cut), true);
      assert.deepEqual(messages({ diagnostics }), [], `cut ${cut}`);
      const sliders = nodes(tree, "Slider").length;
      assert.ok(sliders >= controls, `lost a control at ${cut}`);
      controls = sliders;
      const parts = read(tree).split("\n\n").filter(Boolean);
      assert.deepEqual(parts, final.slice(0, parts.length), `cut ${cut}`);
    }
    assert.equal(controls, 3);
  });

  it("offers the first control early and keeps what the user set with it", () => {
    const { draw, calls, state } = session();
    const early = Array.from({ length: Math.floor(RETRY.length / 5) }, (_, cut) => cut);
    const first = early.find(
      (cut) => nodes(draw(RETRY.slice(0, cut), true).tree, "Slider").length > 0,
    );
    assert.ok(first !== undefined, "no control in the first fifth");
    assert.match(read(session().draw(RETRY).tree), /最长总等待: 31 秒/);

    send(draw(RETRY.slice(0, first), true).tree, "Slider", "onChange", 500);
    for (let cut = first; cut <= RETRY.length; cut += 7) {
      draw(RETRY.slice(0, cut), true);
      assert.equal(state.get("initial"), 500);
    }
    const { tree } = draw(RETRY);
    assert.match(read(tree), /最长总等待: 15\.5 秒/);
    send(tree, "Button", "onClick");
    assert.equal(calls.length, 1);
    assert.match(calls[0] ?? "", /初始间隔 500 ms.*约 15\.5 秒/);
  });

  it("holds back a sentence or control until everything it uses is there", () => {
    const cases: [string, string][] = [
      ["<Text>Total: {total} s</Text>", "const total = 31"],
      ["<Text>Total: <Text strong>{total}</Text> s</Text>", "const total = 31"],
      ["<Button disabled={busy} onClick={() => {}}>Go</Button>", "const busy = true"],
      ["<Button onClick={next}>Go</Button>", "const next = () => {}"],
      ["<Button onClick={() => setN(9)}>Go</Button>", "const [n, setN] = useState(1)"],
      [
        "<Button onClick={() => step()}>Go</Button>",
        "function step() { return size }\nconst size = 1",
      ],
      ["<Badge {...look}>Done</Badge>", 'const look = { tone: "success" }'],
      ['<Table columns={["a"]} rows={[{ a: <Badge>{total}</Badge> }]} />', "const total = 31"],
      ["<Total n={1} />", "function Total({ n }) { return <Text>{n}</Text> }"],
      ["<Total n={total} />", "const total = 31"],
    ];
    const known = "function Total({ n }) { return <Text>Sum {n}</Text> }\n";
    for (const [view, declaration] of cases) {
      const before = view === "<Total n={total} />" ? known : "";
      const { draw } = session();
      const early = draw(`${before}<Text>Ready</Text>\n${view}`, true);
      assert.deepEqual([read(early.tree), messages(early)], ["Ready", []], view);
      assert.equal((early.tree as Node).children.length, 1, view);
      const done = draw(`${before}<Text>Ready</Text>\n${view}\n${declaration}\n`);
      assert.deepEqual(messages(done), [], view);
      assert.equal((done.tree as Node).children.length, 2, view);
    }
  });

  it("keeps the finished parts of a container while a later part waits", () => {
    const { draw, state } = session();
    const source =
      'const [n, setN] = useState(5)\n<Card title="Retries">\n<Slider label="n" value={n} onChange={setN} />\n<Text>Sum {total}</Text>\n</Card>\n';
    const early = draw(source, true);
    assert.equal(read(early.tree), "**Retries**\n\nn: 5");
    send(early.tree, "Slider", "onChange", 4);
    const done = draw(`${source}const total = n * 2`);
    assert.equal(read(done.tree), "**Retries**\n\nn: 4\n\nSum 8");
    assert.equal(state.get("n"), 4);
  });

  it("starts state only from an initial value that has arrived", () => {
    const { draw, state } = session();
    const source = "<Text>Hi</Text>\nconst [n, setN] = useState(START)\n<Text>{n}</Text>\n";
    draw(source, true);
    assert.deepEqual(state.snapshot(), {});
    assert.equal(read(draw(`${source}const START = 3\n`, true).tree), "Hi");
    assert.equal(
      read(
        draw(
          "const START = 3\n<Text>Hi</Text>\nconst [n, setN] = useState(START)\n<Text>{n}</Text>",
        ).tree,
      ),
      "Hi\n\n3",
    );
  });

  it("offers a button once it has a label", () => {
    const { draw } = session();
    const open = "const [n, setN] = useState(0)\n<Button onClick={() => setN(n + 1)}>";
    for (const source of [open, `${open}\n  `, `${open}{""}`])
      assert.deepEqual(nodes(draw(source, true).tree, "Button"), [], JSON.stringify(source));
    assert.equal(nodes(draw(`${open}Next`, true).tree, "Button").length, 1);
    const unlabelled = draw(`<Text>One</Text>\n${open}</Button>`);
    assert.deepEqual(nodes(unlabelled.tree, "Button"), []);
    assert.match(messages(unlabelled).join(), /<Button> needs a label/);
    const failed = draw(`<Text>One</Text>\n${open}{null.x}</Button>`);
    assert.deepEqual([nodes(failed.tree, "Button"), messages(failed).length], [[], 1]);
  });

  it("waits for a key that is still to come, so no element changes identity", () => {
    const { draw } = session();
    const source =
      '<Card>\n<Text>One</Text>\n<Badge key={id}>Two</Badge>\n<Text key="three">Three</Text>\n</Card>\n';
    const early = draw(source, true).tree;
    const done = draw(`${source}const id = "person"`).tree;
    const keys = (tree: ViewNode, tag: string) => nodes(tree, tag).map(({ key }) => key);
    assert.deepEqual(keys(early, "Badge"), []);
    assert.deepEqual(keys(done, "Badge"), ["0.$person"]);
    assert.deepEqual(keys(early, "Text"), keys(done, "Text"));
  });

  it("tells an undeclared value from a built-in component of the same name", () => {
    const source = "<Text>Known</Text>\n<Text>{Text}</Text>";
    assert.equal(read(session().draw(source, true).tree), "Known");
    const done = session().draw(source);
    assert.deepEqual([done.shown, read(done.tree)], ["partly", "Known\n\n[…]"]);
    assert.equal(messages(done).length, 1);
    const own = "<Text>Known</Text>\n<Total />\n<Badge>{Total}</Badge>";
    assert.equal(read(session().draw(own, true).tree), "Known");
    const broken = session().draw("const Text = new Date()\n<Text>Mine</Text>\n<Badge>Two</Badge>");
    assert.equal(read(broken.tree), "[…]\n\nTwo");
  });

  it("reports a name only once the block has ended without it", () => {
    const source = "<Text>Known</Text>\n<Text>Total {total}</Text>";
    assert.deepEqual(messages(session().draw(source, true)), []);
    const done = session().draw(source);
    assert.equal(done.shown, "partly");
    assert.match(messages(done).join(), /^total is not defined/);
  });
});

describe("events while the host takes no actions", () => {
  const local =
    "const [n, setN] = useState(1)\n<Button onClick={() => setN(n + 1)}>Next</Button>\n<Text>{n}</Text>";

  it("still change local state", () => {
    const { draw, state, refusals } = session({ accepting: false });
    send(draw(local, true).tree, "Button", "onClick");
    assert.deepEqual([state.get("n"), refusals], [2, []]);
  });

  it("drop a click with an action whole, however the action is reached, and never replay it", () => {
    for (const handler of [
      'eevee.draft("x")',
      "ask()",
      'act("x")',
      '[1].forEach(() => act("x"))',
    ]) {
      const { draw, state, host, calls, refusals, late } = session({ accepting: false });
      const source = `const act = eevee.draft\nconst ask = () => act("x")\nconst [n, setN] = useState(1)\n<Button onClick={() => { setN(2); ${handler} }}>Go</Button>`;
      const { tree } = draw(source);
      send(tree, "Button", "onClick");
      assert.deepEqual([state.get("n"), calls, refusals, late], [1, [], ["host"], []], handler);
      host.accepting = true;
      draw(source);
      assert.deepEqual(calls, [], handler);
      send(tree, "Button", "onClick");
      assert.deepEqual([state.get("n"), calls], [2, ["draft:x"]], handler);
    }
  });

  it("change nothing when any part of the event fails, even inside an element", () => {
    const cases: [string, RegExp][] = [
      ["<Text>{null.x}</Text>", /Cannot read x of null/],
      ["<Text tone={null.x}>a</Text>", /Cannot read x of null/],
      ["<Text {...null.x}>a</Text>", /Cannot read x of null/],
      ["<Text>{lost}</Text>", /^lost has no value/],
      ["<Lost />", /^Lost has no value/],
      ["<Boom />", /Cannot read x of null/],
      ['<Text>{eevee.draft("second")}</Text>', /only one eevee action/],
    ];
    for (const [element, message] of cases) {
      const { draw, state, calls, late } = session();
      const { tree } = draw(
        `const lost = null.x\nconst Lost = null.x\nconst Boom = () => null.x\nconst [n, setN] = useState(0)\n<Button onClick={() => { setN(9); eevee.copy("first"); return ${element} }}>Go</Button>`,
      );
      send(tree, "Button", "onClick");
      assert.deepEqual([state.get("n"), calls, late.length], [0, [], 1], element);
      assert.match(late[0] ?? "", message, element);
    }
  });

  it("refuse actions outside a click as a mistake of the program", () => {
    const { draw, calls, refusals, late } = session();
    const { tree } = draw(
      '<Checkbox label="a" checked onChange={() => eevee.draft("x")} />\n<Table columns={["a"]} rows={[{ id: "1", a: 1 }]} onSelect={() => eevee.copy("x")} />',
    );
    send(tree, "Checkbox", "onChange", false);
    send(tree, "Table", "onSelect", "1");
    assert.deepEqual([calls, refusals, late.length], [[], [], 2]);
  });
});

describe("a finished block with a mistake", () => {
  const recovered: [string, string, RegExp][] = [
    [
      "an unsupported declaration nothing uses",
      "<Text>One</Text>\nconst x = new Date()\n<Text>Two</Text>",
      /new Date is not supported/,
    ],
    [
      "a declaration and what depends on it",
      "<Text>One</Text>\nconst x = new Date()\nconst y = x + 1\n<Text>{y} s</Text>\n<Button onClick={() => eevee.copy(y)}>Copy</Button>\n<Text>Two</Text>",
      /new Date is not supported/,
    ],
    ["an element", "<Text>One</Text>\n<Text>{new Date()}</Text>\n<Text>Two</Text>", /new Date/],
    ["an unknown name", "<Text>One</Text>\n<Text>{gone}</Text>\n<Text>Two</Text>", /gone is not/],
    [
      "a name declared twice",
      "<Text>One</Text>\nconst a = 1\nconst a = 2\n<Text>{a}</Text>\n<Text>Two</Text>",
      /declared twice/,
    ],
    [
      "a tail that can't be read",
      '<Text>One</Text>\n<Text>Two</Text>\nconst data = [\n  { name: "A",\n<Text>Three</Text>',
      /./,
    ],
  ];

  it("keeps the parts that don't depend on it, on screen, as text and in the report alike", () => {
    for (const [name, source, message] of recovered) {
      const { draw } = session();
      const { tree, shown, diagnostics } = draw(source);
      assert.equal(shown, "partly", name);
      assert.match(messages({ diagnostics })[0] ?? "", message, name);
      assert.equal(diagnostics.length, 1, `${name}: ${messages({ diagnostics })}`);
      const text = read(tree);
      assert.match(text, /^One\n\n(?:.*\n\n)*Two/, name);
      assert.doesNotMatch(text, /undefined|NaN|Three/, name);
      assert.equal(genuiMarkdown(source), text, name);
      assert.equal(check(source, { catalog: CATALOG }).shown, "partly", name);
      const [problem] = replyProblems(`\`\`\`genui\n${source}\n\`\`\``);
      assert.equal(problem?.shown, "partly", name);
    }
  });

  it("gives a control no default in place of a value that failed", () => {
    for (const source of [
      "const busy = new Date()\n<Text>One</Text>\n<Button disabled={busy} onClick={() => {}}>Go</Button>",
      "<Text>One</Text>\n<Button disabled={null.x} onClick={() => {}}>Go</Button>",
      "const [n, setN] = useState(1)\n<Text>One</Text>\n<Button onClick={() => { n = 2 }}>Go</Button>",
    ]) {
      const { tree } = session().draw(source);
      assert.deepEqual(nodes(tree, "Button"), [], source);
      assert.equal(nodes(tree, "#failed").length, 1, source);
    }
  });

  it("works on its own state but can't reach the host", () => {
    const { draw, state, calls, refusals } = session();
    const { tree } = draw(
      '<Gauge />\nconst x = new Date()\nconst [n, setN] = useState(1)\n<Slider label="n" value={n} onChange={setN} />\n<Button onClick={() => { setN(9); eevee.draft("x") }}>Go</Button>',
    );
    send(tree, "Slider", "onChange", 3);
    send(tree, "Button", "onClick");
    assert.deepEqual([state.get("n"), calls, refusals], [3, [], ["program"]]);
    assert.deepEqual(controlValues(draw('<Text tone="odd">a</Text>').tree), []);
  });

  it("takes no host action once anything it should show is missing", () => {
    const go = '<Button onClick={() => { setN(9); eevee.draft("x") }}>Go</Button>';
    const cases: [string, boolean][] = [
      ["const a = new Date()", false],
      ["const a = null.x", false],
      ["<Gauge />", false],
      ['<Stat label="x" />', false],
      ['<Text tone="odd">a</Text>', true],
    ];
    for (const [line, allowed] of cases) {
      const { draw, state, calls, refusals } = session();
      send(draw(`const [n, setN] = useState(1)\n${line}\n${go}`).tree, "Button", "onClick");
      const expected = allowed ? [9, ["draft:x"], []] : [1, [], ["program"]];
      assert.deepEqual([state.get("n"), calls, refusals], expected, line);
    }
  });

  it("does not enable a button whose disabled value is wrong", () => {
    const { tree, diagnostics } = session().draw(
      "<Text>One</Text>\n<Button disabled={1} onClick={() => {}}>Go</Button>",
    );
    assert.deepEqual(nodes(tree, "Button"), []);
    assert.match(messages({ diagnostics }).join(), /disabled on <Button> expects a boolean/);
  });

  it("says so when an event needs a value that failed, and changes nothing", () => {
    const { draw, state, late } = session();
    const { tree } = draw(
      "const a = null.x\nconst [n, setN] = useState(1)\n<Button onClick={() => { setN(2); setN(a) }}>Go</Button>",
    );
    send(tree, "Button", "onClick");
    assert.equal(state.get("n"), 1);
    assert.equal(late.length, 1);
    assert.match(late[0] ?? "", /^a has no value/);
  });

  it("counts a button with a blank label as missing content", () => {
    for (const label of ["", " ", '{" "}', "{false}"]) {
      const { draw, state, calls } = session();
      const { tree, shown, diagnostics } = draw(
        `const [n, setN] = useState(0)\n<Button onClick={() => { setN(9); eevee.draft("go") }}>Apply</Button>\n<Button onClick={() => {}}>${label}</Button>`,
      );
      assert.equal(shown, "partly", label);
      assert.match(messages({ diagnostics }).join(), /^<Button> needs a label/, label);
      send(tree, "Button", "onClick");
      assert.deepEqual([state.get("n"), calls], [0, []], label);
    }
  });

  it("knows what happened even when there are too many problems to list", () => {
    const styles = (count: number) =>
      Array.from({ length: count }, (_, i) => `<Text tone="odd${i}">ok</Text>`).join("\n");
    const wrong = (count: number) =>
      Array.from({ length: count }, (_, i) => `const bad${i} = new Date()`).join("\n");
    const deep = `const deep = ${"(".repeat(200)}1${")".repeat(200)}`;
    const huge =
      "<Text>{Array.from({ length: 9999 }, () => Array.from({ length: 9999 })).length}</Text>";
    for (const count of [0, 19, 20, 40]) {
      let reads = 0;
      const { state, host } = session();
      const ticketed = { ...host, useTicket: () => (reads += 1) };
      const source = `const [n, setN] = useState(1)\nconst t = useTicket("t-1")\n<Text>{n}</Text>\n${wrong(count)}\n${deep}`;
      const fatal = render(compile(source), { state, host: ticketed, catalog: CATALOG });
      assert.deepEqual([fatal.shown, state.snapshot(), reads], ["source", {}, 0], `${count}`);
      assert.match(messages(fatal)[0] ?? "", /nested/, `${count}`);

      const late = session().draw(`${styles(count)}\n${huge}`);
      assert.equal(late.shown, "source", `${count}`);

      const lossy = `${styles(count)}\n<Text>ok</Text>\n<Gauge />\n<Button onClick={() => eevee.draft("x")}>Go</Button>`;
      const { draw, calls } = session();
      const { tree, shown, diagnostics } = draw(lossy);
      assert.equal(shown, "partly", `${count}`);
      assert.ok(diagnostics.length <= LIMITS.diagnostics);
      assert.match(replyProblems(`\`\`\`genui\n${lossy}\n\`\`\``)[0]?.message ?? "", /Gauge/);
      send(tree, "Button", "onClick");
      assert.deepEqual(calls, [], `${count}`);
    }
  });

  it("shows its source when nothing useful is left, or it can't be run safely", () => {
    const deep = `<Text>One</Text>\nconst a = ${"(".repeat(200)}1${")".repeat(200)}`;
    const long = `<Text>One</Text>\n${"// x\n".repeat(8_000)}`;
    for (const source of [
      "<Gauge />",
      "<Card><Gauge /></Card>",
      "<Text>{gone}</Text>",
      "const a = ",
      "<Card><Text>One</Card>",
      deep,
      long,
      "<Text>One</Text>\n<Text>{Array.from({ length: 9999 }, () => Array.from({ length: 9999 })).length}</Text>",
    ]) {
      const { shown } = session().draw(source);
      assert.equal(shown, "source", source.slice(0, 60));
      assert.equal(genuiMarkdown(source), undefined, source.slice(0, 60));
      assert.equal(replyProblems(`\`\`\`genui\n${source}\n\`\`\``)[0]?.shown, "source");
    }
  });
});

describe("a check without Ticket data", () => {
  const problems = (source: string) =>
    replyProblems(`\`\`\`genui\nconst t = useTicket("t-1")\n${source}\n\`\`\``);

  it("does not call a block broken because a value is unknown", () => {
    for (const source of [
      '<Stat label="Ticket" value={t.title} />',
      '<Progress label="Done" value={t.todoProgress.completed} max={t.todoProgress.total} />',
      "<Card><Stat label={t.title} value={1} /></Card>",
      "<Button onClick={() => eevee.copy(t.title)}>{t.title}</Button>",
      "{t.title}",
      "{t.waitingForUser && t.title}",
      "{t.lastReply.split(' ').map((word) => <Text key={word}>{word}</Text>)}",
      '<Stat {...(t.waitingForUser ? { label: "A", value: 1 } : { label: "B", value: 2 })} />',
    ])
      assert.deepEqual(problems(source), [], source);
  });

  it("still finds what is wrong whatever the value", () => {
    const cases: [string, "partly" | "source", RegExp][] = [
      ["{t.waitingForUser ? <Text>One</Text> : <Gauge />}", "partly", /<Gauge> does not exist/],
      ["{t.title}\n<Gauge />", "partly", /<Gauge> does not exist/],
      ["<Stat value={t.title} />", "source", /needs the label prop/],
      [
        "{t.preview.split(' ').map((w) => <Text key={w}>{{ w }}</Text>)}",
        "partly",
        /Cannot show a record/,
      ],
      ["{t.preview.split(' ').map((w) => <>{{ w }}</>)}", "partly", /Cannot show a record/],
      [
        "function W({ w }) { return { w } }\n{t.preview.split(' ').map((w) => <W key={w} w={w} />)}",
        "partly",
        /Cannot show a record/,
      ],
      ["<Stat {...t} />", "source", /has no state prop/],
      ["<Gauge>{t.title}</Gauge>", "source", /<Gauge> does not exist/],
      ["<Gauge />", "source", /<Gauge> does not exist/],
    ];
    for (const [source, shown, message] of cases) {
      const [problem] = problems(source);
      assert.equal(problem?.shown, shown, source);
      assert.match(problem?.message ?? "", message, source);
    }
  });
});
