import assert from "node:assert/strict";
import test from "node:test";
import { lexMarkdown, userFileLinks, type ViewToken } from "./lexer.ts";

test("file offsets identify top-level blocks in normalized UTF-16 source, not nested paragraphs", () => {
  const text =
    "\uFEFF# 🐾\r\n\r\n**同文**\r\r[n]: /note\r\n \n> **同文**\n\n**同文**\n\nTitle\n===";
  const offsets = new Map<ViewToken, number>();
  const tokens = lexMarkdown(text, offsets);
  const normalized = text.slice(1).replace(/\r\n?/g, "\n");
  assert.deepEqual(
    [...offsets.values()],
    [
      0,
      normalized.indexOf("**同文**"),
      normalized.lastIndexOf("**同文**"),
      normalized.indexOf("Title"),
    ],
  );
  assert.deepEqual(
    [...offsets.keys()],
    tokens.filter((t) => t.type === "heading" || t.type === "paragraph"),
  );
});

test("math tokens keep TeX intact, excluding escaped dollars, prices and literal code", () => {
  const tokens = lexMarkdown(
    "Cost $12, $15. $x_i$ and \\(y^2\\) `literal $z$` \\$not-math.\n\n$$\n\\frac{1}{2}\n$$\n\n\\[a+b\\]",
  );
  const paragraph = tokens[0];
  assert.ok(paragraph?.type === "paragraph");
  assert.deepEqual(
    paragraph.tokens.filter((t) => t.type === "formula").map((t) => "text" in t && t.text),
    ["x_i", "y^2"],
  );
  assert.deepEqual(
    tokens.flatMap((t) => (t.type === "formula" && t.display ? [t.text] : [])),
    ["\\frac{1}{2}", "a+b"],
  );
});

test("bare Eevee references become explicit links without splitting a worker message or nesting anchors", () => {
  const [p] = lexMarkdown(
    "@t-2 eevee:w-19/m-14 eevee:t-2foo `eevee:t-6` [eevee:t-14](eevee:t-42) eevee:w-19/m-1/bad eevee:a-7 eevee:work/a.md",
  );
  assert.ok(p?.type === "paragraph");
  const links = p.tokens.flatMap((t) => (t.type === "link" ? [t] : []));
  assert.deepEqual(
    links.map((t) => t.href),
    ["eevee:t-2", "eevee:w-19/m-14", "eevee:t-42", "eevee:a-7", "eevee:work/a.md"],
  );
  assert.deepEqual(
    links.at(-1)?.tokens?.map((t) => t.type),
    ["text"],
  );
});

test("bare explicit root links keep line ranges and do not absorb adjacent punctuation", () => {
  const [paragraph] = lexMarkdown(
    "文件 eevee:ws-1/src/a.ts?diff#L2-L7，或 eevee:work/docs/README.md. 旧 eevee:file/docs/README.md",
  );
  assert.ok(paragraph?.type === "paragraph");
  assert.deepEqual(
    paragraph.tokens.flatMap((token) => (token.type === "link" ? [token.href] : [])),
    ["eevee:ws-1/src/a.ts?diff#L2-L7", "eevee:work/docs/README.md"],
  );
});

test("user text remains byte-for-byte plain except for clickable workspace file destinations", () => {
  const text =
    "**你好**\r\n\teevee:ws-2/文%20件， [原文](docs/a.md#L2)\n" +
    "![图](eevee:work/img.png) `eevee:work/no` eevee:t-1 eevee:file/old.md https://example.org";
  const parts = userFileLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.flatMap((part) => part.href ?? []),
    ["eevee:ws-2/文%20件", "docs/a.md#L2"],
  );
});

test("GFM task lists, tables and fences stay structured rather than being expanded as text", () => {
  const tokens = lexMarkdown(
    "- [x] shipped\n- [ ] pending\n\n| A | B |\n|---|---|\n| a | b |\n\n```genui\n<Text>eevee:t-1 $x$</Text>\n```",
  );
  const list = tokens.find((t) => t.type === "list");
  assert.deepEqual(
    list?.items.map((item) => item.checked),
    [true, false],
  );
  assert.equal(tokens.find((t) => t.type === "table")?.header.length, 2);
  const code = tokens.find((t) => t.type === "code");
  assert.equal(code?.lang, "genui");
  assert.equal(code?.text, "<Text>eevee:t-1 $x$</Text>");
});
