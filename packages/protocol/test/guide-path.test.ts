import assert from "node:assert/strict";
import { test } from "node:test";
import { guidePath } from "../src/guide-path.ts";

test("guide addresses are told apart from files and other eevee links", () => {
  assert.equal(guidePath("eevee:guide/genui"), "genui");
  assert.equal(guidePath(" Eevee:Guides/GenUI/Charts/#bars "), "genui/charts");
  assert.equal(guidePath("eevee:guide"), "");
  for (const path of ["eevee:m-4", "eevee:file/guide.md", "eevee:guidebook", "guide/genui", ""])
    assert.equal(guidePath(path), undefined, path);
});
