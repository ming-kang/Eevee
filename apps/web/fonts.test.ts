import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fontStyles } from "./fonts.ts";

test("the workbench serves only local, range-split faces and reuses Inter for prose", () => {
  const paths = new Set<string>();
  const css = fontStyles((file) => {
    assert.equal(readFileSync(file).toString("ascii", 0, 4), "wOF2");
    paths.add(file);
    return `/fonts/${paths.size}.woff2`;
  });
  assert.doesNotMatch(css, /local\(|https?:|Screen|Niphra/);
  const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map((match) => match[1] ?? "");
  const family = (name: string) => faces.filter((face) => face.includes(`"Eevee ${name}"`));
  const inter = family("Inter")[0] ?? "";
  const latin = family("Latin")[0] ?? "";
  assert.match(inter, /font-weight:\s*100 900/);
  assert.equal(inter.match(/url\(.+?\)/)?.[0], latin.match(/url\(.+?\)/)?.[0]);
  assert.match(latin, /unicode-range:\s*U\+0000-00FF, U\+20AC;/);
  assert.equal(family("Noto").length, 102);
  assert.equal(family("WenKai").length, 207);
  assert.equal(family("Maple").length, 239);
  for (const face of faces) {
    assert.match(face, /unicode-range:\s*U\+/);
    assert.match(face, /font-display:\s*swap/);
    assert.match(face, /url\("\/fonts\/\d+\.woff2"\)/);
  }
  for (const face of family("Maple")) {
    assert.match(face, /font-feature-settings:\s*"calt" 0, "liga" 0/);
  }
  assert.equal(paths.size, faces.length - 1);
});
