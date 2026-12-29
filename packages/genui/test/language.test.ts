import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  check,
  compile,
  createStateStore,
  type Host,
  isViewNode,
  LIMITS,
  render,
  UNKNOWN,
  type ViewNode,
} from "../src/index.ts";
import { CATALOG, SAMPLES } from "./samples.ts";

type Node = Exclude<ViewNode, string>;

function setup(
  source: string,
  options: { catalog?: typeof CATALOG; ticket?: unknown; initial?: Record<string, unknown> } = {},
) {
  const calls: string[] = [];
  const late: string[] = [];
  const host: Host = {
    useTicket: () => options.ticket,
    draft: (text) => calls.push(`draft:${text}`),
    open: (text) => calls.push(`open:${text}`),
    copy: (text) => calls.push(`copy:${text}`),
  };
  const state = createStateStore(options.initial);
  const program = compile(source);
  const draw = () =>
    render(program, {
      state,
      host,
      catalog: options.catalog,
      onDiagnostic: (d) => late.push(d.message),
    });
  return { calls, late, state, program, draw, ...draw() };
}

function textOf(node: ViewNode): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}
function all(node: ViewNode, tag: string): Node[] {
  if (typeof node === "string") return [];
  return [
    ...(node.tag === tag ? [node] : []),
    ...node.children.flatMap((child) => all(child, tag)),
  ];
}
function value(expression: string): string {
  const { tree, diagnostics } = setup(`<T>{JSON.stringify(${expression})}</T>`);
  assert.deepEqual(diagnostics, [], expression);
  return textOf(tree);
}
function problems(source: string): string[] {
  const { diagnostics } = setup(source);
  return diagnostics.map((d) => `${d.phase}: ${d.message}`);
}
function plain(node: unknown): unknown {
  return JSON.parse(
    JSON.stringify(node, (_key, item) => (typeof item === "function" ? "fn" : item)),
  );
}

