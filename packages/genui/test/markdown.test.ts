import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG,
  compile,
  controlValues,
  createStateStore,
  genuiMarkdown,
  render,
} from "../src/index.ts";

const text = (source: string) => genuiMarkdown(source, "en");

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
