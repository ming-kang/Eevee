import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, check, controlValues, genuiMarkdown, viewMarkdown } from "../src/index.ts";
import { elements, interact } from "./interaction.ts";

test("choosing a card changes its details, its quote and the draft only when requested", () => {
  const code = `const [mode, setMode] = useState("weekly")
<Grid>
  {["weekly","daily"].map(m => (
    <Card key={m} title={m} selected={mode === m} onClick={() => setMode(m)}>
      <Text>{m === "weekly" ? "Less traffic" : "Up to date"}</Text>
    </Card>
  ))}
</Grid>
<Text>{mode === "weekly" ? 1 : 7} runs</Text>
<Button onClick={() => eevee.draft("Schedule " + mode)}>Draft</Button>`;
  const { draw, fire, calls, state } = interact(code);
  const start = draw();
  assert.deepEqual(start.diagnostics, []);
  assert.match(genuiMarkdown(code) ?? "", /☑ weekly[\s\S]*☐ daily/);
  assert.deepEqual(controlValues(start.tree), ["☑ weekly"]);
  const daily = elements(start.tree, "Card")[1];
  assert.ok(daily);
  fire(daily, "Card", "onClick");
  const changed = draw();
  assert.equal(state.get("mode"), "daily");
  assert.match(viewMarkdown(changed.tree), /☐ weekly[\s\S]*☑ daily[\s\S]*7 runs/);
  assert.deepEqual(controlValues(changed.tree), ["☑ daily"]);
  assert.deepEqual(calls, []);
  fire(changed.tree, "Button", "onClick");
  assert.deepEqual(calls, ["Schedule daily"]);
});

test("a step and a real calendar date can drive one schedule", () => {
  const code = `const [day, setDay] = useState("2028-02-28")
const [i, setI] = useState(0)
<DatePicker label="Start" value={day} min="2028-01-01" max="2028-12-31" onChange={setDay} />
<Steps label="Day" index={i} count={7} onChange={setI} />
<Text>{addDays(day, i)}</Text>`;
  const { draw, fire } = interact(code);
  const first = draw();
  assert.deepEqual(first.diagnostics, []);
  assert.deepEqual(controlValues(first.tree), ["Start: 2028-02-28", "Day: 1 / 7"]);
  assert.equal(genuiMarkdown(code), "Start: 2028-02-28\n\nDay: 1 / 7\n\n2028-02-28");
  fire(first.tree, "Steps", "onChange", 1);
  assert.match(viewMarkdown(draw().tree), /2028-02-29$/);
  fire(draw().tree, "DatePicker", "onChange", "2028-12-31");
  const last = draw();
  assert.deepEqual(controlValues(last.tree), ["Start: 2028-12-31", "Day: 2 / 7"]);
  assert.match(viewMarkdown(last.tree), /2029-01-01$/);
});

test("a meeting time stays in local hours and minutes through quoting and drafting", () => {
  const code = `const [when, setWhen] = useState("09:00")
<TimePicker label="Start" value={when} min="09:00" max="17:30" onChange={setWhen} />
<Button onClick={() => eevee.draft("Start the meeting at " + when)}>Draft</Button>`;
  const { draw, fire, calls } = interact(code);
  const start = draw();
  assert.deepEqual(start.diagnostics, []);
  assert.deepEqual(controlValues(start.tree), ["Start: 09:00"]);
  fire(start.tree, "TimePicker", "onChange", "17:30");
  const end = draw();
  assert.deepEqual(end.diagnostics, []);
  assert.deepEqual(controlValues(end.tree), ["Start: 17:30"]);
  assert.match(viewMarkdown(end.tree), /Start: 17:30/);
  assert.deepEqual(calls, []);
  fire(end.tree, "Button", "onClick");
  assert.deepEqual(calls, ["Start the meeting at 17:30"]);
});

test("an incomplete choice never guesses what to select", () => {
  for (const props of [
    'title="A" selected',
    'title="A" onClick={() => {}}',
    'title=" " selected onClick={() => {}}',
    "selected={false} onClick={() => {}}",
  ]) {
    const { tree, shown } = interact(`<Card ${props}><Text>Still useful</Text></Card>`).draw();
    assert.equal(shown, "partly", props);
    assert.equal(elements(tree, "Card")[0]?.props.onClick, undefined);
    assert.match(viewMarkdown(tree), /Still useful/);
    assert.deepEqual(controlValues(tree), []);
  }
});