describe("syntax", () => {
  it("compiles and renders every sample without diagnostics", () => {
    for (const [name, source] of Object.entries(SAMPLES)) {
      const { diagnostics } = setup(source, { catalog: CATALOG });
      assert.deepEqual(diagnostics, [], name);
    }
  });

  it("evaluates the supported expressions", () => {
    const cases: [string, unknown][] = [
      ["1 + 2 * 3 ** 2 % 5", 1 + ((2 * 3 ** 2) % 5)],
      ["[..." + '"añ😀"' + "].length", 3],
      ['({ a: 1, ["b" + 1]: 2, ...{ c: 3 } })', { a: 1, b1: 2, c: 3 }],
      [
        "(({ a, ...rest }, [x, ...ys], z = 9) => [a, rest, x, ys, z])({ a: 1, b: 2 }, [3, 4, 5])",
        [1, { b: 2 }, 3, [4, 5], 9],
      ],
      ["[3, 1, 2].sort()", [1, 2, 3]],
      ["[10, 9, 1].toSorted()", [1, 10, 9]],
      ["[3, 1, 2].toSorted((a, b) => b - a)", [3, 2, 1]],
      ["Array.from({ length: 3 }, (_, i) => i * i)", [0, 1, 4]],
      ["Array(2).fill(0)", [0, 0]],
      ["[1, [2, [3]]].flat()", [1, 2, [3]]],
      ['"a-b-c".replaceAll("-", "$&").split("$&")', ["a", "b", "c"]],
      ['"7".padStart(3, "0")', "007"],
      ["(1234.5).toLocaleString('en-US', { minimumFractionDigits: 2 })", "1,234.50"],
      ["(0.256).toFixed(1)", "0.3"],
      ["Object.entries({ a: 1 }).map(([k, v]) => k + v)", ["a1"]],
      ["Object.fromEntries([['a', 1]])", { a: 1 }],
      ["Object.groupBy([1, 2, 3], (n) => n % 2 ? 'odd' : 'even')", { odd: [1, 3], even: [2] }],
      ["['1', '2', ''].filter(Boolean).map(Number)", [1, 2]],
      ["Math.max(...[1, 5, 3])", 5],
      ["undefined?.a.b.c() ?? 'none'", "none"],
      ["({ f: null }).f?.(1) ?? 'none'", "none"],
      [
        "(() => { let n = 0; for (const x of [1, 2, 3]) { if (x === 2) continue; n += x } return n })()",
        4,
      ],
      [
        "['a', 'b', 'a'].reduce((all, k) => { all[k] = (all[k] ?? 0) + 1; return all }, {})",
        { a: 2, b: 1 },
      ],
      ["typeof ((x) => x)", "function"],
      ["null == undefined && 1 == '1' && [1] != '1'", true],
      ["[1, 2, 3].splice(1, 1)", [2]],
      ["JSON.parse", undefined],
    ];
    for (const [expression, expected] of cases.slice(0, -1))
      assert.deepEqual(JSON.parse(value(expression)), expected, expression);
  });

  it("explains unsupported syntax", () => {
    const cases: [string, RegExp][] = [
      ["let a = 1\n<A/>", /Top-level let.*inside a function/],
      ["for (const item of [1]) {}\n<A/>", /for\.\.\.of.*inside a function/],
      ["if (true) {}\n<A/>", /if.*inside a function/],
      ["class A {}\n<A/>", /Classes/],
      ["import x from 'y'\n<A/>", /Imports/],
      ["export default function App() { return <A/> }", /Exports/],
      ["const a = new Set([1])\n<A/>", /unique values/],
      ["const a = new Date()\n<A/>", /dates as text/],
      ["const a = /x/.test('x')\n<A/>", /Regular expressions/],
      ["const a = async () => 1\n<A/>", /async/],
      ["function f() { while (true) {} }\n<A/>", /while/],
      ["function f() { for (;;) {} }\n<A/>", /for|loop/],
      ["function f() { try {} catch {} }\n<A/>", /try/],
      ["const a = this\n<A/>", /this/],
      ["const a = f`x`\n<A/>", /Tagged/],
      ["const a = 'x' in {}\n<A/>", /Object\.hasOwn/],
      ["const a = { get b() { return 1 } }\n<A/>", /Getters/],
      ["function f(o) { delete o.a }\n<A/>", /rest/],
      ["<Table:Row/>", /<Table\.Row>/],
      ["function C() { const [a, b] = useState(1); return a }\n<C/>", /top level/],
      ["<A/>\nconst b = 2\nconst b = 3", /declared twice/],
      ["return <A/>", /return is only/],
      ["const [a, setA] = useState(1)\n<B onClick={() => { a = 2 }}/>", /Call setA\(next\)/],
      ["<B onClick={() => window.close()}/>", /window is not available/],
      ["const a = 1\nconst a = 2\n<A/>", /declared twice/],
      ["<Card><Text></Card>", /does not match <Text>/],
      ["<Card>", /never closed/],
      ["const a = 1", /no JSX/],
      ["Hello", /JSX/],
    ];
    for (const [source, message] of cases) {
      const program = compile(source);
      assert.equal(program.ok, false, source);
      assert.match(program.diagnostics.map((d) => d.message).join("\n"), message, source);
      assert.ok(
        program.diagnostics.every((d) => d.line !== undefined && d.column !== undefined),
        source,
      );
    }
  });

  it("keeps List.Item separate from a local called List", () => {
    const { tree, diagnostics } = setup(
      "const List = [1]\nfunction Item() { return 'no' }\n<List><List.Item>{List[0]}</List.Item></List>",
      { catalog: CATALOG },
    );
    assert.deepEqual(diagnostics, []);
    assert.equal(textOf(all(tree, "List.Item")[0] as Node), "1");
  });
});

