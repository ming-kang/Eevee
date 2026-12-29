import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, check, controlValues, genuiMarkdown, viewMarkdown } from "../src/index.ts";
import { interact } from "./interaction.ts";

test("short trends share the row's selection and keep missing values in text", () => {
  const code = `const [choice, pick] = useState("A")
    const services = [{id:"A",ms:[90,null,60]},{id:"B",ms:[20,35,40]}]
    <Table columns={["id","week"]} selected={choice} onSelect={pick}
      rows={services.map(({id,ms})=>({id,week:<Sparkline label={id} values={ms} min={0} max={100} unit="ms" />}))} />
    <Text>Details for {choice}</Text>`;
  const { draw, fire } = interact(code);
  const first = draw();
  assert.deepEqual(first.diagnostics, []);
  assert.match(genuiMarkdown(code) ?? "", /\| ☑ \| A \| A: 90 ms, —, 60 ms \|/);
  fire(first.tree, "Table", "onSelect", "B");
  const next = draw();
  assert.match(
    viewMarkdown(next.tree),
    /\| ☑ \| B \| B: 20 ms, 35 ms, 40 ms \|[\s\S]*Details for B/,
  );
  assert.deepEqual(controlValues(next.tree), ["id: B"]);
});

test("a trend never silently clips data or interprets strings as measurements", () => {
  for (const props of [
    'values={[1,"2",3]}',
    "values={[1]}",
    "values={[1,2]} min={2}",
    "values={[1,2]} max={1}",
    "values={[1,1]} min={1} max={1}",
  ]) {
    const code = `<Text>Keep</Text><Sparkline label="Trend" ${props} />`;
    const { diagnostics } = check(code, { catalog: CATALOG });
    assert.ok(diagnostics.length, props);
    assert.match(genuiMarkdown(code) ?? "", /Keep/);
  }
});