test("a choice in a table cell keeps its title, state and description", () => {
  const code = `<Table columns={["Room"]} rows={[{
    Room: <Card title="North" selected onClick={() => {}}>Six seats</Card>
  }]} />`;
  assert.equal(genuiMarkdown(code), "| Room |\n| --- |\n| ☑ North: Six seats |");
  assert.deepEqual(controlValues(interact(code).draw().tree), ["☑ North"]);
});

test("malformed dates, impossible bounds and non-integral step positions don't create controls", () => {
  for (const props of [
    "Steps index={-1} count={4}",
    "Steps index={0} count={0}",
    "Steps index={1.1} count={4}",
    "Steps index={1} count={2.5}",
    "Steps index={2} count={2}",
    "Steps index={0} count={6} interval={0}",
    "Steps index={0} count={6} interval={30000}",
    'DatePicker value="2027-02-29"',
    'DatePicker value="2027-02-28T10:00"',
    'DatePicker value="2027-03-01" min="2027-04-01"',
    'DatePicker value="2027-03-01" max="bad"',
    'TimePicker value="24:00"',
    'TimePicker value="00:60"',
    'TimePicker value="6:00"',
    'TimePicker value="08:30:00"',
    'TimePicker value="06:40" min="07:00"',
    'TimePicker value="13:00" max="12:59"',
    'TimePicker value="12:00" max="17:60"',
  ]) {
    const source = `<Text>Kept</Text><${props} label="Test" onChange={() => {}} />`;
    const { tree, shown } = interact(source).draw();
    assert.equal(shown, "partly", props);
    assert.deepEqual(controlValues(tree), [], props);
    assert.match(viewMarkdown(tree), /Kept/);
    assert.ok(check(source, { catalog: CATALOG }).diagnostics.length);
  }
});

test("numeric controls keep the shown value within their limits and flag unreachable slider steps", () => {
  for (const props of [
    "Slider value={2} max={1}",
    "Slider value={0.51} min={0} max={1} step={0.1}",
    "Slider value={0} min={0} max={1} step={2}",
    "Slider value={2} step={-1}",
    "Number value={-3} min={1}",
    "Number value={2} step={0}",
    'Number value={2} max="many"',
  ]) {
    const source = `<Text>Kept</Text><${props} label="Cost" onChange={() => {}} />`;
    const { tree, shown, diagnostics } = interact(source).draw();
    assert.equal(shown, "partly", props);
    assert.match(diagnostics[0]?.message ?? "", /value|step|max/);
    assert.deepEqual(controlValues(tree), [], props);
  }
  for (const props of [
    "Slider min={0.1} max={0.2} value={0.105} step={0.001}",
    "Slider min={-1} max={1} value={0.1+0.2} step={0.1}",
    "Number value={1.123456789} step={1e-7}",
    "Number value={19.5} step={2}",
  ]) {
    const source = `<${props} label="Cost" onChange={() => {}} />`;
    assert.deepEqual(interact(source).draw().diagnostics, [], props);
  }
});

test("only an explicit Button can draft from a choice, step or date", () => {
  for (const [tag, props] of [
    ["Card", 'title="Pick" selected onClick'],
    ["Steps", 'label="Page" index={0} count={2} onChange'],
    ["DatePicker", 'label="Start" value="2028-03-01" onChange'],
    ["TimePicker", 'label="Start" value="15:20" onChange'],
  ] as const) {
    const { draw, fire, calls, errors, state } = interact(`const [n, setN] = useState(1)
      <${tag} ${props}={() => { setN(2); eevee.draft("no") }} />`);
    fire(draw().tree, tag, tag === "Card" ? "onClick" : "onChange");
    assert.deepEqual(calls, []);
    assert.equal(state.get("n"), 1);
    assert.match(errors.join(), /Button's onClick/);
  }
});

test("formatted values name the quantity behind a slider position or a drawing coordinate", () => {
  const code = `const [n, setN] = useState(3)
    <Slider label="Time" min={0} max={9} value={n} valueText={"0" + n + ":00"} onChange={setN} />
    <Svg label="Length">
      <Svg.Handle label="Radius" x={n * 10} y={30} axis="x" valueText={n + " cm"} onChange={p => setN(p.x / 10)} />
    </Svg>`;
  const { draw, fire } = interact(code);
  assert.deepEqual(controlValues(draw().tree), ["Time: 03:00", "Radius: 3 cm"]);
  fire(draw().tree, "Svg.Handle", "onChange", { x: 60, y: 30 });
  assert.deepEqual(controlValues(draw().tree), ["Time: 06:00", "Radius: 6 cm"]);
  assert.match(viewMarkdown(draw().tree), /Time: 06:00[\s\S]*Radius: 6 cm/);
});
