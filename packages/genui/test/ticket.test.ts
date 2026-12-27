import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  absentTicket,
  CATALOG,
  compile,
  createStateStore,
  GUIDE,
  genuiMarkdown,
  REPLACEMENTS,
  render,
  replyProblems,
  TICKET_VALUES,
  type TicketView,
  viewMarkdown,
} from "../src/index.ts";

const T = 'const t = useTicket("t-1")\n';
const problems = (source: string) =>
  replyProblems(`\`\`\`genui\n${T}${source}\n\`\`\``).map(({ message }) => message);

const view = (source: string, ticket: Partial<TicketView> = {}) => {
  const useTicket = (id: string) => ({ ...absentTicket(id, "loading"), ...ticket });
  return render(compile(source), {
    state: createStateStore(),
    host: { useTicket, draft() {}, open() {}, copy() {} },
    catalog: CATALOG,
    replacements: REPLACEMENTS,
  });
};
const ready: Partial<TicketView> = { state: "ready", title: "Release", status: "open" };

describe("the shape of a Ticket", () => {
  it("reports a field that doesn't exist, however it is read", () => {
    const missing = (name: string) =>
      new RegExp(
        `^A Ticket has no ${name}\\. Available: state, id, title, status, activity, waitingForUser, todoProgress, preview, lastReply\\.$`,
      );
    for (const [source, name] of [
      ["{t.todos.map((todo) => <Text>{todo.text}</Text>)}", "todos"],
      ["<Text>{t.doneCount / 2}</Text>", "doneCount"],
      ["{t.blockedReason && <Alert>{t.blockedReason}</Alert>}", "blockedReason"],
      ["<Text>{t?.owner?.name}</Text>", "owner"],
      ['<Text>{t["owner"]}</Text>', "owner"],
      ["const { title, owner } = t\n<Text>{title}</Text>", "owner"],
      ["const { owner = 1 } = t\n<Text>{owner}</Text>", "owner"],
      [
        "function Line({ ticket }) { return <Text>{ticket.owner}</Text> }\n<Line ticket={t} />",
        "owner",
      ],
      ["{[t].filter((x) => x.status).map((x) => <Text key={x.id}>{x.owner}</Text>)}", "owner"],
      ["<Text>{[t].find((x) => x.owner)?.title}</Text>", "owner"],
      ['{t.status === "open" ? <Text>One</Text> : <Text>{t.owner}</Text>}', "owner"],
      ['{t.status === "open" ? <Text>{t.owner}</Text> : <Text>One</Text>}', "owner"],
      ["<Text>Kept</Text>\n{t.close()}", "close"],
      ['{t.preview.split(" ").map((word) => <Text key={word}>{t.owner}</Text>)}', "owner"],
    ] as const) {
      const found = problems(source);
      assert.match(found[0] ?? "", missing(name), source);
      for (const message of found) assert.match(message, missing(name), source);
    }
    assert.equal(problems("<Text>{t.owner}</Text>\n<Text>{t.owner}</Text>\n<Gauge />").length, 2);
    assert.deepEqual(problems("<Text>{t.todoProgress.done}</Text>"), [
      "todoProgress has no done. Available: total, completed.",
    ]);
  });

  it("knows a program is wrong however many problems come before", () => {
    const many = Array.from({ length: 30 }, (_, i) => `<Text>{t.x${i}}</Text>`).join("\n");
    assert.equal(problems(many).length, 3);
    const styles = Array.from({ length: 30 }, (_, i) => `<Text tone="x${i}">a</Text>`).join("\n");
    assert.match(problems(`${styles}\n<Text>{t.owner}</Text>`)[0] ?? "", /has no owner/);
  });

  it("has nothing to say about programs that work whatever the Ticket holds", () => {
    const states: Partial<TicketView>[] = [
      {},
      { state: "missing" },
      { ...ready, activity: "running", waitingForUser: true, preview: "a b", lastReply: "ok" },
      { ...ready, status: "closed", todoProgress: { total: 4, completed: 4 } },
    ];
    for (const source of [
      "{Object.keys(t).map((key) => <Text key={key}>{key}</Text>)}",
      '{Object.entries(t).map(([key, value]) => <Text key={key}>{key}: {typeof value === "object" ? JSON.stringify(value) : value}</Text>)}',
      '<Text>{Object.hasOwn(t, "todos") ? t.todos.length : 0}</Text>',
      "const { todoProgress: { total, completed }, ...rest } = t\n<Text>{rest.title} {completed}/{total}</Text>",
      "const mine = { ...t, share: t.todoProgress.completed }\n<Text>{mine.title} {mine.share} {mine.note ?? 0}</Text>",
      "const mine = Object.assign({ note: 1 }, t)\n<Text>{mine.title} {mine.note}</Text>",
      "<Text>{t?.todoProgress?.total ?? 0}</Text>",
      "{t && <Text>{t.title}</Text>}",
      "{!t && <Text>{null.x}</Text>}\n<Text>{t.id}</Text>",
      'const list = [t, useTicket("t-2")]\n<Text>{list.filter((x) => x.status === "open").length} {list.find((x) => x.id === "t-2").title}</Text>',
      'const list = [t, useTicket("t-2")]\nconst byId = Object.fromEntries(list.map((x) => [x.id, x]))\n<Text>{byId["t-2"].title}</Text>',
      'const list = [t, useTicket("t-2")]\n<Table columns={["title", "status"]} rows={list} />',
      'const list = [t, useTicket("t-2")]\n<Table columns={["title", "done"]} rows={list.map((x) => ({ ...x, done: x.todoProgress.completed }))} />',
      'const list = [t, useTicket("t-2")]\n<Text>{list.toSorted((a, b) => a.title.localeCompare(b.title)).map((x) => x.title).join(", ")}</Text>',
      'const list = [t, useTicket("t-2")]\n<Text>{list.reduce((sum, { todoProgress }) => sum + todoProgress.total, 0)}</Text>',
      "const groups = Object.groupBy([t], (x) => x.status)\n<Text>{groups.open?.length ?? 0}</Text>",
      "const [first] = useState(t)\n<Text>{first.title}</Text>",
      "const [id, setId] = useState(t.id)\n<Text>{id}</Text>",
      'const total = Number(JSON.stringify(t).split(\'"total":\')[1].split(",")[0])\n<Stat label="All" value={total} />',
      'const lines = t.lastReply.split("\\n").map((line) => ({ line, size: line.length }))\n<Text>{lines.length}</Text>',
      'const lines = t.lastReply.split("\\n").map((line) => [line, { line }])\n<Text>{lines.length}</Text>',
      'function look(x) { if (x.status === "closed") return { text: "Closed" }; return { text: "Open" } }\n<Text>{look(t).text}</Text>',
      "function Line({ title, status }) { return <Text>{title}: {status}</Text> }\n<Line {...t} />",
      '{t.state === "ready" ? <Progress label="Done" value={t.todoProgress.completed} max={t.todoProgress.total} /> : <Ticket href="eevee:t-1" />}',
    ]) {
      assert.deepEqual(problems(source), [], source);
      for (const ticket of states) {
        const { shown, diagnostics } = view(T + source, ticket);
        assert.deepEqual([shown, diagnostics], ["whole", []], source);
      }
    }
  });

  it("says nothing about a field that a record written in the block has, wherever it is read", () => {
    const list =
      'const items = [t, { id: "n", title: "N", text: " a ", label: "L", value: 1, kind: "note" }]\n';
    const text = "<Text key={x.id}>{x.text.trim()}</Text>";
    const title = "<Text key={x.id}>{x.title}</Text>";
    for (const source of [
      `{items.map((x) => x.status ? ${title} : ${text})}`,
      `{items.map((x) => x.status === undefined ? ${text} : ${title})}`,
      `{items.map((x) => typeof x.status === "string" ? ${title} : ${text})}`,
      `{items.map((x) => { if (x.status) return ${title}; return ${text} })}`,
      '{items.map((x) => x.state ? <Ticket key={x.id} href="eevee:t-1" /> : <Stat key={x.id} label={x.label} value={x.value} />)}',
      `{items.filter((x) => !x.status).map((x) => ${text})}`,
      "<Text>{items.find((x) => !x.status).text}</Text>",
      "<Text>{items.filter((x) => x.status === undefined)[0].text}</Text>",
      `{items.map((x) => x.kind === "note" ? ${text} : ${title})}`,
      '<Text>{items.find((x) => x.kind === "note").text}</Text>',
    ]) {
      assert.deepEqual(problems(list + source), [], source);
      const { shown, diagnostics } = view(T + list + source, ready);
      assert.deepEqual([shown, diagnostics], ["whole", []], source);
    }
    const assigned = 'function mk() { const o = { id: "n" }; o.due = 1; return o }\n';
    const due = '{[t, mk()].map((x) => <Text key={x.id}>{x.due ?? "-"}</Text>)}';
    assert.deepEqual(problems(assigned + due), []);
    for (const record of [
      '{ owner: "me" }',
      '{ "owner": 1 }',
      "{ owner }",
      "[{ a: { owner: 1 } }]",
    ])
      assert.deepEqual(
        problems(`const owner = "me"\nconst mine = ${record}\n<Text>{t.owner}</Text>`),
        [],
        record,
      );
    for (const other of [
      "const { owner } = { ...t }",
      'const mine = { ["ow" + "ner"]: 1 }',
      'const mine = "{ owner: 1 }"',
    ])
      assert.match(problems(`${other}\n<Text>{t.owner}</Text>`).join(), /has no owner/, other);
    assert.match(
      problems(`${list}{items.map((x) => <Text key={x.id}>{x.owner}</Text>)}`).join(),
      /has no owner/,
    );
    assert.deepEqual(
      replyProblems(
        `\`\`\`genui\n${T}${list}{items.filter((x) => !x.status).map((x) => ${text})}\n<Text>{t.owner}</Text>\n\`\`\``,
      ).map(({ shown }) => shown),
      ["whole"],
    );
  });

  it("doesn't let a field copied under its own name excuse itself", () => {
    for (const source of [
      'const row = { done: t.todoProgress.done }\n<Stat label="Done" value={row.done} />',
      '<Table columns={["title", "done"]} rows={[t].map((x) => ({ title: x.title, done: x.todoProgress?.done }))} />',
      'const row = { done: t.todoProgress.done ?? 0 }\n<Stat label="Done" value={row.done} />',
      'const row = { done: t.todoProgress["done"] || t.done || 0 }\n<Stat label="Done" value={row.done} />',
      'function make() { const row = {}; row.done = t.todoProgress.done; return row }\n<Stat label="Done" value={make().done} />',
    ])
      assert.match(problems(source)[0] ?? "", /^todoProgress has no done\./, source);
    for (const source of [
      'const row = { done: t.todoProgress.completed }\nconst copy = { done: row.done }\n<Stat label="Done" value={copy.done} />',
      '{[t, { id: "n", owner: "me" }].map((x) => ({ id: x.id, owner: x.owner ?? "-" })).map((x) => <Text key={x.id}>{x.owner}</Text>)}',
    ])
      assert.deepEqual(problems(source), [], source);
  });

  it("knows a helper may return either of what its branches do", () => {
    const active = 'const active = t.status === "open"\n';
    for (const source of [
      "function get() { if (active) return t; return null }\n{active && <Text>{get().title}</Text>}",
      "function get() { if (active) return t }\n{active && <Text>{get().title}</Text>}",
      "function get() { if (!active) return null; else return t }\n{active && <Text>{get().title}</Text>}",
      'function get() { if (active) return t; return { title: "-" } }\n{active && <Text>{get().todoProgress.total}</Text>}',
      'function get() { for (const x of [t, useTicket("t-2")]) { if (x.status === "open") return x } return null }\n{active && <Text>{get().title}</Text>}',
      "function get() { if (active) return [t]; return [] }\n{active && <Text>{get()[0].title}</Text>}",
      "const list = active ? [] : [t]\n{!active && <Text>{list[0].title}</Text>}",
    ])
      assert.deepEqual(problems(active + source), [], source);
    for (const source of [
      "function View() { if (active) return <Gauge />; return <Text>A</Text> }\n<View />",
      "function View() { if (active) return <Text>A</Text>; return <Gauge /> }\n<View />",
      "function ok() { if (active) return true; return false }\n{ok() ? <Text>A</Text> : <Gauge />}",
      "function ok() { if (active) return true; return false }\n{ok() ? <Gauge /> : <Text>A</Text>}",
      "function View() { if (active) { return <Text>A</Text> } else { return <Gauge /> } }\n<View />",
      "function View() { if (active) {} else return <Text>A</Text>; return <Gauge /> }\n<View />",
    ])
      assert.match(problems(active + source).join(), /^<Gauge> does not/, source);
  });

  it("follows a jump past a return that may not happen", () => {
    const loop = (body: string, before = "", after = 'return "none"') =>
      `const u = useTicket("t-2")
const items = [t, { kind: "note", id: "n", title: "N" }]
function look() { ${before}; for (const x of items) { ${body} } ${after} }
<Text>{look()}</Text>`;
    const heavy =
      "Array.from({ length: 60 }).forEach(() => Array.from({ length: 90 }).forEach(() => 1))";
    const total = "if (x.todoProgress.total > 0) return x.title";
    for (const source of [
      loop(`if (x.id === "n") { if (u.waitingForUser) return x.title; continue } ${total}`),
      loop(`if (x.id === "n") { if (u.waitingForUser) return x.title; else continue } ${total}`),
      loop(`if (x.id === "n") { if (u.waitingForUser) continue; else return x.title } ${total}`),
      loop(`if (x.id === "n") { if (u.waitingForUser) return x.title; break } ${total}`),
      loop(`if (x.id === "n") { if (u.waitingForUser) break; else continue } ${total}`),
      loop(
        `if (x.id === "n") { for (const y of [1]) { if (u.waitingForUser) return y; break } continue } ${total}`,
      ),
      loop('if (t.status === "open") return "a"; else continue; null.x'),
      `const many = Array.from({ length: 200 })
function look() { for (const x of many) { if (t.status === "open") return "a"; ${heavy}; break } return "b" }
<Text>{look()}</Text>`,
      loop(
        'if (t.status === "open") { break } else { if (x.kind) last = x; continue }',
        "let last = null",
        'return t.status === "open" ? "-" : last.title',
      ),
    ])
      assert.deepEqual(problems(source), [], source);
    for (const source of [
      loop('if (t.status === "open") {} else continue; null.x'),
      loop('if (t.status === "open") continue; null.x'),
      loop('if (t.status === "open") return "a"; else break', "", "return null.x"),
      loop('if (t.status === "open") return "a"; break', "", "return null.x"),
    ])
      assert.match(problems(source).join(), /^Cannot read x of null/, source);
  });

  it("knows the shape of a value that is one Ticket or another", () => {
    const u = 'const u = useTicket("t-2")\nconst open = t.status === "open"\n';
    const either = "const pick = () => open ? t : u\n";
    const returned = "function pick() { if (open) return t; return u }\n";
    const found =
      'function pick() { for (const x of [t, u]) if (x.status === "open") return x; return t }\n';
    for (const pick of [either, returned, found]) {
      const source = u + pick;
      assert.match(problems(`${source}<Text>{pick().owner}</Text>`)[0] ?? "", /has no owner/, pick);
      assert.match(
        problems(`${source}<Text>{pick().todoProgress.done}</Text>`)[0] ?? "",
        /^todoProgress has no done/,
        pick,
      );
      for (const test of ['pick().id === "t-1"', "pick() === t", "[t, u].includes(pick())"])
        for (const sides of ["<Gauge /> : <Text>A</Text>", "<Text>A</Text> : <Gauge />"])
          assert.match(problems(`${source}{${test} ? ${sides}}`).join(), /^<Gauge>/, pick + test);
      for (const legal of [
        "<Text>{pick().title}: {pick().todoProgress.completed}</Text>",
        "<Text>{[t, u].find((x) => x === pick()).title}</Text>",
        "<Text>{[t, u].find((x) => x.id === pick().id).title}</Text>",
        "<Text>{[t, u][[t, u].indexOf(pick())].title}</Text>",
        "<Text>{[t, u][[t, u].lastIndexOf(pick())].title}</Text>",
        '<Text>{["a", "b"][[pick()].indexOf(t)].toUpperCase()}</Text>',
      ])
        assert.deepEqual(problems(source + legal), [], pick + legal);
    }
    assert.deepEqual(
      problems(`${u}const x = open ? t : { kind: { a: 1 } }\n{!open && <Text>{x.kind.a}</Text>}`),
      [],
    );
  });

  it("checks both sides of what some or every Ticket decides", () => {
    for (const test of [
      't.state === "loading"',
      '[t].some((x) => x.state === "loading")',
      '[t].every((x) => x.state === "ready")',
      "![t].some((x) => x.waitingForUser)",
    ])
      for (const sides of ["<Gauge /> : <Text>A</Text>", "<Text>A</Text> : <Gauge />"])
        assert.match(problems(`{${test} ? ${sides}}`).join(), /^<Gauge> does not/, test + sides);
    for (const source of [
      '{[t, { status: "open" }].some((x) => x.status === "open") ? <Text>A</Text> : <Gauge />}',
      '{[t, { status: "x" }].every((x) => x.status === "open") ? <Gauge /> : <Text>A</Text>}',
      "{[].some((x) => x) ? <Gauge /> : [].every((x) => x) ? <Text>A</Text> : <Gauge />}",
      '{[t].some((x) => x.status === "closed") && <Text>A</Text>}',
    ])
      assert.deepEqual(problems(source), [], source);
  });

  it("is what the guide says it is", () => {
    const [, page = ""] =
      Object.entries(GUIDE.topics).find(([topic]) => topic === "eevee-objects") ?? [];
    const { todoProgress, ...fields } = absentTicket("t-1", "loading");
    for (const name of [...Object.keys(fields), "todoProgress"])
      assert.match(page, new RegExp(`^- (?:\`\\w+\`, )*\`${name}\``, "m"), name);
    assert.ok(page.includes(`\`{ ${Object.keys(todoProgress).join(", ")} }\``));
    for (const [name, values] of Object.entries(TICKET_VALUES)) {
      const line = page.split("\n").find((text) => text.startsWith(`- \`${name}\`:`)) ?? "";
      for (const value of values) assert.ok(line.includes(value ? `\`${value}\`` : "empty"), name);
    }
  });
});

