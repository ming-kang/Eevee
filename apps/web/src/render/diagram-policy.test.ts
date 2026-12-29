import assert from "node:assert/strict";
import test from "node:test";
import { closedDiagram, diagramAllowed } from "./diagram-policy.ts";

test("only completed Mermaid fences are drawn", () => {
  assert.equal(closedDiagram("~~~mermaid\ngraph LR\nA --> B\n~~~"), true);
  for (const ending of ["", "```", "~~", "~~~ other"])
    assert.equal(closedDiagram(`~~~mermaid\ngraph LR\nA --> B\n${ending}`), false);
});

test("unsafe diagram capabilities are not passed to the sandbox", () => {
  assert.ok(diagramAllowed("flowchart LR\nA[文档] --> B{继续?}"));
  for (const source of [
    "---\nconfig: {}\n---\ngraph TD",
    "%%{init: {}}%%",
    "graph LR\nclick A fn",
    "graph LR\nA[<img src=/api/>]",
    "style A fill:url(x)",
    "https://example.org/",
    "a".repeat(32769),
  ])
    assert.equal(diagramAllowed(source), false);
});
