import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, check, compile, genuiMarkdown, viewMarkdown } from "../src/index.ts";
import { interact } from "./interaction.ts";

test("a counted loop can calculate the total as the reader changes the retry count", () => {
  const { draw, fire } = interact(`const [n, setN] = useState(4)
    function wait(count) {
      let total = 0
      for (let i = 0; i < count; i++) total += 2 ** i
      return total
    }
    <Slider label="Attempts" min={1} max={8} value={n} onChange={setN} />
    <Text>{wait(n)} s</Text>`);
  const first = draw();
  assert.deepEqual(first.diagnostics, []);
  assert.match(viewMarkdown(first.tree), /15 s/);
  fire(first.tree, "Slider", "onChange", 8);
  assert.match(viewMarkdown(draw().tree), /255 s/);
});

test("each closure keeps its own counter, including after continue, break and early return", () => {
  const text = genuiMarkdown(`const i = 10
    function readings() {
      const items = []
      for (let i = 5; i >= 0; --i) {
        if (i === 4) continue
        if (i === 1) break
        items.push(() => i)
      }
      for (let i = 1; i <= 7; i += 2) {
        if (i === 7) return items.map(read => read()).join(",")
        items.push(() => i)
      }
    }
    <Text>{readings()} / {i}</Text>`);
  assert.equal(text, "5,3,2,1,3,5 / 10");
});

test("counted loops have a local counter, a direction and a fixed step", () => {
  for (const bad of [
    ";;",
    "var i=0; i<2; i++",
    "let i=0; i<2;",
    "let i=0; true; i++",
    "let i=0; i<2; i--",
    "let i=0; i<2; j++",
    "let i=0; i<2; i+=0",
    "let i=0; i<2; i+=n",
    "let i=0, j=1; i<2; i++",
  ]) {
    const program = compile(`function f(n) { for (${bad}) {} }\n<Text>ok</Text>`);
    assert.equal(program.ok, false, bad);
  }
  const leaked = compile(
    `function f() { for (let i=0; i<2; ++i) {} return i }\n<Text>{f()}</Text>`,
  );
  assert.match(leaked.diagnostics[0]?.message ?? "", /i is not defined/);
});

test("the guide check samples a loop over a live ticket without guessing its size", () => {
  const code = `const ticket = useTicket("t-1")
    function letters(n) {
      const views = []
      for (let i = 0; i < n; i++) views.push(<Text>{i}</Text>)
      return views
    }
    <Card title="Preview">{letters(ticket.title.length)}</Card>`;
  assert.deepEqual(check(code, { catalog: CATALOG }).diagnostics, []);
  const invalid = code.replace("<Text>", "<Missing>").replace("</Text>", "</Missing>");
  assert.match(check(invalid, { catalog: CATALOG }).diagnostics[0]?.message ?? "", /Missing/);
});

test("stalled and nested loops spend the same budget as other work and commit no partial event", () => {
  for (const body of [
    "for (let i=0; i<1; i++) { i-- }",
    "for (let i=0; i<1000; i++) for(let j=0;j<1000;j++) {}",
    "for (let i=1; i<1e9; i++) {}",
  ]) {
    const { draw, fire, state, calls, errors } = interact(`const [n, setN] = useState(0)
      <Button onClick={() => {setN(2); eevee.copy("no"); ${body}}}>Try</Button>`);
    const first = draw();
    assert.deepEqual(first.diagnostics, []);
    fire(first.tree, "Button", "onClick");
    assert.deepEqual(calls, []);
    assert.equal(state.get("n"), 0);
    assert.match(errors[0] ?? "", /too much work|iterations/);
  }
});
