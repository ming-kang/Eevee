import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG,
  compile,
  controlValues,
  createStateStore,
  genuiMarkdown,
  isBlank,
  readableMarkdown,
  render,
  replyProblems,
  viewMarkdown,
} from "../src/index.ts";

const text = (source: string) => genuiMarkdown(source, { locale: "en" });

test("an empty br inside flowing text is a line break, with no HTML props or behavior", () => {
  const words = "<Text>面粉: {225 * 7 / 3} 克<br/> 水: {120 * 7 / 3} 克</Text>";
  const issues = (code: string) => replyProblems(`\`\`\`genui\n${code}\n\`\`\``);
  assert.deepEqual(issues(words), []);
  assert.equal(text(words), "面粉: 525 克  \n水: 280 克");
  assert.equal(text("<Text>A<br/><Code>x</Code> B</Text>"), "A  \n`x` B");
  for (const invalid of [
    "<br/>",
    '<br onClick={()=>eevee.copy("no")} />',
    "<br><Button onClick={()=>{}}>B</Button></br>",
    '<br style="background:red"/>',
  ]) {
    const code = invalid === "<br/>" ? invalid : `<Text>A${invalid}B</Text>`;
    assert.ok(issues(code).length, code);
  }
});

test("computed rows, units and the initial selection become a Markdown table", () => {
  const source = `const ITEMS = [{ id: "a", name: "A|B", ms: 12 }, { id: "b", name: "C", ms: 7 }]
const [picked, setPicked] = useState(["b"])
<Table columns={["name", { key: "ms", label: "Time", unit: "ms" }]} rows={ITEMS.map((item) => ({ ...item }))} selected={picked} onSelect={setPicked} />`;
  assert.equal(
    text(source),
    "|   | name | Time |\n| --- | --- | --- |\n| ☐ | A\\|B | 12 ms |\n| ☑ | C | 7 ms |",
  );
});

test("text keeps the spacing around elements; only elements in a row are set apart", () => {
  assert.equal(
    genuiMarkdown("<Text>分支 <Code>main</Code>，<Badge>干净</Badge><Badge>领先</Badge></Text>"),
    "分支 `main`，干净 领先",
  );
});

test("live Tickets become links without claiming a status", () => {
  const source = `const ticket = useTicket("t-1")
<Card title="Release">
  {ticket.waitingForUser && <Alert>Waiting for you.</Alert>}
  <Ticket href="eevee:t-1" />
</Card>`;
  assert.equal(text(source), "**Release**\n\n[t-1](eevee:t-1)");
});

test("controls show their label and value; buttons are left out", () => {
  const source = `const [days, setDays] = useState(30)
<Card title="Logs">
  <Slider label="Days" value={days} onChange={setDays} unit="%" />
  <Select label="Plan" value="b" onChange={() => {}} options={[{ value: "a", label: "A" }, { value: "b", label: "Best" }]} />
  <Button onClick={() => eevee.draft("x")}>Draft</Button>
</Card>`;
  assert.equal(text(source), "**Logs**\n\nDays: 30%\n\nPlan: Best");
});

test("a block that cannot compile has no readable text", () => {
  assert.equal(text("const a = ;\n<Card/>"), undefined);
});

test("the values of controls can be quoted, wherever they sit in the view", () => {
  const program = compile(`const [days, setDays] = useState(30)
const [picked, setPicked] = useState(["b", "c"])
const ROWS = [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }, { id: "c", name: <Code>x.ts</Code> }]
<Card title="Logs">
  <Slider label="Days" value={days} onChange={setDays} unit="%" />
  <Input label="Note" value="" onChange={() => {}} />
  <Table columns={[{ key: "name", label: "Module" }]} rows={ROWS} selected={picked} onSelect={setPicked} />
  <Table columns={["done"]} rows={[{ done: <Checkbox label="Tests" checked onChange={() => {}} /> }]} />
</Card>`);
  const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
  const { tree } = render(program, { state: createStateStore(), host, catalog: CATALOG });
  assert.deepEqual(controlValues(tree), ["Days: 30%", "Module: Beta, `x.ts`", "☑ Tests"]);
});

test("elements without a container share state and read in order, before and after a change", () => {
  const program = compile(`const [n, setN] = useState(5)
<Slider label="Retries" min={1} max={8} value={n} onChange={setN} />
<Text>{2 ** n - 1} seconds in total.</Text>
<Card title="Longest wait"><Stat label="Last retry" value={2 ** (n - 1)} unit="s" /></Card>
{n > 4 && "More than half of it is the last wait."}`);
  const state = createStateStore();
  const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
  const draw = () => render(program, { state, host, catalog: CATALOG }).tree;

  const before = draw();
  assert.equal(
    viewMarkdown(before),
    "Retries: 5\n\n31 seconds in total.\n\n**Longest wait**\n\nLast retry: 16 s\n\nMore than half of it is the last wait.",
  );
  const slider = typeof before === "string" ? undefined : before.children[0];
  assert.ok(typeof slider === "object");
  (slider.props.onChange as (next: number) => void)(4);
  assert.equal(
    viewMarkdown(draw()),
    "Retries: 4\n\n15 seconds in total.\n\n**Longest wait**\n\nLast retry: 8 s",
  );
});

