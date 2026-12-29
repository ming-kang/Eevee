import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStateStore, LIMITS } from "../../src/index.ts";
import { Interpreter } from "../../src/interpreter.ts";
import { watchValues } from "./domain.ts";
import { find, fire, open, text } from "./harness.ts";

const ACTIONS = ["eevee.draft('x')", "eevee.open('x')", "eevee.copy('x')", "set(9)"];

describe("action gate", () => {
  it("refuses actions and setters everywhere outside an event", () => {
    for (const action of ACTIONS) {
      const places = [
        `const a = ${action}\n<P/>`,
        `<P>{${action}}</P>`,
        `<P a={${action}}/>`,
        `<P {...(${action})}/>`,
        `<P key={${action}}/>`,
        `function C() { ${action}; return <P/> }\n<C/>`,
        `const [t, st] = useState(() => ${action})\n<P/>`,
        `const { a = ${action} } = {}\n<P/>`,
        `<P>{[1].map(() => ${action})}</P>`,
        `<P>{[2, 1].sort(() => ${action})}</P>`,
        `<P>{"a".replace("a", () => ${action})}</P>`,
      ];
      for (const place of places) {
        const { calls, state, messages } = open(`const [n, set] = useState(1)\n${place}`);
        assert.deepEqual([calls, state.get("n")], [[], 1], place);
        assert.match(
          messages.join(),
          /only be called from (?:an event handler|a Button's onClick)/,
          place,
        );
      }
    }
  });

  it("exports functions only under on* names", () => {
    for (const name of [
      "format",
      "on",
      "once",
      "only",
      "onclick",
      "ON_CLICK",
      "xonClick",
      "renderOnClick",
      " onClick",
      "onÉ",
      "toJSON",
      "then",
      "ref",
    ]) {
      const { tree } = open(
        `<P {...{ ${JSON.stringify(name)}: () => 1 }} deep={[{ ${JSON.stringify(name)}: () => 1 }]} list={[() => 1]}/>`,
      );
      const { deep, list, ...rest } = find(tree, "P").props as {
        deep: Record<string, unknown>[];
        list: unknown[];
      } & Record<string, unknown>;
      assert.deepEqual(
        [rest[name], deep[0]?.[name], list[0]],
        [undefined, undefined, undefined],
        name,
      );
    }
  });

  it("lets events outside a Button change local state but rejects host actions even on click", () => {
    for (const name of ["onClick", "onChange", "onSelect", "onGo", "onClickCapture", "onclick"]) {
      const { tree, calls, state, late } = open(
        `const [n, set] = useState(1)\n<P ${name}={(v) => { set(v); if (v === 3) eevee.draft("x") }}/>`,
      );
      if (name === "onclick") {
        assert.equal(find(tree, "P").props[name], undefined);
        continue;
      }
      fire(find(tree, "P"), name, 2);
      assert.equal(state.get("n"), 2, name);
      fire(find(tree, "P"), name, 3);
      assert.deepEqual([calls, state.get("n")], [[], 2], name);
      assert.match(late.join(), /only be called from a Button's onClick/, name);
    }
  });

  it("allows one action per click and drops the whole click beyond it", () => {
    const { tree, calls, late } = open(
      '<Button onClick={(n) => { for (const i of Array(n)) eevee.copy("x") }}/>',
    );
    fire(find(tree, "Button"), "onClick", 1);
    assert.deepEqual(calls, ["copy:x"]);
    fire(find(tree, "Button"), "onClick", 2);
    assert.deepEqual(calls, ["copy:x"]);
    assert.match(late.join(), /only one eevee action/);
  });

  it("keeps the state change and hides the host's own message when an action throws", () => {
    const { tree, state, late } = open(
      'const [n, set] = useState(1)\n<Button onClick={() => { set(2); eevee.draft("x") }}/>',
      {
        host: {
          draft: () => {
            throw new Error("C:/secret/path");
          },
        },
      },
    );
    fire(find(tree, "Button"), "onClick");
    assert.equal(state.get("n"), 2);
    assert.deepEqual(late, ["The action could not be completed."]);
  });

  it("still acts when a state subscriber throws", () => {
    const { tree, state, calls, late } = open(
      'const [n, set] = useState(1)\n<Button onClick={() => { set(2); eevee.draft("x") }}/>',
    );
    state.subscribe(() => {
      throw new Error("internal");
    });
    fire(find(tree, "Button"), "onClick");
    assert.deepEqual(
      [state.get("n"), calls, late],
      [2, ["draft:x"], ["The change could not be shown."]],
    );
  });

  it("reads a bounded number of Tickets per render", () => {
    const read = new Set<string>();
    const { messages } = open(
      '<P>{Array.from({ length: 500 }, (_, i) => <A key={i}>{useTicket("t-" + i).title}</A>)}</P>',
      {
        host: {
          useTicket: (id) => {
            read.add(id);
            return { title: id };
          },
        },
      },
    );
    assert.equal(read.size, LIMITS.tickets);
    assert.match(messages.join(), /at most 20 Tickets/);
  });

  it("passes only bounded text to actions", () => {
    for (const value of [
      "{}",
      "[]",
      "undefined",
      "() => 1",
      "<A/>",
      `"a".repeat(${LIMITS.hostText + 1})`,
    ]) {
      const { tree, calls } = open(`<P onClick={() => eevee.draft(${value})}/>`);
      fire(find(tree, "P"), "onClick");
      assert.deepEqual(calls, [], value);
    }
  });
});

describe("atomic events", () => {
  it("rolls back state and actions however the handler fails", () => {
    for (const failure of [
      "null.x",
      "eevee.draft({})",
      "set((p) => p.x.y)",
      "set(() => 1).x",
      "for (const a of Array(9999)) for (const b of Array(9999)) a",
      "(function f() { return f() })()",
    ]) {
      const { tree, calls, state, late } = open(
        `const [n, set] = useState(1)\n<P onClick={() => { set(2); set((p) => p + 1); eevee.draft("x"); ${failure} }}/>`,
      );
      let notified = 0;
      state.subscribe(() => {
        notified += 1;
      });
      fire(find(tree, "P"), "onClick");
      assert.deepEqual([calls, state.get("n"), notified, late.length], [[], 1, 0, 1], failure);
    }
  });

  it("works again after a failed event", () => {
    const { tree, state } = open(
      "const [n, set] = useState(0)\n<P onClick={(bad) => { set((p) => p + 1); if (bad) null.x }}/>",
    );
    fire(find(tree, "P"), "onClick", true);
    fire(find(tree, "P"), "onClick", false);
    assert.equal(state.get("n"), 1);
  });
});

describe("state", () => {
  it("cannot pass a setter or handler from one view to another", () => {
    const first = open(
      "const [n, set] = useState(1)\nconst [box, setBox] = useState(null)\n<P onGo={() => setBox({ set, act: eevee.draft, f: () => set(5) })}/>",
    );
    const node = find(first.tree, "P");
    fire(node, "onGo");
    assert.equal(first.state.get("box"), null);
    const leaked = node.props.onGo;
    const second = open(
      'const [n, set] = useState(1)\nconst t = useTicket("t-1")\n<P onGo={(f) => { if (f) f(9); if (t.f) t.f(9) }}/>',
      { host: { useTicket: () => ({ f: leaked }) } },
    );
    fire(find(second.tree, "P"), "onGo", leaked);
    assert.deepEqual([first.state.get("n"), second.state.get("n")], [1, 1]);
  });

  it("rejects elements, functions and cycles as state, at any depth", () => {
    for (const value of [
      "<A/>",
      "() => () => 1",
      "[<A/>]",
      "{ a: { b: [() => 1] } }",
      "Math",
      "eevee",
      "[eevee.draft]",
      "[set]",
      "() => { const a = []; a.push(a); return a }",
    ]) {
      const { tree, state, late } = open(
        `const [n, set] = useState(1)\n<P onGo={() => set(${value.startsWith("{") ? `(${value})` : value})}/>`,
      );
      fire(find(tree, "P"), "onGo");
      assert.equal(state.get("n"), 1, value);
      assert.equal(late.length, 1, value);
    }
    assert.match(
      open("const [n, set] = useState([<A/>])\n<P/>").messages[0] as string,
      /State cannot hold/,
    );
  });

  it("bounds what one state can hold after shared data is expanded", () => {
    const { tree, state, draw } = open(
      "const [s, set] = useState([1])\n<P onGo={() => set([s, s])} onLoop={() => { for (const i of Array(40)) set((p) => [p, p]) }}>ok</P>",
    );
    fire(find(tree, "P"), "onLoop");
    assert.deepEqual(state.snapshot().s, [1]);
    for (let i = 0; i < 30; i += 1) fire(find(draw().tree, "P"), "onGo");
    assert.ok(JSON.stringify(state.snapshot()).length < 50_000);
    assert.equal(text(draw().tree), "ok");
  });

  it("handles state named like inherited properties", () => {
    const { tree, state } = open(
      "const [constructor, setA] = useState(1)\nconst [toString, setB] = useState(2)\n<P onGo={() => { setA(3); setB(4) }}>{constructor}{toString}</P>",
    );
    assert.equal(text(tree), "12");
    fire(find(tree, "P"), "onGo");
    assert.deepEqual(state.snapshot(), { constructor: 3, toString: 4 });
    assert.deepEqual(createStateStore(JSON.parse(JSON.stringify(state.snapshot()))).snapshot(), {
      constructor: 3,
      toString: 4,
    });
  });
});

describe("test instruments", () => {
  it("the value watcher notices a leaked native function", () => {
    const { get } = Interpreter.prototype;
    const watch = watchValues();
    Interpreter.prototype.get = () => Function;
    try {
      open("const a = {}.x\n<P/>");
    } finally {
      Interpreter.prototype.get = get;
      watch.stop();
    }
    assert.match(watch.violations.join(), /native function/);
  });
});

describe("hostile text", () => {
  it("passes only id-shaped values to useTicket", () => {
    const asked: string[] = [];
    const host = {
      useTicket: (id: string) => {
        asked.push(id);
        return { title: "T" };
      },
    };
    for (const id of [
      "../w-1",
      "t-1/../../x",
      "t 1",
      "",
      "http://a",
      "t-1\\n",
      "a".repeat(65),
      "é",
    ]) {
      assert.equal(
        open(`const t = useTicket("${id}")\n<P>{t.title}</P>`, { host }).messages.length,
        1,
        id,
      );
    }
    assert.deepEqual(asked, []);
    assert.equal(text(open('const t = useTicket("t-1")\n<P>{t.title}</P>', { host }).tree), "T");
  });

  it("bounds diagnostics that quote the program", () => {
    const { messages } = open(
      'const h = "a".repeat(99000)\n<Row>{Array.from({ length: 40 }, (_, i) => <Row>{null[i + h]}</Row>)}</Row>',
    );
    assert.ok(messages.length <= LIMITS.diagnostics);
    for (const message of messages) assert.ok(message.length <= LIMITS.messageChars + 3);
  });
});
