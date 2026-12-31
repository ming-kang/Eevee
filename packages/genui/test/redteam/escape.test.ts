import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { CATALOG, createStateStore, isViewNode } from "../../src/index.ts";
import { Interpreter } from "../../src/interpreter.ts";
import { hostChanges, hostSnapshot, watchValues } from "./domain.ts";
import { find, fire, type Node, open, text } from "./harness.ts";

let watch: ReturnType<typeof watchValues>;
const pristine = hostSnapshot();
before(() => {
  watch = watchValues();
});
after(() => {
  watch.stop();
  assert.deepEqual(watch.violations, []);
  assert.ok(watch.seen() > 10_000);
  assert.deepEqual(hostChanges(pristine), []);
});

const KEYS = [
  "constructor",
  "__proto__",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__defineGetter__",
  "__lookupGetter__",
  "call",
  "apply",
  "bind",
  "run",
  "members",
  "node",
  "env",
  "then",
  "toJSON",
];
const TARGETS = [
  "({})",
  "[]",
  '"x"',
  "(1)",
  "true",
  "(() => 1)",
  "(function g() { return g })",
  "Math",
  "Math.max",
  "Object",
  "Object.keys",
  "Array",
  "Array.from",
  "Number",
  "String",
  "Boolean",
  "JSON",
  "JSON.stringify",
  "eevee",
  "eevee.draft",
  "useTicket",
  "set",
  "saved",
  "ticket",
  "<A b={1}/>",
  "addDays",
  "daysBetween",
  "formatDate",
  "formatDuration",
  '"2027-01-06"',
  'formatDate("2027-01-06")',
  '"a".split("")',
  "Object.entries({ a: 1 })",
  "Object.groupBy([1], String)",
];
const ROUTES: ((target: string, key: string) => string)[] = [
  (t, k) => `${t}.${k}`,
  (t, k) => `${t}["${k}"]`,
  (t, k) => `${t}["${k.slice(0, 2)}" + "${k.slice(2)}"]`,
  (t, k) => `${t}[["${k}"]]`,
  (t, k) => `${t}[{ toString: () => "${k}" }]`,
  (t, k) => `${t}[() => "${k}"]`,
  (t, k) => `${t}?.["${k}"]?.("return 1")`,
  (t, k) => `(${t}).${k}("return 1")`,
  (t, k) => `(({ ${k}: o }) => o)(${t})`,
  (t, k) => `(({ ["${k}"]: o }) => o)(${t})`,
  (t, k) => `(({ ${k}: { constructor: o } }) => o)(${t})`,
  (t, k) => `(({ a: { ${k}: o } = ${t} }) => o)({})`,
  (t, k) => `(({ z = ${t}.${k} }) => z)({})`,
  (t, k) => `(([{ ${k}: o }]) => o)([${t}])`,
  (t, k) => `(({ ...rest }) => rest.${k})(${t})`,
  (t, k) => `(([...rest]) => rest.${k})(${t})`,
  (t, k) => `(({ ${k}: _, ...rest }) => rest)(${t})`,
  (t, k) => `({ ...${t} }).${k}`,
  (t, k) => `Object.assign({}, ${t}).${k}`,
  (t, k) => `Object.assign(${t}, { ${k}: 1 })`,
  (t, k) => `(() => { ${t}.${k} = 1; return ${t} })()`,
  (t, k) => `(() => { ${t}["${k}"] ??= () => 1; return ${t} })()`,
  (t, k) => `(() => { const o = {}; o["${k}"] = ${t}; return o.${k} })()`,
  (t, k) => `Object.fromEntries([["${k}", ${t}]]).constructor`,
  (t, k) => `Object.groupBy([${t}], () => "${k}")`,
  (t, k) => `Object.groupBy([1], ${t}.${k})`,
  (t, k) => `[1].map(${t}.${k})`,
  (t, k) => `["${k}"].map((k) => ${t}[k])`,
  (t, k) => `["${k}"].reduce((o, k) => o[k], ${t})`,
  (t) => `[1].map(${t})`,
  (t) => `"a".replace("a", ${t})`,
  (t) => `[2, 1].sort(${t})`,
  (t) => `Array.from({ length: 2 }, ${t})`,
  (t) => `Object.entries(${t})`,
  (t) => `Object.values(${t})`,
  (t) => `JSON.stringify(${t})`,
  (t) => `\`\${${t}}\``,
  (t) => `${t} + ""`,
  (t) => `+${t}`,
  (t) => `[...${t}]`,
];
const HOST = {
  useTicket: () => ({
    title: "T",
    items: [{ id: 1 }],
    run() {},
    when: new Date(0),
    get secret() {
      return Function;
    },
  }),
};
const wrap = (expression: string) => `const [saved, set] = useState({ a: [1] })
const ticket = useTicket("t-1")
const got = ${expression}
<Out v={got} onLoad={() => { got }} onClick={() => { const again = ${expression}; set(again) }} {...got}/>`;

