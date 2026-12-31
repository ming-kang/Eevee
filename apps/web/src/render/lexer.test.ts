import assert from "node:assert/strict";
import test from "node:test";
import { lexMarkdown, userTextLinks, type ViewToken } from "./lexer.ts";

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
  const parts = userTextLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.flatMap((part) => part.href ?? []),
    ["eevee:ws-2/文%20件", "docs/a.md#L2"],
  );
});

test("inline file mentions keep their root, original spelling and surrounding links in a sent message", () => {
  const text =
    '对照 @ws-1/docs/043.txt 和 @ws-2/docs/043.txt，参见 @"work/访谈 + #1.md"。\r\n' +
    '看 @"work/[a](b).txt" 和 [原稿](eevee:work/notes.md#L2)。';
  const parts = userTextLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.filter((part) => part.href),
    [
      { raw: "@ws-1/docs/043.txt", href: "eevee:ws-1/docs/043.txt" },
      { raw: "@ws-2/docs/043.txt", href: "eevee:ws-2/docs/043.txt" },
      { raw: '@"work/访谈 + #1.md"', href: "eevee:work/%E8%AE%BF%E8%B0%88%20%2B%20%231.md" },
      { raw: '@"work/[a](b).txt"', href: "eevee:work/%5Ba%5D%28b%29.txt" },
      { raw: "[原稿](eevee:work/notes.md#L2)", href: "eevee:work/notes.md#L2" },
    ],
  );
});

test("ticket mentions open alongside files without making email, code or filenames clickable", () => {
  const text =
    "🐾 看@t-12，对照 @ws-1/doc.md 和 ＠t-2. ` @t-3 ` @t-2.md a@t-7 https://文档@t-9 @t-0";
  const parts = userTextLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.filter((part) => part.href),
    [
      { raw: "@t-12", href: "eevee:t-12" },
      { raw: "@ws-1/doc.md", href: "eevee:ws-1/doc.md" },
      { raw: "＠t-2", href: "eevee:t-2" },
    ],
  );
});

test("a mention in a Markdown file label does not replace the enclosing destination", () => {
  const text = '看 [工单 @t-4](eevee:work/a.md) 和 @"work/[x](y).txt"';
  const parts = userTextLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.filter((part) => part.href),
    [
      { raw: "[工单 @t-4](eevee:work/a.md)", href: "eevee:work/a.md" },
      { raw: '@"work/[x](y).txt"', href: "eevee:work/%5Bx%5D%28y%29.txt" },
    ],
  );
});

test("literal examples and unrelated @ paths stay plain next to a file mention", () => {
  const text = "`@work/code.ts` dev@ws-1/test @src/plain.ts @ws-2/../no.md @work/real.ts";
  const parts = userTextLinks(text);
  assert.equal(parts.map((part) => part.raw).join(""), text);
  assert.deepEqual(
    parts.flatMap((part) => part.href ?? []),
    ["eevee:work/real.ts"],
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
