import assert from "node:assert/strict";
import test from "node:test";
import { previewKind } from "./preview.ts";
import { wordRule } from "./word-html.ts";

const rule = (tag: string, attributes: Record<string, string> = {}) =>
  wordRule(tag, (name) => attributes[name] ?? null);

test("a Word document can only bring in plain text elements, safe links and inline pictures", () => {
  assert.equal(
    previewKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "word",
  );
  assert.deepEqual(rule("p", { onclick: "steal()", style: "position:fixed", class: "modal" }), {
    as: "element",
    attributes: {},
  });
  assert.deepEqual(rule("td", { colspan: "2", rowspan: "x", width: "9" }), {
    as: "element",
    attributes: { colspan: "2" },
  });
  for (const tag of ["script", "style", "iframe", "svg"])
    assert.deepEqual(rule(tag, { src: "https://example.com" }), { as: "drop" });
  for (const tag of ["form", "div", "video", "custom-element"])
    assert.deepEqual(rule(tag), { as: "unwrap" });

  assert.deepEqual(rule("a", { href: "https://example.com/a" }), {
    as: "element",
    attributes: { href: "https://example.com/a", target: "_blank", rel: "noopener noreferrer" },
  });
  assert.deepEqual(rule("a", { href: "#word-end", id: "other" }), {
    as: "element",
    attributes: { href: "#word-end" },
  });
  assert.deepEqual(rule("a", { id: "word-end" }), {
    as: "element",
    attributes: { id: "word-end" },
  });
  for (const href of ["javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "#/p-1"])
    assert.deepEqual(rule("a", { href }), { as: "unwrap" });

  const png = "data:image/png;base64,AAAA";
  assert.deepEqual(rule("img", { src: png, alt: "图", onerror: "x()" }), {
    as: "element",
    attributes: { src: png, alt: "图" },
  });
  for (const src of ["https://example.com/pixel.png", "data:image/svg+xml;base64,AAAA", ""])
    assert.deepEqual(rule("img", { src, alt: "图" }), { as: "text", text: "图" });
});
