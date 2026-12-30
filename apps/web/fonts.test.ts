import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fontStyles } from "./fonts.ts";

test("the workbench serves local, range-split fonts with distinct WenKai prose weights", () => {
  const paths = new Set<string>();
  const css = fontStyles((file) => {
    assert.equal(readFileSync(file).toString("ascii", 0, 4), "wOF2");
    paths.add(file);
    return `/fonts/${file.replaceAll("\\", "/").split("/").slice(-2).join("/")}`;
  });
  assert.doesNotMatch(css, /local\(|https?:|Screen|Niphra|Eevee Latin/);
  const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map((match) => match[1] ?? "");
  const family = (name: string) => faces.filter((face) => face.includes(`"Eevee ${name}"`));
  const inter = family("Inter")[0] ?? "";
  assert.match(inter, /font-weight:\s*100 900/);
  assert.equal(family("Noto").length, 102);
  const wenkai = family("WenKai");
  const regular = wenkai.filter((face) => face.includes("/lxgwwenkai-regular/"));
  const medium = wenkai.filter((face) => face.includes("/lxgwwenkai-medium/"));
  assert.equal(regular.length, 207);
  assert.equal(medium.length, 211);
  assert.equal(wenkai.length, regular.length + medium.length);
  for (const face of regular) assert.match(face, /font-weight:\s*400;/);
  for (const face of medium) assert.match(face, /font-weight:\s*500;/);
  assert.equal(family("Maple").length, 239);
  for (const face of faces) {
    assert.match(face, /unicode-range:\s*U\+/);
    assert.match(face, /font-display:\s*swap/);
    assert.match(face, /url\("\/fonts\/[^" ]+\.woff2"\)/);
  }
  for (const face of family("Maple")) {
    assert.match(face, /font-feature-settings:\s*"calt" 0, "liga" 0/);
  }
  assert.equal(paths.size, faces.length);
});