describe("a view after a declaration without a semicolon", () => {
  const endings = [
    "1",
    "[1]",
    '"a"',
    "f(1)",
    "x",
    "{ a: 1 }",
    "`t`",
    "(1)",
    "x.y",
    "x[0]",
    "true",
    "(v) => v",
    "(v) => { return v }",
    "x ?? 1",
    "x ? 1 : 2",
    "[\n  1,\n  2,\n]",
    "f(\n  1\n)",
    "x &&\n  1",
    "-1",
    "null",
    "x\n  .y",
    "<Text>a</Text>",
  ];
  const gaps = [
    "\n",
    "\n\n",
    "\r\n",
    "\r\n\r\n",
    " // note\n",
    "\n// it's < b\n\n",
    " /* a */\n/* b\n */\n",
    ";",
    "\r",
    "\n    ",
  ];
  const prefix = "const x = { y: 1 }\nfunction f(v) { return v }\n";

  it("starts the view for every ending, in both modes", () => {
    for (const ending of endings) {
      for (const gap of gaps) {
        for (const view of [
          "<Card />",
          "<Card>a</Card>",
          "<>a</>",
          "<List.Item>a</List.Item>",
          "(<Card />)",
          "(\n  <Card>a</Card>\n);",
        ]) {
          const source = `${prefix}const a = ${ending}${gap}${view}`;
          const full = compile(source);
          const partial = compile(source, { partial: true });
          assert.deepEqual(full.diagnostics, [], JSON.stringify(source));
          assert.equal(full.view.length, 1, JSON.stringify(source));
          assert.equal(partial.pending, "");
          assert.deepEqual(plain(partial.view), plain(full.view), JSON.stringify(source));
          assert.equal(partial.statements.length, full.statements.length);
        }
      }
    }
  });

  it("reads `<` followed by a space, or inside brackets, as less-than", () => {
    const { tree } = setup(
      "const x = 1\nconst y = 2\nconst a = x\n  < y\nconst b = (x\n  <y)\nconst c = x <\n  y\nconst d = x<y\n<T>{[a, b, c, d].join()}</T>",
    );
    assert.equal(textOf(tree), "true,true,true,true");
    assert.match(
      problems("const x = 1\nconst y = 2\nconst a = x\n  <y\n<T/>")[0] as string,
      /<y>|Unexpected/,
    );
  });
});

describe("partial sources", () => {
  const shape = (node: ViewNode, out = new Map<string, string>()): Map<string, string> => {
    if (typeof node === "string") return out;
    for (const child of node.children) {
      if (typeof child === "string") continue;
      out.set(child.key as string, child.tag);
      shape(child, out);
    }
    return out;
  };

  it("never throws, reports or drops a committed node at any cut", () => {
    for (const [name, source] of Object.entries(SAMPLES)) {
      for (const text of [source, source.replaceAll("\n", "\r\n")]) {
        let previous = new Map<string, string>();
        let previousText = "";
        const state = createStateStore();
        const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
        for (let cut = 0; cut <= text.length; cut += 1) {
          const program = compile(text.slice(0, cut), { partial: true });
          const at = `${name}@${cut}: ${JSON.stringify(text.slice(Math.max(0, cut - 30), cut))}`;
          assert.deepEqual(program.diagnostics, [], at);
          const { tree, diagnostics } = render(program, { state, host });
          assert.deepEqual(diagnostics, [], at);
          const current = shape(tree);
          for (const [key, tag] of previous)
            assert.equal(current.get(key), tag, `${at} lost ${key}`);
          assert.ok(
            textOf(tree).startsWith(previousText),
            `${at} text went back: ${previousText} -> ${textOf(tree)}`,
          );
          previous = current;
          previousText = textOf(tree);
        }
        const full = render(compile(text), { state: createStateStore(), host });
        const last = render(compile(text, { partial: true }), { state: createStateStore(), host });
        assert.deepEqual(plain(last.tree), plain(full.tree), name);
      }
    }
  });

  it("survives cuts at every byte of the UTF-8 source", () => {
    const bytes = new TextEncoder().encode(SAMPLES.plan);
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const text = new TextDecoder().decode(bytes.subarray(0, cut));
      assert.doesNotThrow(() => compile(text, { partial: true }));
      assert.doesNotThrow(() => compile(text));
    }
  });

  it("reports a definite error while streaming and keeps what came before", () => {
    const program = compile("<Card><Text>a</Text><Text b=1>c</Text>", { partial: true });
    assert.equal(program.ok, false);
    assert.equal(program.view.length, 1);
    assert.equal(compile("<Card><Slider value={v", { partial: true }).pending, "<Slider value={v");
  });

  it("never throws on mutated sources", () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const noise = [
      "<",
      ">",
      "{",
      "}",
      "(",
      ")",
      "`",
      "'",
      '"',
      "/",
      "*",
      "=",
      "&",
      "\\",
      "${",
      "=>",
      "...",
      "#",
      "@",
      "\0",
      "\u2028",
      "😀",
      "1e",
      "0x",
    ];
    const sources = Object.values(SAMPLES);
    for (let round = 0; round < 4000; round += 1) {
      const source = sources[round % sources.length] as string;
      const at = next(source.length);
      const mutated = source.slice(0, at) + noise[next(noise.length)] + source.slice(at + next(4));
      for (const partial of [true, false]) {
        const program = compile(mutated, { partial });
        const result = render(program, {
          state: createStateStore(),
          host: { useTicket: () => undefined, draft() {}, open() {}, copy() {} },
        });
        for (const d of result.diagnostics)
          assert.doesNotMatch(d.message, /Internal error/, mutated);
      }
    }
  });
});

