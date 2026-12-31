import assert from "node:assert/strict";
import { test } from "node:test";
import { guidePath } from "../src/guide-path.ts";

test("guide addresses are told apart from files and other eevee links", () => {
  assert.equal(guidePath("eevee:guide/genui"), "genui");
  assert.equal(guidePath("eevee:guide/genui/charts"), "genui/charts");
  for (const ref of [
    "eevee:guide/genui#bars",
    "eevee:guide/genui?diff",
    "eevee:guides/genui",
    "eevee:guide",
    "eevee:guide/genui/",
  ])
    assert.equal(guidePath(ref), undefined, ref);
  for (const path of ["eevee:m-4", "eevee:work/guide.md", "eevee:guidebook", "guide/genui", ""])
    assert.equal(guidePath(path), undefined, path);
});