describe("a block that reads Tickets, as text", () => {
  it("names the Tickets it read and has no link to", () => {
    for (const [source, expected] of [
      ["<Text>{t.title}</Text>", "t-1\n\n[t-1](eevee:t-1)"],
      ['<Text>{t.title}</Text>\n<Ticket href="eevee:t-1" />', "t-1\n\n[t-1](eevee:t-1)"],
      ['<Link href="eevee:t-1">Release</Link>', "[Release](eevee:t-1)"],
      [
        'const u = useTicket("t-12")\n<Ticket href="eevee:t-12" />',
        "[t-12](eevee:t-12)\n\n[t-1](eevee:t-1)",
      ],
      ["<Text>{t.title}</Text>\n<Gauge />", "t-1\n\n[…]\n\n[t-1](eevee:t-1)"],
      ['const u = useTicket("w-4")\n<Text>{u.title}</Text>', "w-4\n\n[t-1](eevee:t-1)"],
    ] as const)
      assert.equal(genuiMarkdown(T + source), expected, source);
  });

  it("is only its sources when it says nothing before a Ticket is read", () => {
    const both = `${T}const u = useTicket("t-2")\n`;
    for (const source of [
      "{t.lastReply && <Text>{t.lastReply}</Text>}",
      '{t.state === "ready" && <Text>{u.title}</Text>}',
      "<Card>{t.waitingForUser && <Alert>Waiting</Alert>}</Card>",
    ])
      assert.equal(genuiMarkdown(both + source), "[t-1](eevee:t-1)\n\n[t-2](eevee:t-2)", source);
  });

  it("names a source unless a real link to it is shown", () => {
    for (const [source, expected] of [
      ["<Code>[look](eevee:t-1)</Code>", "`[look](eevee:t-1)`\n\n[t-1](eevee:t-1)"],
      [
        '<Table columns={["a"]} rows={[{ a: "x", b: <Ticket href="eevee:t-1" /> }]} />',
        "| a |\n| --- |\n| x |\n\n[t-1](eevee:t-1)",
      ],
      [
        '<Table columns={["a"]} rows={[{ a: <Ticket href="eevee:t-1" /> }]} />',
        "| a |\n| --- |\n| [t-1](eevee:t-1) |",
      ],
      [
        '<List><List.Item>See <Link href="eevee:t-1">it</Link></List.Item></List>',
        "- See [it](eevee:t-1)",
      ],
    ] as const)
      assert.equal(genuiMarkdown(T + source), expected, source);
  });

  it("stays source when the block is wrong", () => {
    for (const source of ["", "{t.lastReply && <Gauge>}", "<Gauge>{t.lastReply}</Gauge>"])
      assert.equal(genuiMarkdown(T + source), undefined, source);
    assert.equal(
      genuiMarkdown('const u = useTicket("w-4")\n{u.lastReply && <Text>{u.lastReply}</Text>}'),
      undefined,
    );
  });
});