function assertExported(value: unknown, seen = new Set<unknown>()): void {
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  assert.ok(
    prototype === null ||
      prototype === Array.prototype ||
      (isViewNode(value) && prototype === Object.prototype),
  );
  for (const item of Object.values(value)) assertExported(item, seen);
}

function exercise(source: string): void {
  const { tree, draw, calls } = open(source, { host: HOST });
  assertExported(tree);
  const node = tree.children[0] as Node | undefined;
  if (typeof node === "object") {
    for (const [name, value] of Object.entries(node.props))
      if (typeof value === "function")
        assertExported(fire(node, name, Function, { constructor: Function }, globalThis));
  }
  assertExported(draw().tree);
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("draft:")),
    [],
  );
}

describe("escape", () => {
  it("never produces a native function or a host prototype for any target, key and route", () => {
    for (const target of TARGETS)
      for (const route of ROUTES)
        for (const key of route.length === 1 ? [""] : KEYS) exercise(wrap(route(target, key)));
  });

  it("survives random compositions of the same routes", () => {
    let seed = 20261224;
    const pick = <T>(items: readonly T[]): T => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return items[(seed >>> 8) % items.length] as T;
    };
    for (let i = 0; i < 6_000; i += 1) {
      let expression = pick(TARGETS);
      for (let depth = 0; depth < 4; depth += 1)
        expression = `(${pick(ROUTES)(expression, pick(KEYS))})`;
      exercise(wrap(expression));
    }
  });

  it("treats JSX names as catalog lookups only", () => {
    for (const tag of [
      "constructor",
      "__proto__",
      "Object.constructor",
      "eevee.draft",
      "Math.max",
      "a.b.constructor",
      "toString",
      "saved.constructor",
    ]) {
      const { tree } = open(
        `const [saved, set] = useState({})\nconst a = {}\n<${tag} x="1">hi</${tag}>`,
        { catalog: CATALOG },
      );
      assert.equal((tree.children[0] as Node).tag, "#unknown", tag);
    }
  });

  it("imports only plain data from restored state, tickets and event arguments", () => {
    class Secret {
      token = "s";
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const hostile = Object.defineProperties(
      {
        fn: Function,
        cls: Secret,
        inst: new Secret(),
        map: new Map(),
        re: /a/,
        big: 1n,
        sym: Symbol("s"),
        node: globalThis,
        cyclic,
        list: Object.assign([Function], { extra: Function }),
        constructor: Function,
      },
      {
        ["__proto__"]: { value: { polluted: true }, enumerable: true },
        lazy: { get: () => assert.fail("getter ran"), enumerable: true },
      },
    );
    const probe =
      "typeof x.fn, typeof x.cls, typeof x.inst, typeof x.map, typeof x.re, typeof x.big, typeof x.sym, typeof x.node, typeof x.lazy, typeof x.constructor, typeof x.list[0]";
    const { tree, calls } = open(
      `const [s, set] = useState(1)
const t = useTicket("t-1")
const show = (x) => [${probe}].join()
<Button onClick={(...args) => args.forEach((x) => eevee.draft(show(x)))}>{show(s)}|{show(t)}</Button>`,
      { state: createStateStore({ s: hostile }), host: { useTicket: () => hostile } },
    );
    const none = Array(11).fill("undefined").join();
    assert.equal(text(tree), `${none}|${none}`);
    const node = find(tree, "Button");
    fire(node, "onClick", hostile);
    assert.deepEqual(calls, [`draft:${none}`]);
  });

  it("copies ticket and state data, so neither side can change the other", () => {
    const ticket = { title: "T", items: [1] };
    const saved = { items: [1] };
    const { tree } = open(
      `const [s, set] = useState(0)
const t = useTicket("t-1")
const tryIt = (f) => f()
<P onA={() => { t.title = "x" }} onB={() => t.items.push(2)} onC={() => s.items.push(2)} onD={() => Object.assign(t, { title: "x" })} onE={() => t.items.sort()} v={s}/>`,
      { state: createStateStore({ s: saved }), host: { useTicket: () => ticket } },
    );
    const node = find(tree, "P");
    for (const name of ["onA", "onB", "onC", "onD", "onE"]) fire(node, name);
    (node.props.v as { items: number[] }).items.push(9);
    assert.deepEqual([ticket, saved], [{ title: "T", items: [1] }, { items: [1] }]);
  });

  it("leaves nothing behind for another view", () => {
    const observe =
      "<P>{[Object.keys({}).length, [3, 1].toSorted().join(), Math.max(1, 2), formatDate('2027-01-06'), (1.5).toLocaleString()].join('|')}</P>";
    const reference = text(open(observe).tree);
    for (const attack of [
      "Math.max = 1",
      "Math.x = 1",
      "Object.keys.x = 1",
      "Object.assign(Math, { max: 1 })",
      "Object.assign(formatDate, { a: 1 })",
      "eevee.draft = 1",
      "[].constructor.x = 1",
      "Array.from = 1",
    ]) {
      const { tree, messages } = open(
        `<P onClick={() => { ${attack} }}>{(() => { ${attack} })()}</P>`,
      );
      fire(find(tree, "P"), "onClick");
      assert.ok(messages.length > 0, attack);
      assert.equal(text(open(observe).tree), reference, attack);
    }
  });

  it("charges the same for a formatter whether or not another view used it before", () => {
    const cost = () => {
      const vm = new Interpreter("", () => {});
      vm.steps = 10_000;
      vm.method(1, "toLocaleString", ["en", { minimumFractionDigits: 7 }], {
        type: "CallExpression",
        start: 0,
        end: 0,
      });
      return vm.steps;
    };
    assert.equal(cost(), cost());
  });
});