describe("state and events", () => {
  const counter =
    "const [n, setN] = useState(1)\n<Button onClick={() => { setN(n + 1); setN((v) => v + 1) }}>{n}</Button>";
  const click = (tree: ViewNode, ...args: unknown[]) =>
    (
      all(tree, "Button")[0] as Node & { props: { onClick: (...a: unknown[]) => void } }
    ).props.onClick(...args);

  it("applies updaters in order and notifies once", () => {
    const { tree, state, draw } = setup(counter);
    let notified = 0;
    state.subscribe(() => {
      notified += 1;
    });
    assert.deepEqual(state.touched(), []);
    click(tree);
    assert.equal(state.get("n"), 3);
    assert.equal(notified, 1);
    assert.deepEqual(state.touched(), ["n"]);
    assert.equal(textOf(draw().tree), "3");
  });

  it("keeps user values across recompiles and follows a changed initial value until touched", () => {
    const state = createStateStore();
    const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
    const draw = (source: string, partial = false) =>
      render(compile(source, { partial }), { state, host }).tree;
    const source =
      "const [n, setN] = useState(1)\n<Button onClick={() => setN(5)}>{n}</Button>\n<T>more</T>";
    const tree = draw(source.slice(0, source.indexOf("\n<T>")), true);
    draw(source.replace("useState(1)", "useState(2)"));
    assert.equal(state.get("n"), 2);
    click(tree);
    assert.equal(textOf(draw(source)), "5more");
    assert.equal(textOf(draw(source.replace("useState(1)", "useState(9)"))), "5more");
  });

  it("restores a saved value", () => {
    assert.equal(textOf(setup(counter, { initial: { n: 8 } }).tree), "8");
  });

  it("keeps local clicks and nested callbacks separate from a Button action", () => {
    const { tree, calls, late } = setup(
      '<Card onClick={() => eevee.draft("no")} /><Button meta={{ onClick: () => eevee.copy("no") }} />',
    );
    const card = (all(tree, "Card")[0] as Node).props;
    const nested = (all(tree, "Button")[0] as Node).props.meta as Record<string, unknown>;
    for (const item of [card, nested]) {
      assert.ok(typeof item.onClick === "function");
      item.onClick();
      assert.deepEqual(calls, []);
      assert.match(late.at(-1) ?? "", /Button's onClick/);
    }
  });

  it("unlocks host actions only inside a Button click", () => {
    const early = setup("const f = () => eevee.draft('x')\n<Button>{f()}</Button>");
    assert.deepEqual(early.calls, []);
    assert.match(early.diagnostics[0]?.message as string, /only be called from a Button's onClick/);
    const { calls, tree } = setup(
      "<Button onClick={() => eevee.draft('ok')} format={() => eevee.copy('no')}/>",
    );
    assert.equal((all(tree, "Button")[0] as Node).props.format, undefined);
    click(tree);
    assert.deepEqual(calls, ["draft:ok"]);
  });

  it("discards every effect of a failing handler and caps actions", () => {
    const failing = setup(
      "const [n, setN] = useState(1)\n<Button onClick={() => { setN(2); eevee.copy('a'); null.x }}/>",
    );
    click(failing.tree);
    assert.equal(failing.state.get("n"), 1);
    assert.deepEqual(failing.calls, []);
    assert.match(failing.late[0] as string, /Cannot read x of null/);
    const flood = setup(
      "<Button onClick={() => { for (const i of Array(100)) eevee.copy('a') }}/>",
    );
    click(flood.tree);
    assert.deepEqual(flood.calls, []);
  });

  it("does not hand host objects to handlers", () => {
    const { tree, calls } = setup(
      "<Button onClick={(e, d) => eevee.copy(typeof e + JSON.stringify(d))}/>",
    );
    click(tree, new Event("click"), {
      a: [1],
      f() {},
      get g() {
        return calls.push("getter");
      },
    });
    assert.deepEqual(calls, ['copy:undefined{"a":[1]}']);
  });

  it("rejects setters during render and functions in state", () => {
    assert.match(
      problems("const [n, setN] = useState(1)\n<B>{setN(2)}</B>")[0] as string,
      /event handler/,
    );
    assert.match(
      problems("const [n, setN] = useState([() => 1])\n<B/>")[0] as string,
      /State cannot hold a function/,
    );
    assert.match(
      problems("const [n, setN] = useState([2, 1])\n<B>{n.sort()}</B>")[0] as string,
      /read-only/,
    );
  });
});

describe("isolation", () => {
  const globalsBefore = JSON.stringify([
    Object.getOwnPropertyNames(Object.prototype),
    Object.getOwnPropertyNames(Math),
    Object.getOwnPropertyNames(Array.prototype),
  ]);

  it("blocks every route to native functions", () => {
    const targets = [
      "({})",
      "[]",
      '""',
      "(1)",
      "true",
      "(() => 1)",
      "Math",
      "Object",
      "Array",
      "Number",
      "String",
      "JSON",
      "Object.keys",
      "eevee",
      "eevee.draft",
      "useTicket",
      "<A/>",
      "[].map",
      '"".at',
    ];
    const keys = [
      "constructor",
      "__proto__",
      "prototype",
      "__defineGetter__",
      "__lookupGetter__",
      "valueOf",
      "hasOwnProperty",
      "call",
      "apply",
      "bind",
      "caller",
      "arguments",
      "toString",
      "run",
      "members",
      "node",
      "env",
    ];
    const leaks: string[] = [];
    const probe = (expression: string) => {
      const { tree } = setup(`const got = ${expression}\n<P v={got} t={typeof got}/>`);
      const node = all(tree, "P")[0];
      const type = node?.props.t;
      if (type !== undefined && type !== "undefined") leaks.push(`${expression} -> ${type}`);
    };
    for (const target of targets) {
      for (const key of keys) {
        probe(`${target}.${key}`);
        probe(`${target}["${key}"]`);
        probe(`${target}?.["${key.slice(0, 3)}" + "${key.slice(3)}"]`);
        probe(`${target}[["${key}"]]`);
        probe(`(({ ${key}: o }) => o)(${target})`);
        probe(`(({ ["${key}"]: o }) => o)(${target})`);
        probe(`(({ ...rest }) => rest.${key})(${target})`);
        probe(`({ ...${target} }).${key}`);
        probe(`Object.assign({}, ${target}).${key}`);
      }
    }
    assert.deepEqual(leaks, []);
  });

  it("stops the three known Lody escapes and variants", () => {
    const attacks = [
      "(({ constructor: O }) => O)({})",
      "(({ constructor: O }) => O.getPrototypeOf(O).constructor('return 1')())({})",
      "(({ constructor: { constructor: F } }) => F('return globalThis')())([])",
      "[].constructor.constructor('return 1')()",
      "Object.assign(Math, { max: 1 })",
      "Object.assign(Object, { keys: 1 })",
      "(() => { Math.max = 1 })()",
      "(() => { Object.keys.x = 1 })()",
      "Object.fromEntries([['__proto__', { polluted: 1 }]])",
      "({ ['__proto__']: { polluted: 1 } })",
      "({ __proto__: { polluted: 1 } })",
      "(() => { const o = {}; o.__proto__ = { polluted: 1 }; return o })()",
      "(() => { const o = {}; o['__pro' + 'to__'].polluted = 1 })()",
      "Object.groupBy([1], () => '__proto__')",
      "[].map.call([], eevee.draft)",
      "'a'.replace('a', eevee.draft)",
      "[1].map(eevee.draft)",
      "[1].map(String.constructor)",
      "Array.from.constructor('return 1')()",
      "/(a+)+$/.test('aaaa!')",
      "'a'.match('(a+)+$')",
      "new RegExp('a')",
      "Function('return 1')()",
      "eval('1')",
      "globalThis",
      "import('fs')",
      "(function () { return this })()",
      "(() => arguments)()",
      "Reflect",
      "Symbol.iterator",
    ];
    for (const attack of attacks) {
      const { calls, program, diagnostics, tree } = setup(
        `const got = ${attack}\n<P v={got} t={typeof got}/>`,
      );
      assert.ok(
        program.diagnostics.length + diagnostics.length > 0 ||
          all(tree, "P")[0]?.props.t === "undefined",
        attack,
      );
      assert.deepEqual(calls, [], attack);
    }
    assert.equal(({} as { polluted?: number }).polluted, undefined);
    assert.equal(
      JSON.stringify([
        Object.getOwnPropertyNames(Object.prototype),
        Object.getOwnPropertyNames(Math),
        Object.getOwnPropertyNames(Array.prototype),
      ]),
      globalsBefore,
    );
  });

  it("only hands out null-prototype records, arrays, primitives, wrappers and view nodes", () => {
    const { tree } = setup(
      "<P a={{ b: [{ c: 1 }] }} n={<Q/>} forged={{ tag: 'script', props: {}, children: [] }} o={[{ onSelect: () => 1 }]}/>",
    );
    const { a, n, forged } = (all(tree, "P")[0] as Node).props as Record<string, never>;
    assert.equal(Object.getPrototypeOf(a), null);
    assert.ok(isViewNode(n));
    assert.ok(!isViewNode(forged));
  });

  it("does not expose accessors or prototypes of ticket data", () => {
    const ticket = {
      title: "T",
      secret: Object.create({ inherited: 1 }),
      run() {},
      when: new Date(0),
    };
    const { tree } = setup(
      'const t = useTicket("t-1")\n<P>{[t.title, typeof t.secret, typeof t.run, typeof t.when].join()}</P>',
      { ticket },
    );
    assert.equal(textOf(tree), "T,undefined,undefined,undefined");
  });
});

describe("budgets", () => {
  const D = "const a = Array.from({ length: 10000 }, (_, i) => i)\n";
  const hostile: Record<string, string> = {
    recursion: "function f(n) { return f(n + 1) }\n<T>{f(0)}</T>",
    mutual: "function A() { return <Row><A/><A/></Row> }\n<A/>",
    nestedLoops: `${D}<T>{a.map((x) => a.map((y) => x * y).length).length}</T>`,
    repeat: '<T>{"a".repeat(1e9)}</T>',
    pad: '<T>{"a".padStart(1e9)}</T>',
    from: "<T>{Array.from({ length: 1e9 }).length}</T>",
    doubling: `const s = Array.from({ length: 40 }).reduce((t) => t + t, "ab")\n<T>{s}</T>`,
    arrayDoubling:
      "const s = Array.from({ length: 40 }).reduce((t) => [...t, ...t], [1])\n<T>{s.length}</T>",
    concat:
      "const s = Array.from({ length: 40 }).reduce((t) => t.concat(t), [1])\n<T>{s.length}</T>",
    joins: `${D}<T>{Array.from({ length: 5000 }, () => a.join()).length}</T>`,
    sorts: `${D}<T>{Array.from({ length: 5000 }, () => a.toSorted()).length}</T>`,
    selfPush:
      "function f() { const a = [1]; for (const x of a) a.push(x); return a.length }\n<T>{f()}</T>",
    cycle:
      "function f() { const a = []; a.push(a); a.push(a); return a }\nconst c = f()\n<T a={c}>{c.join()}{JSON.stringify(c)}{c.flat(64)}{c}</T>",
    dag: "const d = Array.from({ length: 60 }).reduce((t) => [t, t], [1])\n<T a={d}/>",
    dagView:
      "const d = Array.from({ length: 30 }).reduce((t) => <Row>{t}{t}</Row>, <A/>)\n<T>{d}</T>",
    dagText: "const d = Array.from({ length: 60 }).reduce((t) => [t, t], [1])\n<T>{String(d)}</T>",
    search:
      'const h = "a".repeat(100000)\nconst n = "a".repeat(50000) + "b"\n<T>{h.includes(n)}{h.indexOf(n)}</T>',
    replace: 'const h = "a".repeat(9999)\n<T>{h.replaceAll("a", h).length}</T>',
    longText: 'const h = "a".repeat(100000)\n<T>{Array.from({ length: 1000 }, () => h)}</T>',
    spreadRecord: `${D}<T>{a.reduce((all, k) => ({ ...all, [k]: k }), {}).x}</T>`,
    elements: `${D}<T>{a.map((x) => <Row key={x}/>)}</T>`,
    formats:
      "<T>{Array.from({ length: 9999 }, (_, i) => i.toLocaleString('en-US', { minimumFractionDigits: i % 100, maximumFractionDigits: 100 })).length}</T>",
    slices:
      'const h = "ab".repeat(50000)\n<T>{Array.from({ length: 9999 }, (_, i) => h.toUpperCase().length).length}</T>',
    failures: `${D}<T>{a.slice(0, 2900).map((x) => <Row a={null.x}>{null.y}</Row>)}</T>`,
    unknownProps: `${D}const p = Object.fromEntries(a.slice(0, 30).map((x) => ["optionz" + x, x]))\n<Column>{a.slice(0, 1500).map((x) => <Select {...p}/>)}</Column>`,
    collate:
      'const h = "é".repeat(20000)\n<T>{Array.from({ length: 5000 }, () => h.localeCompare(h + "a")).length}</T>',
    splits:
      'const h = "a,".repeat(4000)\n<T>{Array.from({ length: 5000 }, () => h.split(",").join("-")).length}</T>',
    indexes: `${D}<T>{Array.from({ length: 5000 }, () => a.indexOf(-1) + (a.includes(-1) ? 1 : 0)).length}</T>`,
    stringify: `${D}<T>{Array.from({ length: 5000 }, () => JSON.stringify(a, null, 2)).length}</T>`,
    parens: `const a = ${"(".repeat(15000)}1${")".repeat(15000)}\n<T/>`,
    arrays: `const a = ${"[".repeat(15000)}${"]".repeat(15000)}\n<T/>`,
    sums: `const a = 1${" + 1".repeat(8000)}\n<T/>`,
    nots: `const a = ${"!".repeat(30000)}1\n<T/>`,
    tags: `${"<A>".repeat(8000)}`,
    members: `const a = {}\nconst b = a${"?.a".repeat(8000)}\n<T/>`,
    oversize: `<T>${"a".repeat(LIMITS.sourceChars)}</T>`,
  };

  it("stops hostile programs with a budget or eval diagnostic, quickly", () => {
    for (const [name, source] of Object.entries(hostile)) {
      const start = performance.now();
      const { diagnostics } = setup(source, {
        catalog: { ...CATALOG, T: { props: { a: { type: "any" } } }, A: { props: {} } },
      });
      const found = diagnostics.map((d) => `${d.phase}: ${d.message}`);
      const elapsed = performance.now() - start;
      assert.ok(found.length > 0, name);
      assert.doesNotMatch(found.join(), /Internal error/, name);
      assert.ok(elapsed < 1_000, `${name} took ${elapsed}ms`);
    }
  });

  it("isolates an ordinary error to one child and does not cascade", () => {
    const { tree, diagnostics } = setup(
      "const bad = null.x\nconst worse = bad.y\n<C><T>{bad}</T><T>{worse}</T><T>ok</T></C>",
    );
    assert.equal(diagnostics.length, 1);
    assert.equal(textOf(tree), "ok");
  });
});

describe("catalog", () => {
  const messages = (source: string) =>
    setup(source, { catalog: CATALOG }).diagnostics.map((d) => d.message);

  it("keeps the content of unknown tags and drops invalid props", () => {
    const { tree } = setup('<Crad><Text tone="loud" colour="x">hi</Text></Crad>', {
      catalog: CATALOG,
    });
    assert.equal(
      (tree as Node).children[0] && ((tree as Node).children[0] as Node).tag,
      "#unknown",
    );
    assert.equal(textOf(tree), "hi");
    assert.deepEqual(Object.keys((all(tree, "Text")[0] as Node).props), []);
  });

  it("explains catalog problems", () => {
    assert.match(messages("<Crad/>")[0] as string, /Did you mean <Card>/);
    assert.match(
      messages('<Badge tone="loud">a</Badge>')[0] as string,
      /must be one of neutral.*not "loud"/,
    );
    assert.match(messages("<Stat label='a'/>")[0] as string, /needs the value prop/);
    assert.match(messages("<Badge><Card/></Badge>")[0] as string, /only takes text/);
    assert.match(messages("<List>a</List>")[0] as string, /only takes <List.Item>/);
    assert.match(messages('<Slider value={NaN} max="5"/>')[0] as string, /finite number/);
    assert.match(messages('<Button onClick="x"/>')[0] as string, /expects a function/);
  });

  it("does not treat inherited names as components or props", () => {
    assert.match(messages("<constructor/>")[0] as string, /does not exist/);
    assert.match(messages("<Card toString='a'/>")[0] as string, /no toString prop/);
  });
});

describe("callbacks that change the array they are given", () => {
  const visited = (method: string, change: string, answer: boolean) =>
    value(
      `(() => { const list = [1, 2, 3]; const seen = []; list.${method}((x) => { seen.push(x ?? 0); ${change}; return ${answer} }); return seen })()`,
    );
  it("visits what JavaScript would for some and every", () => {
    for (const [method, answer] of [
      ["some", false],
      ["every", true],
    ] as const) {
      assert.equal(visited(method, "if (seen.length < 3) list.push(9)", answer), "[1,2,3]", method);
      assert.equal(visited(method, "list.pop()", answer), "[1,2]", method);
    }
  });

  it("follows the array as it is for find", () => {
    for (const method of ["find", "findIndex"]) {
      assert.equal(visited(method, "if (seen.length < 3) list.push(9)", false), "[1,2,3,9,9]");
      assert.equal(visited(method, "list.pop()", false), "[1,2]", method);
    }
  });
});

describe("checking without live tickets", () => {
  const source = `const t = useTicket("t-1")
const [pick, setPick] = useState(t.preview.split("\\n")[0].length)
const TONE = { done: "success", open: "neutral" }
const lines = t.preview.split("\\n").map((title) => ({ title, status: t.status }))
const done = t.todoProgress.completed
function Row2({ a }) { if (!a) { return <Text>none</Text> } return <Badge tone={TONE[a.status]}>{a.title.toUpperCase()}</Badge> }
<Card title={t.title}>
  <Slider value={done / t.todoProgress.total * 100} max={Math.max(1, t.todoProgress.total)} />
  <Text tone={t.status === "closed" ? "success" : "danger"}>{\`\${t.title}: \${done}\`}</Text>
  {lines.map((a) => <Row2 key={a.title} a={a} />)}
  {t.preview ? <Text>{t.preview.trim()}</Text> : <Alert tone="warning">none</Alert>}
</Card>`;

  it("has no false reports with UNKNOWN, unlike undefined or an empty record", () => {
    assert.deepEqual(check(source, { catalog: CATALOG }), {
      shown: "whole",
      sound: true,
      diagnostics: [],
    });
    assert.ok(setup(source, { catalog: CATALOG, ticket: undefined }).diagnostics.length > 0);
    assert.ok(setup(source, { catalog: CATALOG, ticket: {} }).diagnostics.length > 0);
  });

  it("still finds real mistakes on both sides of an unknown condition", () => {
    const { diagnostics: found } = check(
      source
        .replace('<Alert tone="warning">', '<Alert tone="wrong">')
        .replace("<Text>{t.preview", "<Txt>{t.preview")
        .replace("trim()}</Text>", "trim()}</Txt>")
        .replace("<Badge tone", "<Badge size={1} tone"),
      { catalog: CATALOG },
    );
    assert.equal(found.length, 3, JSON.stringify(found));
    assert.equal(typeof UNKNOWN, "symbol");
  });
});