describe("a block whose Tickets leave it empty", () => {
  const count = `function count() { const n = {}; for (const x of [t]) n[x.status] = (n[x.status] ?? 0) + 1; return n }\n`;

  it("is not a mistake", () => {
    for (const source of [
      "const by = Object.groupBy([t], (x) => x.status)\n{by.closed && <Text>{by.closed.length} closed</Text>}",
      `${count}{count().closed > 0 && <Text>Closed</Text>}`,
      "const by = Object.fromEntries([t].map((x) => [x.status, x]))\n{by.closed && <Text>{by.closed.title}</Text>}",
      '{[t].filter((x) => x.status !== "closed").length === 0 && <Text>All closed</Text>}',
      '{![t].some((x) => x.status !== "closed") && <Text>All closed</Text>}',
      "{false && t.title}",
    ]) {
      assert.deepEqual(problems(source), [], source);
      const { tree, shown } = view(T + source, ready);
      assert.deepEqual([shown, viewMarkdown(tree)], ["whole", "[t-1](eevee:t-1)"], source);
      assert.equal(genuiMarkdown(T + source), "[t-1](eevee:t-1)", source);
    }
    assert.match(replyProblems("```genui\n{false && 1}\n```")[0]?.message ?? "", /renders nothing/);
    assert.match(problems("<Gauge />").join(), /<Gauge>/);
  });

  it("shows its Tickets however the check judges it, unless something really failed", () => {
    const get =
      'const active = [t].some((x) => x.status === "open")\nfunction get() { if (active) return t; return null }\n';
    for (const source of [
      `${get}{active && <Text>{get().title}</Text>}`,
      "{t.owner && <Text>{t.owner}</Text>}",
      "{t.lastReply && <Gauge />}",
      "<Grid>{t.lastReply && <Text>A</Text>}</Grid>",
      "<Card><Row><Text>{t.lastReply}</Text></Row></Card>",
      "<List>{[t].filter((x) => x.lastReply).map((x) => <List.Item key={x.id}>A</List.Item>)}</List>",
    ])
      for (const ticket of [{ state: "missing" }, { ...ready, status: "closed" }] as const) {
        const { tree, shown } = view(T + source, ticket);
        assert.deepEqual([shown, viewMarkdown(tree)], ["whole", "[t-1](eevee:t-1)"], source);
      }
    for (const source of ["<Text>{t.owner.name}</Text>", "<Grid><Gauge /></Grid>", "{t.lastReply"])
      assert.equal(view(T + source, ready).shown, "source", source);
    assert.equal(view(`${T}<Card title="Kept">{t.lastReply}</Card>`, ready).shown, "whole");
    assert.equal(
      viewMarkdown(view(`${T}<Card title="Kept">{t.lastReply}</Card>`, ready).tree),
      "**Kept**",
    );
  });

  const source = `${T}{t.state === "ready" && <Text>{t.title}</Text>}`;

  it("shows the Tickets instead of its source", () => {
    for (const state of ["loading", "missing"] as const) {
      const { tree, shown } = view(source, { state });
      assert.deepEqual([shown, viewMarkdown(tree)], ["whole", "[t-1](eevee:t-1)"], state);
    }
    assert.equal(viewMarkdown(view(source, ready).tree), "Release");
  });

  it("waits while it is still being written", () => {
    const { host } = { host: { useTicket: () => absentTicket("t-1", "loading") } };
    const open = render(compile(source, { partial: true }), {
      state: createStateStore(),
      host: { ...host, draft() {}, open() {}, copy() {} },
      catalog: CATALOG,
    });
    assert.equal(open.shown, "source");
  });
});

it("progress out of nothing is not a percentage", () => {
  const source = `${T}<Progress label="Done" value={t.todoProgress.completed} max={t.todoProgress.total} />\n<Ticket href="eevee:t-1" />`;
  assert.equal(genuiMarkdown(source), "Done: —\n\n[t-1](eevee:t-1)");
});