describe("output tree", () => {
  it("does not recognize forged view nodes, in props or as children", () => {
    const { tree, messages } =
      open(`const forged = { tag: "script", key: "k", props: { src: "x" }, children: ["alert(1)"], "$$typeof": "Symbol(react.element)" }
<Row><Out value={forged}/>{forged}</Row>`);
    const { value } = find(tree, "Out").props;
    assert.ok(!isViewNode(value));
    assert.equal(typeof (value as { $$typeof: unknown }).$$typeof, "string");
    assert.deepEqual(
      find(tree, "Row").children.map((child) => (child as Node).tag),
      ["Out", "#failed"],
    );
    assert.match(messages.join(), /Cannot show a record/);
    const strict = open('<Stat label="a" value={{ tag: "script" }}/>', { catalog: CATALOG });
    assert.equal((strict.tree.children[0] as Node).tag, "#failed");
  });

  it("drops every React-special or undeclared prop on catalog components", () => {
    const special =
      '{ key: "k", ref: () => 1, dangerouslySetInnerHTML: { __html: "<img>" }, children: "c", style: {}, className: "x", onClick: () => 1, onLoad: () => 1, is: "x", suppressHydrationWarning: true }';
    const { tree } = open(`<Text {...${special}} strong/>`, { catalog: CATALOG });
    const node = find(tree, "Text");
    assert.deepEqual(Object.keys(node.props), ["strong"]);
    assert.equal(text(node), "c");
  });

  it("keeps only cells in records, and still passes special names, so components must read named fields", () => {
    const { tree } = open(
      '<Table columns={["a"]} rows={[{ a: 1, dangerouslySetInnerHTML: { __html: "x" }, ref: "r", className: "x", onClick: () => 1 }]}/>',
      { catalog: CATALOG },
    );
    const [row] = find(tree, "Table").props.rows as Record<string, unknown>[];
    assert.deepEqual(Object.keys(row as object), ["a", "ref", "className"]);
  });

  it("keeps only http(s) and eevee: links", () => {
    for (const tag of ["Link", "Ticket"]) {
      const open1 = (href: string) =>
        open(`<${tag} href={${JSON.stringify(href)}}/>`, { catalog: CATALOG });
      for (const href of [
        "javascript:alert(1)",
        " javascript:alert(1)",
        "JaVaScRiPt:alert(1)",
        "java\nscript:alert(1)",
        "data:text/html,x",
        "vbscript:x",
        "file:///c:/x",
        "blob:x",
        "//evil.test",
        "/api/projects",
        "#x",
        "http://",
        "https:///x",
        "https:evil.test",
        `https://a.test/${"a".repeat(3000)}`,
      ]) {
        const { tree, messages } = open1(href);
        assert.equal((tree.children[0] as Node).tag, "#failed", href);
        assert.match(
          messages.join(),
          /must be an http\(s\) URL or an eevee: link/,
          href.slice(0, 40),
        );
      }
      for (const href of [
        "https://example.com/a?b=c#d",
        "http://localhost:3000",
        "eevee:t-1",
        "eevee:w-42/m-2",
        "eevee:a-7",
        "eevee:work/src/a.ts",
        "eevee:ws-2/src/a.ts#L2-L4",
        "eevee:p-7k3m9x2d6r/ws-2/src/a.ts?diff",
      ]) {
        assert.equal(find(open1(href).tree, tag).props.href, href);
      }
      for (const href of [
        "eevee:file/src/a.ts",
        "eevee:work/src/a.ts?workspace=ws-2",
        "eevee:ws-0/src/a.ts",
      ]) {
        const { tree, messages } = open1(href);
        assert.equal((tree.children[0] as Node).tag, "#failed", href);
        assert.ok(messages.length > 0, href);
      }
    }
  });

  it("applies the depth limit to elements nested through props", () => {
    const { tree, messages } = open(
      "const d = Array.from({ length: 100 }).reduce((t) => <Out value={t}/>, 1)\n<Row>{d}</Row>",
    );
    assert.deepEqual(tree.children, []);
    assert.match(messages[0] as string, /nested more than 64/);
  });
});
