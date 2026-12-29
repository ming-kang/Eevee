import assert from "node:assert/strict";
import { test } from "node:test";
import { genuiMarkdown, viewMarkdown } from "../src/index.ts";
import { interact } from "./interaction.ts";

test("inline math and displayed equations can share a value with a control", () => {
  const code = String.raw`const [r, setR] = useState(3)
<Slider label="Radius" min={1} max={9} value={r} onChange={setR} />
<Text>For <Formula tex={"r=" + r} /> the area is</Text>
<Formula tex={"A=\\pi r^2=" + r * r + "\\pi"} />`;
  const { draw, fire } = interact(code);
  const first = draw();
  assert.deepEqual(first.diagnostics, []);
  assert.equal(
    genuiMarkdown(code),
    String.raw`Radius: 3

For $r=3$ the area is

$$
A=\pi r^2=9\pi
$$`,
  );
  fire(first.tree, "Slider", "onChange", 4);
  assert.match(viewMarkdown(draw().tree), /For \$r=4\$[\s\S]*16\\pi/);
});

test("invalid formulas leave the rest of the reply readable", () => {
  for (const tex of [" ", "$$a$$", "a".repeat(2049)]) {
    const view = interact(`<Text>Kept</Text><Formula tex={${JSON.stringify(tex)}} />`).draw();
    assert.equal(view.shown, "partly");
    assert.match(viewMarkdown(view.tree), /Kept/);
  }
});