test("a row reads as one line, as blocks, or as nothing when it has no elements", () => {
  for (const [row, expected] of [
    ["<Row>{false && <Text>Optional</Text>}</Row>", "Fine"],
    ["<Row />", "Fine"],
    ["<Row><Row /></Row>", "Fine"],
    ["<Text><Row /></Text>", "Fine"],
    ["<Row><Badge>A</Badge><Row><Badge>B</Badge></Row></Row>", "Fine\n\nA B"],
    ['<Row><Stat label="n" value={1} /><Text>B</Text></Row>', "Fine\n\nn: 1\n\nB"],
  ] as const)
    assert.equal(text(`<Text>Fine</Text>\n${row}`), expected, row);
});

test("a view still reads as text after a click leaves a row empty", () => {
  const program = compile(`const [open, setOpen] = useState(true)
<Text>{open ? "Folders" : "Files"}</Text>
<Row>{open && <Button onClick={() => setOpen(false)}>Next</Button>}</Row>`);
  const state = createStateStore();
  const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
  const draw = () => viewMarkdown(render(program, { state, host, catalog: CATALOG }).tree);
  assert.equal(draw(), "Folders");
  state.set("open", false);
  assert.equal(draw(), "Files");
});

test("an unclosed block is kept only when the user stopped the reply and it has content", () => {
  const read = (code: string, end?: "finished" | "stopped" | "cut-off") =>
    readableMarkdown(`\`\`\`genui\n${code}`, { end });
  const slider =
    'const [n, setN] = useState(5)\n<Slider label="Retries" value={n} onChange={setN} />\n';
  const kept: [string, string][] = [
    [`${slider}const data = [`, "Retries: 5"],
    [`${slider}<Text>Sum {total}</Text>\nconst to`, "Retries: 5"],
    [`${slider}<Card title="More">\n<Row>`, "Retries: 5\n\n**More**"],
    [`${slider}const bad = new Date()\n<Text>{bad}</Text>\n<Text>On`, "Retries: 5\n\n[…]"],
    ["<Row>\n<Button onClick={() => {}}>Go</Button>", ""],
  ];
  for (const [code, text] of kept) {
    assert.ok(read(code, "stopped").startsWith(text), `${code}: ${read(code, "stopped")}`);
    assert.doesNotMatch(read(code, "stopped"), /genui/, code);
  }
  const deep = `<Text>One</Text>\nconst a = ${"(".repeat(200)}`;
  for (const code of ["", "const data = [", "<Row>", "<Card>\n<Row>\n<Column>", "<Gauge />", deep])
    assert.match(read(code, "stopped"), /^```genui/, code);
  for (const [code] of kept) {
    for (const end of ["finished", "cut-off", undefined] as const)
      assert.match(read(code, end), /^```genui/, `${end}: ${code}`);
    const reply = `\`\`\`genui\n${code}`;
    assert.deepEqual(replyProblems(reply, "stopped"), []);
    assert.equal(replyProblems(reply, "cut-off").length, 1);
  }
});

test("a view is blank only when nothing in it can be read or used", () => {
  const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
  const blank = (code: string) =>
    isBlank(
      render(compile(code, { partial: true }), {
        state: createStateStore(),
        host,
        catalog: CATALOG,
      }).tree,
    );
  for (const code of ["", "<Row>", "<Card>\n<Row>\n<Column>", "<Text>", "<Text>{null.x}</Text>"])
    assert.equal(blank(code), true, code);
  for (const code of [
    "<Text>One",
    "<Row>\n<Button onClick={() => {}}>Go</Button>",
    '<Card title="Plan">',
    '<Progress label="Done" value={1} />',
  ])
    assert.equal(blank(code), false, code);
});

test("a unit is written in text as it is on the page", () => {
  for (const [value, unit, expected] of [
    ["{-5}", "$", "-$5"],
    ['"-5"', "$", "-$5"],
    ["{5}", "°", "5°"],
    ["{5}", "°C", "5°C"],
    ["{5}", "%", "5%"],
    ["{1.5}", "×", "1.5×"],
    ["{5}", "GB", "5 GB"],
  ])
    assert.equal(text(`<Stat label="n" value=${value} unit="${unit}" />`), `n: ${expected}`);
  assert.equal(
    text(
      '<Table columns={["a", { key: "b", unit: "€" }]} rows={[{ a: "x", b: -2 }, { a: "y", b: "free" }]} />',
    ),
    "| a | b |\n| --- | --- |\n| x | -€2 |\n| y | free |",
  );
});

test("a timeline uses its unit for positions only, not for dates", () => {
  const timeline = (start: string) =>
    text(`<Timeline unit="week" items={[{ label: "Build", start: ${start} }]} />`);
  assert.equal(timeline("2"), "- Build: 2 week");
  assert.equal(timeline('"2027-01-06"'), "- Build: 2027-01-06");
});

test("a series or column named by a number keeps its name in text", () => {
  assert.equal(
    text('<Table columns={[2024]} rows={[{ 2024: "v" }]} />'),
    "| 2024 |\n| --- |\n| v |",
  );
  assert.match(
    text('<Chart type="bar" title="T" data={[{ x: "a", 2024: 3 }]} x="x" y={[2024]} />') ?? "",
    /\| {2}\| 2024 \|\n\| --- \| --- \|\n\| a \| 3 \|/,
  );
});
