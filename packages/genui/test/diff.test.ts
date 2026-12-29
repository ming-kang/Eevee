import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG, check, controlValues, genuiMarkdown, viewMarkdown } from "../src/index.ts";
import { interact } from "./interaction.ts";

test("both versions of a revision are available in plain text without creating links", () => {
  const code = '<Diff before="Ship on Tuesday" after="Ship on Thursday" />';
  assert.deepEqual(check(code, { catalog: CATALOG }).diagnostics, []);
  assert.equal(genuiMarkdown(code), "> − Ship on Tuesday\n> + Ship on Thursday");
  assert.equal(genuiMarkdown('<Diff before="" after="New" />'), "> + New");
  assert.equal(genuiMarkdown('<Diff before="Same" after="Same" />'), "Same");
  assert.equal(
    genuiMarkdown('<Diff before="Old" after="[link](target)" />'),
    "> − Old\n> + \\[link\\](target)",
  );
});

test("empty or excessively long revisions warn and leave the rest of the answer usable", () => {
  for (const props of ['before="" after=""', 'before="A"', 'before="A" after={"x".repeat(5000)}']) {
    const code = `<Text>Kept</Text><Diff ${props} />`;
    assert.ok(check(code, { catalog: CATALOG }).diagnostics.length);
    assert.match(genuiMarkdown(code) ?? "", /^Kept/);
  }
});

test("comparing drafts keeps paragraph breaks and the change each line belongs to", () => {
  const source = String.raw`<Diff before={"A\r\nB\n\n# C"} after={"A\n[one](two)"} />`;
  assert.equal(genuiMarkdown(source), "> − A\n> − B\n>\n> − # C\n> + A\n> + \\[one\\](two)");
  assert.equal(genuiMarkdown('<Diff before="# Same" after="# Same" />'), "\\# Same");
  const table = `<Table columns={["word"]} rows={[{word: ${source}}]} />`;
  assert.equal(genuiMarkdown(table), "| word |\n| --- |\n| − A B # C · + A \\[one\\](two) |");
});

test("editing a revision keeps the original and connects only the new text to a quote or draft", () => {
  const source = `const [next, write] = useState("Suggested")
    <Diff label="Invitation" before="First" after={next} onChange={write} />
    <Button onClick={() => eevee.draft(next)}>Draft</Button>`;
  const { draw, fire, calls, errors } = interact(source);
  const text = "First\n\n# Second\n[third](path)";
  fire(draw().tree, "Diff", "onChange", text);
  const { tree } = draw();
  assert.equal(viewMarkdown(tree), "> − First\n> + First\n>\n> + # Second\n> + \\[third\\](path)");
  assert.deepEqual(controlValues(tree), [`Invitation: ${text}`]);
  assert.deepEqual(calls, []);
  fire(tree, "Button", "onClick");
  assert.deepEqual(calls, [text]);
  fire(tree, "Diff", "onChange", "");
  assert.equal(viewMarkdown(draw().tree), "> − First");
  assert.deepEqual(errors, []);
});

test("the revision editor stays usable when a new draft is cleared", () => {
  const good = '<Diff label="Invitation" before="" after="" onChange={() => {}} />';
  assert.deepEqual(check(good, { catalog: CATALOG }).diagnostics, []);
  for (const props of [
    "onChange={() => {}}",
    'label="" onChange={() => {}}',
    'label="A" onChange={1}',
  ]) {
    const source = `<Diff before="Old" after="New" ${props} />`;
    assert.ok(check(source, { catalog: CATALOG }).diagnostics.length, props);
    assert.equal(genuiMarkdown(source), "> − Old\n> + New");
  }
});

test("short multiline fields keep plain text in a quote and escape Markdown on export", () => {
  const source = `const [value, set] = useState("")
    <Input label="Notes" rows={3} value={value} onChange={set} />`;
  const { draw, fire, errors } = interact(source);
  fire(draw().tree, "Input", "onChange", "Hello\n\n# Note\n[item](url)");
  const { tree } = draw();
  assert.deepEqual(errors, []);
  assert.deepEqual(controlValues(tree), ["Notes: Hello\n\n# Note\n[item](url)"]);
  assert.equal(viewMarkdown(tree), "Notes: Hello\n\n\\# Note\n\\[item\\](url)");
  for (const rows of ["1", "2.1", "9"]) {
    assert.ok(
      check(source.replace("rows={3}", `rows={${rows}}`), { catalog: CATALOG }).diagnostics.length,
      rows,
    );
  }
});
